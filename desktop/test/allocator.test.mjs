import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

const engineRoot = join(import.meta.dirname, '..', 'engine');
const engineLib = join(engineRoot, 'lib');
const {CartridgeManager, validateCartridge} = await import(pathToFileURL(join(engineLib, 'cartridges.mjs')).href);
const {CartridgeRuntime, applyMinNotionalGuard, applyRiskCaps} = await import(pathToFileURL(join(engineLib, 'cartridge-runtime.mjs')).href);
const {
  allocatePortfolio,
  computeAccountEquity,
  drawdownRiskMultiplier,
  DEFAULT_ALLOCATOR_SETTINGS,
} = await import(pathToFileURL(join(engineLib, 'allocator.mjs')).href);
const {Desk} = await import(pathToFileURL(join(engineRoot, 'lib', 'service.mjs')).href);
const {Ledger} = await import(pathToFileURL(join(engineLib, 'ledger.mjs')).href);
const {config, defaults} = await import(pathToFileURL(join(engineLib, 'config.mjs')).href);

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'arbdesk-allocator-'));
}

function cart(id, extra = {}) {
  return validateCartridge({
    schemaVersion: 1,
    id,
    name: id,
    version: '0.0.1',
    kind: 'custom',
    builtin: false,
    entry: null,
    description: '',
    enabled: true,
    mode: 'paper',
    allocationUsd: 100,
    risk: {maxLeverage: 1, stopLossPct: 2, maxDrawdownPct: 10, nativeStopLoss: true},
    params: {},
    paramSchema: [],
    ...extra,
  });
}

test('legacy cartridges without allocationMode stay schemaVersion 1 and default to fixed', () => {
  const dataDir = tmpDir();
  try {
    const mgr = new CartridgeManager({dataDir});
    const file = join(mgr.dir, 'v2-trend-1d.json');
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    delete raw.allocationMode;
    delete raw.allocationPct;
    writeFileSync(file, JSON.stringify(raw, null, 2));
    const loaded = new CartridgeManager({dataDir}).get('v2-trend-1d');
    assert.equal(loaded.schemaVersion, 1);
    assert.equal(loaded.allocationMode, 'fixed');
    assert.equal(loaded.allocationPct, 0);
    assert.equal(loaded.allocationUsd, 500);
    const validated = validateCartridge({
      schemaVersion: 1,
      id: 'legacy-one',
      name: 'Legacy',
      kind: 'custom',
      allocationUsd: 80,
    });
    assert.equal(validated.allocationMode, 'fixed');
    assert.equal(validated.allocationPct, 0);
  } finally {
    rmSync(dataDir, {recursive: true, force: true});
  }
});

test('percent allocation auto-scales with equity, reserve buffer, and over-100% normalization', () => {
  const a = cart('alpha', {allocationMode: 'percent', allocationPct: 40, allocationUsd: 0});
  const b = cart('beta', {allocationMode: 'percent', allocationPct: 40, allocationUsd: 0});
  const settings = {...DEFAULT_ALLOCATOR_SETTINGS, idleCapitalSharing: false, drawdownThrottle: false};

  for (const equity of [50, 150, 500]) {
    const result = allocatePortfolio({
      cartridges: [a, b],
      accountEquityUsd: equity,
      settings,
    });
    const deployable = equity * 0.95;
    assert.equal(result.summary.accountEquityUsd, equity);
    assert.ok(Math.abs(result.summary.reserveBufferUsd - equity * 0.05) < 1e-9);
    assert.ok(Math.abs(result.summary.deployableEquityUsd - deployable) < 1e-9);
    assert.ok(Math.abs(result.byId.alpha.effectiveAllocationUsd - deployable * 0.4) < 1e-9);
    assert.ok(Math.abs(result.byId.beta.effectiveAllocationUsd - deployable * 0.4) < 1e-9);
    assert.equal(result.byId.alpha.allocationSource, 'percent');
  }

  const crowded = allocatePortfolio({
    cartridges: [
      cart('alpha', {allocationMode: 'percent', allocationPct: 70}),
      cart('beta', {allocationMode: 'percent', allocationPct: 70}),
    ],
    accountEquityUsd: 200,
    settings,
  });
  const deployable = 190;
  assert.ok(crowded.byId.alpha.effectiveAllocationUsd + crowded.byId.beta.effectiveAllocationUsd <= deployable + 1e-9);
  assert.ok(Math.abs(crowded.byId.alpha.effectiveAllocationUsd - deployable * 0.5) < 1e-9);
  assert.ok(Math.abs(crowded.summary.allocatedUsd - deployable) < 1e-9);
});

