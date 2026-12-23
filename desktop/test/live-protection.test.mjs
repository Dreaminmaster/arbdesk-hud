import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

const engineLib = join(import.meta.dirname, '..', 'engine', 'lib');
const {CartridgeManager} = await import(pathToFileURL(join(engineLib, 'cartridges.mjs')).href);
const {CartridgeRuntime} = await import(pathToFileURL(join(engineLib, 'cartridge-runtime.mjs')).href);
const {LiveProtectionSession} = await import(pathToFileURL(join(engineLib, 'live-protection.mjs')).href);
const {createMockOkxTransport, OkxLiveClient} = await import(pathToFileURL(join(engineLib, 'okx-live-client.mjs')).href);
const {buildAlgoStopOrder} = await import(pathToFileURL(join(engineLib, 'v2-okx-protection.mjs')).href);

const btcSpec = {instId: 'BTC-USDT-SWAP', ctVal: 0.01, ctMult: 1, lotSz: 0.01, minSz: 0.01, tickSz: 0.1};

test('live execution attaches OKX native SL via order-algo / attachAlgoOrds', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'arbdesk-live-sl-'));
  const mgr = new CartridgeManager({dataDir});
  mgr.importCartridge({
    filename: 'live-custom.json',
    content: {
      schemaVersion: 1,
      id: 'live-custom',
      name: 'Live Custom',
      version: '0.0.1',
      kind: 'custom',
      builtin: false,
      entry: './live-custom.mjs',
      description: '',
      enabled: true,
      mode: 'live',
      allocationUsd: 500,
      risk: {maxLeverage: 1, stopLossPct: 2, maxDrawdownPct: 10, nativeStopLoss: true},
      params: {},
      paramSchema: [],
    },
    scriptFilename: 'live-custom.mjs',
    scriptContent: 'export async function evaluate(){ return [{ symbol:"BTC-USDT-SWAP", targetContracts: 0.2, stopLossPx: 88450.38, reason:"enter" }]; }\n',
  });
  const transport = createMockOkxTransport({specs: {'BTC-USDT-SWAP': btcSpec}});
  const runtime = new CartridgeRuntime({
    dataDir,
    manager: mgr,
    intervalMs: 60_000,
    getMarket: () => ({
      quotes: {'BTC-USDT-SWAP': {bid: 90000, ask: 90010, last: 90000}},
      specs: {'BTC-USDT-SWAP': btcSpec},
      bars4h: {},
      bars1d: {},
    }),
    getEngineMode: () => 'live',
    getLiveClient: () => transport,
    protection: new LiveProtectionSession({client: new OkxLiveClient({transport})}),
  });
  try {
    await runtime.evaluateCartridge(mgr.get('live-custom'), {
      nowMs: Date.now(),
      quotes: {'BTC-USDT-SWAP': {bid: 90000, ask: 90010, last: 90000}},
      specs: {'BTC-USDT-SWAP': btcSpec},
      bars4h: {},
      bars1d: {},
    });
    assert.equal(transport.state.submittedOrders.length, 1);
    const order = transport.state.submittedOrders[0];
    assert.equal(order.instId, 'BTC-USDT-SWAP');
    assert.ok(Array.isArray(order.attachAlgoOrds) && order.attachAlgoOrds[0].slTriggerPx);
    assert.equal(order.attachAlgoOrds[0].slOrdPx, '-1');
    assert.ok(transport.state.submittedAlgo.length >= 1);
    assert.equal(transport.state.submittedAlgo[0].ordType, 'conditional');
    assert.equal(transport.state.submittedAlgo[0].reduceOnly, true);
    const view = runtime.runtime.get('live-custom');
    assert.equal(view.protection.nativeSlActive, true);
    const built = buildAlgoStopOrder({
      instId: 'BTC-USDT-SWAP', side: 'sell', sz: 0.2, slTriggerPx: 88450.38, spec: btcSpec,
    });
    assert.equal(built.endpoint, '/api/v5/trade/order-algo');
  } finally {
    await runtime.stop();
    rmSync(dataDir, {recursive: true, force: true});
  }
});