test('idle capital sharing lets an active cartridge borrow unused budget under its own leverage cap', () => {
  const idle = cart('idle-one', {allocationMode: 'percent', allocationPct: 50, allocationUsd: 0, risk: {maxLeverage: 1, stopLossPct: 2, maxDrawdownPct: 10, nativeStopLoss: true}});
  const active = cart('active-one', {allocationMode: 'percent', allocationPct: 25, allocationUsd: 0, risk: {maxLeverage: 2, stopLossPct: 2, maxDrawdownPct: 10, nativeStopLoss: true}});
  const result = allocatePortfolio({
    cartridges: [idle, active],
    targetsById: {
      'idle-one': [],
      'active-one': [{symbol: 'BTC-USDT-SWAP', targetContracts: 1}],
    },
    signalsById: {
      'idle-one': [{symbol: 'BTC-USDT-SWAP', dir: 0}],
      'active-one': [{symbol: 'BTC-USDT-SWAP', targetContracts: 1}],
    },
    openPositionsById: {'idle-one': 0, 'active-one': 0},
    accountEquityUsd: 200,
    settings: {...DEFAULT_ALLOCATOR_SETTINGS, reserveBufferPct: 0, idleCapitalSharing: true, drawdownThrottle: false},
  });
  assert.equal(result.byId['idle-one'].idle, true);
  assert.equal(result.byId['active-one'].allocationSource, 'shared');
  assert.ok(result.byId['active-one'].effectiveAllocationUsd > 50);
  assert.ok(result.byId['active-one'].effectiveAllocationUsd <= 150 + 1e-9);
  assert.ok(result.byId['idle-one'].effectiveAllocationUsd < 1e-9);

  const capped = applyRiskCaps({
    cartridge: active,
    targets: [{symbol: 'BTC-USDT-SWAP', targetContracts: 10}],
    book: {equityUsd: 50, peakEquity: 50},
    quotes: {'BTC-USDT-SWAP': {bid: 100, ask: 100, last: 100}},
    specs: {'BTC-USDT-SWAP': {ctVal: 1, ctMult: 1, minSz: 0.01}},
    allocationUsd: result.byId['active-one'].effectiveAllocationUsd,
  });
  const budget = result.byId['active-one'].effectiveAllocationUsd * 2;
  assert.ok(capped.grossUsd <= budget + 1e-6);
  assert.ok(capped.budgetUsd <= budget + 1e-6);
});

test('drawdown throttle scales smoothly after 50% of maxDrawdownPct and zeros at 100%', () => {
  assert.equal(drawdownRiskMultiplier({drawdownPct: 4, maxDrawdownPct: 10, enabled: true}), 1);
  const mid = drawdownRiskMultiplier({drawdownPct: 7.5, maxDrawdownPct: 10, enabled: true});
  assert.ok(mid < 1 && mid > 0.5);
  assert.ok(Math.abs(mid - 0.75) < 1e-9);
  assert.equal(drawdownRiskMultiplier({drawdownPct: 10, maxDrawdownPct: 10, enabled: true}), 0);
  assert.equal(drawdownRiskMultiplier({drawdownPct: 7.5, maxDrawdownPct: 10, enabled: false}), 1);

  const throttled = allocatePortfolio({
    cartridges: [cart('alpha', {allocationUsd: 100})],
    books: {alpha: {drawdownPct: 7.5, equityUsd: 92.5, peakEquity: 100}},
    accountEquityUsd: 200,
    settings: {...DEFAULT_ALLOCATOR_SETTINGS, reserveBufferPct: 0, idleCapitalSharing: false, drawdownThrottle: true},
  });
  assert.ok(Math.abs(throttled.byId.alpha.riskMultiplier - 0.75) < 1e-9);
  assert.ok(Math.abs(throttled.byId.alpha.effectiveAllocationUsd - 75) < 1e-9);

  const halted = allocatePortfolio({
    cartridges: [cart('alpha', {allocationUsd: 100})],
    books: {alpha: {drawdownPct: 10, equityUsd: 90, peakEquity: 100}},
    accountEquityUsd: 200,
    settings: {...DEFAULT_ALLOCATOR_SETTINGS, reserveBufferPct: 0, idleCapitalSharing: false, drawdownThrottle: true},
  });
  assert.equal(halted.byId.alpha.riskMultiplier, 0);
  assert.equal(halted.byId.alpha.effectiveAllocationUsd, 0);
});

test('min-notional guard rounds up affordable near-min targets and records skips', () => {
  const quotes = {'BTC-USDT-SWAP': {bid: 100, ask: 100, last: 100}};
  const specs = {'BTC-USDT-SWAP': {instId: 'BTC-USDT-SWAP', ctVal: 1, ctMult: 1, lotSz: 1, minSz: 1, tickSz: 0.1}};
  const rounded = applyMinNotionalGuard({
    targets: [{symbol: 'BTC-USDT-SWAP', targetContracts: 0.7, reason: 'near-min'}],
    quotes,
    specs,
    riskCapUsd: 120,
  });
  assert.equal(rounded.targets[0].targetContracts, 1);
  assert.equal(rounded.skippedMinNotional.length, 0);

  const skipped = applyMinNotionalGuard({
    targets: [{symbol: 'BTC-USDT-SWAP', targetContracts: 0.2, reason: 'tiny'}],
    quotes,
    specs,
    riskCapUsd: 120,
  });
  assert.equal(skipped.targets[0].targetContracts, 0);
  assert.deepEqual(skipped.skippedMinNotional[0], {
    symbol: 'BTC-USDT-SWAP',
    targetUsd: 20,
    minNotionalUsd: 100,
  });

  const unaffordable = applyMinNotionalGuard({
    targets: [{symbol: 'BTC-USDT-SWAP', targetContracts: 0.8, reason: 'cap'}],
    quotes,
    specs,
    riskCapUsd: 50,
  });
  assert.equal(unaffordable.targets[0].targetContracts, 0);
  assert.equal(unaffordable.skippedMinNotional[0].minNotionalUsd, 100);
});

test('runtime percent mode tracks live equity and records skippedMinNotional', async () => {
  const dataDir = tmpDir();
  const mgr = new CartridgeManager({dataDir});
  for (const id of ['v1-funding-arb', 'v2-stat-arb-6pair', 'v2-trend-1d']) mgr.update(id, {enabled: false});
  mgr.updateAllocatorSettings({reserveBufferPct: 0, idleCapitalSharing: false, drawdownThrottle: true});
  const script = `
    export async function evaluate() {
      return [{ symbol: 'BTC-USDT-SWAP', targetContracts: 0.7, reason: 'small' }];
    }
  `;
  mgr.importCartridge({
    filename: 'pct.json',
    content: {
      schemaVersion: 1,
      id: 'pct',
      name: 'Percent',
      version: '0.0.1',
      kind: 'custom',
      builtin: false,
      entry: './pct.mjs',
      description: '',
      enabled: true,
      mode: 'paper',
      allocationUsd: 0,
      allocationMode: 'percent',
      allocationPct: 50,
      risk: {maxLeverage: 1, stopLossPct: 2, maxDrawdownPct: 10, nativeStopLoss: true},
      params: {},
      paramSchema: [],
    },
    scriptFilename: 'pct.mjs',
    scriptContent: script,
  });

  let equity = 50;
  const quotes = {'BTC-USDT-SWAP': {bid: 100, ask: 100, last: 100}};
  const specs = {'BTC-USDT-SWAP': {instId: 'BTC-USDT-SWAP', ctVal: 1, ctMult: 1, lotSz: 0.01, minSz: 1, tickSz: 0.1}};
  const runtime = new CartridgeRuntime({
    dataDir,
    manager: mgr,
    intervalMs: 60_000,
    getMarket: () => ({quotes, specs, bars4h: {}, bars1d: {}}),
    getAccountEquity: () => equity,
    getAllocatorSettings: () => mgr.allocatorSettings(),
  });
  try {
    await runtime.evaluateAll();
    assert.ok(Math.abs(runtime.runtime.get('pct').effectiveAllocationUsd - 25) < 1e-9);
    equity = 150;
    await runtime.evaluateAll();
    assert.ok(Math.abs(runtime.runtime.get('pct').effectiveAllocationUsd - 75) < 1e-9);
    equity = 500;
    await runtime.evaluateAll();
    const view = runtime.runtime.get('pct');
    assert.ok(Math.abs(view.effectiveAllocationUsd - 250) < 1e-9);
    assert.equal(view.allocationSource, 'percent');
    assert.ok(Array.isArray(view.skippedMinNotional));
    // 0.7 contracts * 100 = 70 USD vs min 100; 70% of min and cap 250 → round up to 1.
    assert.equal(runtime.books.get('pct').positions['BTC-USDT-SWAP']?.qty, 1);
  } finally {
    await runtime.stop();
    rmSync(dataDir, {recursive: true, force: true});
  }
});