test('startup reconcile repairs missing SL and blocks duplicate entries', async () => {
  const transport = createMockOkxTransport({
    specs: {'BTC-USDT-SWAP': btcSpec, 'DOGE-USDT-SWAP': {instId: 'DOGE-USDT-SWAP', ctVal: 1000, ctMult: 1, lotSz: 0.01, minSz: 0.01, tickSz: 0.00001}},
    positions: [{instId: 'BTC-USDT-SWAP', pos: '0.15', avgPx: '90000', markPx: '91000'}],
    algoOrders: [{instId: 'DOGE-USDT-SWAP', algoId: 'algo-999', side: 'sell', sz: '1.5', slTriggerPx: '0.12', reduceOnly: 'true', state: 'live'}],
  });
  const session = new LiveProtectionSession({client: new OkxLiveClient({transport})});
  session.rememberLocal({'DOGE-USDT-SWAP': {qty: 1.5, avg: 0.14, dir: 1, sleeve: 'B'}});
  const recon = await session.reconcile({
    localPositions: {'DOGE-USDT-SWAP': {qty: 1.5, avg: 0.14, dir: 1, sleeve: 'B'}},
    specs: {
      'BTC-USDT-SWAP': btcSpec,
      'DOGE-USDT-SWAP': {instId: 'DOGE-USDT-SWAP', ctVal: 1000, ctMult: 1, lotSz: 0.01, minSz: 0.01, tickSz: 0.00001},
    },
  });
  assert.equal(recon.adoptedPositions['BTC-USDT-SWAP'].qty, 0.15);
  assert.ok(recon.blockedDuplicateEntries.includes('BTC-USDT-SWAP'));
  assert.equal(session.blocked('BTC-USDT-SWAP'), true);
  assert.ok(transport.state.submittedAlgo.some((row) => row.instId === 'BTC-USDT-SWAP' && row.ordType === 'conditional'));
  assert.ok(transport.state.cancelled.some((row) => row.algoId === 'algo-999'));
  assert.ok(session.snapshot().lastReconcileAt);
  assert.equal(session.snapshot().repairedCount, 1);
  assert.equal(session.snapshot().nativeSlActive, true);

  const dataDir = mkdtempSync(join(tmpdir(), 'arbdesk-dup-'));
  const mgr = new CartridgeManager({dataDir});
  mgr.importCartridge({
    filename: 'live-dup.json',
    content: {
      schemaVersion: 1, id: 'live-dup', name: 'Dup', version: '0.0.1', kind: 'custom', builtin: false,
      entry: './live-dup.mjs', description: '', enabled: true, mode: 'live', allocationUsd: 500,
      risk: {maxLeverage: 1, stopLossPct: 2, maxDrawdownPct: 10, nativeStopLoss: true}, params: {}, paramSchema: [],
    },
    scriptFilename: 'live-dup.mjs',
    scriptContent: 'export async function evaluate(){ return [{ symbol:"BTC-USDT-SWAP", targetContracts: 0.2, reason:"dup" }]; }\n',
  });
  const runtime = new CartridgeRuntime({
    dataDir,
    manager: mgr,
    intervalMs: 60_000,
    getEngineMode: () => 'live',
    getLiveClient: () => transport,
    protection: session,
    getMarket: () => ({
      quotes: {'BTC-USDT-SWAP': {bid: 91000, ask: 91010, last: 91000}},
      specs: {'BTC-USDT-SWAP': btcSpec},
    }),
  });
  try {
    const before = transport.state.submittedOrders.length;
    const fill = await runtime.liveFill(mgr.get('live-dup'), {
      symbol: 'BTC-USDT-SWAP', targetContracts: 0.2, reason: 'dup',
    }, {'BTC-USDT-SWAP': {bid: 91000, ask: 91010, last: 91000}}, {'BTC-USDT-SWAP': btcSpec});
    assert.equal(fill.blocked, true);
    assert.equal(transport.state.submittedOrders.length, before);
  } finally {
    await runtime.stop();
    rmSync(dataDir, {recursive: true, force: true});
  }
});