test('idleCapitalSharing never lends percent budget into fixed v1 and keeps idle percent sleeves at base size', () => {
  const v1 = cart('v1-funding-arb', {
    kind: 'funding-arb',
    allocationMode: 'fixed',
    allocationUsd: 38,
    risk: {maxLeverage: 1, stopLossPct: 2, maxDrawdownPct: 10, nativeStopLoss: true},
  });
  const stat = cart('v2-stat-arb-6pair', {
    kind: 'stat-arb',
    allocationMode: 'percent',
    allocationPct: 50,
    allocationUsd: 0,
  });
  const trend = cart('v2-trend-1d', {
    kind: 'trend-1d',
    allocationMode: 'percent',
    allocationPct: 50,
    allocationUsd: 0,
  });
  const settings = {...DEFAULT_ALLOCATOR_SETTINGS, reserveBufferPct: 5, idleCapitalSharing: true, drawdownThrottle: true};
  const equity = 113.79 + 37.27;
  const idleBoth = allocatePortfolio({
    cartridges: [v1, stat, trend],
    targetsById: {
      'v1-funding-arb': [],
      'v2-stat-arb-6pair': [],
      'v2-trend-1d': [],
    },
    signalsById: {
      'v1-funding-arb': [{route: 'PROS/USDT', qty: 32, type: 'funding'}, {route: 'VVV/USDT', qty: 0.6, type: 'funding'}],
      'v2-stat-arb-6pair': [{pair: 'ETH/BTC', z: 0.4, dir: 0}],
      'v2-trend-1d': [{symbol: 'BTC-USDT-SWAP', dir: 0, breakout: 'inside'}],
    },
    openPositionsById: {'v1-funding-arb': 2, 'v2-stat-arb-6pair': 0, 'v2-trend-1d': 0},
    accountEquityUsd: equity,
    settings,
  });
  assert.equal(idleBoth.byId['v1-funding-arb'].allocationMode, 'fixed');
  assert.ok(idleBoth.byId['v1-funding-arb'].effectiveAllocationUsd <= 38 + 1e-6);
  assert.equal(idleBoth.byId['v1-funding-arb'].borrowedUsd, 0);
  assert.ok(idleBoth.byId['v2-stat-arb-6pair'].effectiveAllocationUsd > 1);
  assert.ok(idleBoth.byId['v2-trend-1d'].effectiveAllocationUsd > 1);
  assert.ok(Math.abs(
    idleBoth.byId['v2-stat-arb-6pair'].effectiveAllocationUsd
    - idleBoth.byId['v2-stat-arb-6pair'].ownAllocationUsd,
  ) < 1e-9);
  assert.ok(Math.abs(
    idleBoth.byId['v2-trend-1d'].effectiveAllocationUsd
    - idleBoth.byId['v2-trend-1d'].ownAllocationUsd,
  ) < 1e-9);
  assert.equal(idleBoth.byId['v2-stat-arb-6pair'].lentUsd, 0);
  assert.equal(idleBoth.byId['v2-trend-1d'].lentUsd, 0);

  const statActive = allocatePortfolio({
    cartridges: [v1, stat, trend],
    targetsById: {
      'v1-funding-arb': [],
      'v2-stat-arb-6pair': [{symbol: 'ETH-USDT-SWAP', targetContracts: 1}],
      'v2-trend-1d': [],
    },
    signalsById: {
      'v1-funding-arb': [{route: 'PROS/USDT', qty: 32, type: 'funding'}],
      'v2-stat-arb-6pair': [{pair: 'ETH/BTC', z: 2.4, dir: -1}],
      'v2-trend-1d': [{symbol: 'BTC-USDT-SWAP', dir: 0}],
    },
    openPositionsById: {'v1-funding-arb': 2, 'v2-stat-arb-6pair': 0, 'v2-trend-1d': 0},
    accountEquityUsd: equity,
    settings,
  });
  assert.ok(statActive.byId['v1-funding-arb'].effectiveAllocationUsd <= 38 + 1e-6);
  assert.equal(statActive.byId['v1-funding-arb'].borrowedUsd, 0);
  assert.equal(statActive.byId['v2-stat-arb-6pair'].allocationSource, 'shared');
  assert.ok(statActive.byId['v2-stat-arb-6pair'].effectiveAllocationUsd > statActive.byId['v2-stat-arb-6pair'].ownAllocationUsd);
  assert.ok(statActive.byId['v2-trend-1d'].lentUsd > 0);
});

test('idle capital sharing never produces negative PnL or drawdown on unused percent cartridges', async () => {
  const dataDir = tmpDir();
  const mgr = new CartridgeManager({dataDir});
  mgr.update('v1-funding-arb', {allocationMode: 'fixed', allocationUsd: 38, enabled: true, mode: 'paper'});
  mgr.update('v2-stat-arb-6pair', {allocationMode: 'percent', allocationPct: 50, enabled: true, mode: 'paper'});
  mgr.update('v2-trend-1d', {allocationMode: 'percent', allocationPct: 50, enabled: true, mode: 'paper'});
  mgr.updateAllocatorSettings({reserveBufferPct: 5, idleCapitalSharing: true, drawdownThrottle: true});
  const runtime = new CartridgeRuntime({
    dataDir,
    manager: mgr,
    intervalMs: 60_000,
    getMarket: () => ({quotes: {}, specs: {}, bars4h: {}, bars1d: {}}),
    getV2: () => ({
      ready: true,
      pairs: {
        'ETH/BTC': {z: 0.2, dir: 0, beta: 1},
        'SOL/ETH': {z: -0.1, dir: 0, beta: 1},
      },
      sleeves: {B: {symbols: {'BTC-USDT-SWAP': {breakout: 'inside', dir: 0, close: 100}}}},
    }),
    getV1Positions: () => ([
      {id: '46c3afb4-b33a-4bc7-9fe4-71cd317cc226', route: 'PROS/USDT', qty: 32, type: 'funding'},
      {id: '21415804-5b93-4cb5-9cb2-521a8bc96998', route: 'VVV/USDT', qty: 0.6, type: 'funding'},
    ]),
    getAccountEquity: () => 151.06,
    getAllocatorSettings: () => mgr.allocatorSettings(),
  });
  try {
    await runtime.evaluateAll();
    const v1 = runtime.runtime.get('v1-funding-arb');
    const stat = runtime.runtime.get('v2-stat-arb-6pair');
    const trend = runtime.runtime.get('v2-trend-1d');
    assert.ok(v1.effectiveAllocationUsd <= 38 + 1e-6);
    assert.equal(v1.allocationSource, 'fixed');
    for (const row of [stat, trend]) {
      assert.ok(row.effectiveAllocationUsd > 1, 'idle percent sleeve must keep base allocation');
      assert.equal(row.netPnlUsd, 0);
      assert.equal(row.returnPct, 0);
      assert.equal(row.drawdownPct, 0);
      assert.ok(row.riskMultiplier > 0);
    }
    assert.equal(runtime.books.get('v2-stat-arb-6pair').netPnlUsd, 0);
    assert.equal(runtime.books.get('v2-trend-1d').drawdownPct, 0);
  } finally {
    await runtime.stop();
    rmSync(dataDir, {recursive: true, force: true});
  }
});

test('computeAccountEquity uses live free USDT plus exposure and paper equity otherwise', () => {
  const live = computeAccountEquity({
    mode: 'live',
    wallets: [{free: {USDT: 80}}, {free: {USDT: 20}}],
    totalExposureUsd: 50,
  });
  assert.equal(live, 150);
  const paper = computeAccountEquity({
    mode: 'paper',
    paperEquityUsd: 1000,
    wallets: [{free: {USDT: 10}}],
  });
  assert.equal(paper, 1000);
});

async function withDesk(fn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'arbdesk-alloc-api-'));
  const prev = process.env.ARBDESK_DATA_DIR;
  process.env.ARBDESK_DATA_DIR = dataDir;
  const db = new Ledger(':memory:');
  const desk = new Desk(db, {disableAutostart: true});
  try {
    const origin = await desk.listen(0);
    await desk.replace(config({...defaults, mode: 'demo'}), {});
    return await fn({desk, origin, dataDir, token: desk.token});
  } finally {
    await desk.close();
    if (prev == null) delete process.env.ARBDESK_DATA_DIR;
    else process.env.ARBDESK_DATA_DIR = prev;
    rmSync(dataDir, {recursive: true, force: true});
  }
}

async function api(origin, token, path, {method = 'GET', body} = {}) {
  const headers = {'X-ArbDesk': token};
  const init = {method, headers};
  if (method === 'POST') {
    headers['Content-Type'] = 'application/json';
    headers.Origin = origin;
    init.body = JSON.stringify(body ?? {});
  }
  const res = await fetch(origin + path, init);
  const data = await res.json();
  return {res, data};
}

test('POST /api/strategies/allocator persists and GET payloads expose allocator diagnostics', async () => {
  await withDesk(async ({origin, token, dataDir}) => {
    const listed = await api(origin, token, '/api/strategies');
    assert.equal(listed.res.status, 200);
    assert.equal(listed.data.allocator.reserveBufferPct, 5);
    assert.equal(listed.data.allocator.idleCapitalSharing, true);
    assert.equal(listed.data.allocator.drawdownThrottle, true);
    assert.ok(Number.isFinite(listed.data.allocator.accountEquityUsd));
    assert.ok(listed.data.cartridges.every((c) => c.runtime && 'effectiveAllocationUsd' in c.runtime));
    assert.ok(listed.data.cartridges.every((c) => ['fixed', 'percent', 'shared'].includes(c.runtime.allocationSource)));

    const patched = await api(origin, token, '/api/strategies/allocator', {
      method: 'POST',
      body: {reserveBufferPct: 8, idleCapitalSharing: false, drawdownThrottle: false},
    });
    assert.equal(patched.res.status, 200);
    assert.equal(patched.data.ok, true);
    assert.equal(patched.data.settings.reserveBufferPct, 8);
    assert.equal(patched.data.allocator.idleCapitalSharing, false);

    const persisted = JSON.parse(readFileSync(join(dataDir, 'strategies', '.allocator.json'), 'utf8'));
    assert.equal(persisted.reserveBufferPct, 8);
    assert.equal(persisted.idleCapitalSharing, false);
    assert.equal(persisted.drawdownThrottle, false);

    const again = await api(origin, token, '/api/strategies');
    assert.equal(again.data.allocator.reserveBufferPct, 8);
    assert.equal(again.data.allocator.drawdownThrottle, false);

    const state = await api(origin, token, '/api/state');
    assert.equal(state.res.status, 200);
    assert.equal(state.data.allocator.reserveBufferPct, 8);
    assert.ok(state.data.cartridges.every((c) => c.runtime && 'riskMultiplier' in c.runtime));
    assert.ok(state.data.cartridges.every((c) => Array.isArray(c.runtime.skippedMinNotional)));

    const updated = await api(origin, token, '/api/strategies/update', {
      method: 'POST',
      body: {id: 'v2-trend-1d', allocationMode: 'percent', allocationPct: 25},
    });
    assert.equal(updated.res.status, 200);
    assert.equal(updated.data.cartridge.allocationMode, 'percent');
    assert.equal(updated.data.cartridge.allocationPct, 25);
  });
});
