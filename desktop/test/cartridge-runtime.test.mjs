import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

const engineLib = join(import.meta.dirname, '..', 'engine', 'lib');
const {CartridgeManager} = await import(pathToFileURL(join(engineLib, 'cartridges.mjs')).href);
const {CartridgeRuntime, applyRiskCaps} = await import(pathToFileURL(join(engineLib, 'cartridge-runtime.mjs')).href);

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'arbdesk-runtime-'));
}

test('custom evaluate(ctx) runs, risk caps apply, and strategyId books stay isolated', async () => {
  const dataDir = tmpDir();
  const mgr = new CartridgeManager({dataDir});
  for (const id of ['v1-funding-arb', 'v2-stat-arb-6pair', 'v2-trend-1d']) mgr.update(id, {enabled: false});
  const scriptA = `
    export async function evaluate(ctx) {
      if (!ctx.cartridge || ctx.equityUsd == null) throw new Error('missing ctx');
      return [{ symbol: 'BTC-USDT-SWAP', targetContracts: 10, stopLossPx: 90, reason: 'alpha' }];
    }
  `;
  const scriptB = `
    export async function evaluate() {
      return [{ symbol: 'ETH-USDT-SWAP', targetContracts: 3, reason: 'beta' }];
    }
  `;
  const base = {
    schemaVersion: 1,
    version: '0.0.1',
    kind: 'custom',
    builtin: false,
    description: '',
    enabled: true,
    mode: 'paper',
    allocationUsd: 50,
    risk: {maxLeverage: 1, stopLossPct: 2, maxDrawdownPct: 10, nativeStopLoss: true},
    params: {},
    paramSchema: [],
  };
  mgr.importCartridge({
    filename: 'alpha.json',
    content: {...base, id: 'alpha', name: 'Alpha', entry: './alpha.mjs'},
    scriptFilename: 'alpha.mjs',
    scriptContent: scriptA,
  });
  mgr.importCartridge({
    filename: 'beta.json',
    content: {...base, id: 'beta', name: 'Beta', entry: './beta.mjs', allocationUsd: 80},
    scriptFilename: 'beta.mjs',
    scriptContent: scriptB,
  });

  const quotes = {
    'BTC-USDT-SWAP': {bid: 100, ask: 101, last: 100.5},
    'ETH-USDT-SWAP': {bid: 10, ask: 10.1, last: 10},
  };
  const specs = {
    'BTC-USDT-SWAP': {instId: 'BTC-USDT-SWAP', ctVal: 1, ctMult: 1, lotSz: 0.01, minSz: 0.01, tickSz: 0.1},
    'ETH-USDT-SWAP': {instId: 'ETH-USDT-SWAP', ctVal: 1, ctMult: 1, lotSz: 0.01, minSz: 0.01, tickSz: 0.1},
  };
  const runtime = new CartridgeRuntime({
    dataDir,
    manager: mgr,
    intervalMs: 60_000,
    getMarket: () => ({quotes, specs, bars4h: {}, bars1d: {}}),
    getEngineMode: () => 'paper',
    getAccountEquity: () => 200,
    getAllocatorSettings: () => ({reserveBufferPct: 0, idleCapitalSharing: false, drawdownThrottle: true}),
  });
  try {
    await runtime.evaluateAll();
    const alpha = runtime.runtime.get('alpha');
    const beta = runtime.runtime.get('beta');
    assert.equal(alpha.status, 'paper');
    assert.ok(alpha.lastEvalAt);
    assert.equal(alpha.signals[0].symbol, 'BTC-USDT-SWAP');
    const alphaBook = runtime.books.get('alpha');
    const betaBook = runtime.books.get('beta');
    assert.ok(alphaBook.positions['BTC-USDT-SWAP']);
    assert.equal(betaBook.positions['BTC-USDT-SWAP'], undefined);
    assert.ok(betaBook.positions['ETH-USDT-SWAP']);
    assert.equal(alphaBook.positions['ETH-USDT-SWAP'], undefined);
    assert.ok(alphaBook.fills.every((f) => f.strategyId === 'alpha'));
    assert.ok(betaBook.fills.every((f) => f.strategyId === 'beta'));
    const btcQty = Math.abs(alphaBook.positions['BTC-USDT-SWAP'].qty);
    assert.ok(btcQty < 10, 'allocation/leverage cap should shrink oversized target');
    assert.ok(btcQty * 101 <= 50 + 1e-6);

    const capped = applyRiskCaps({
      cartridge: mgr.get('alpha'),
      targets: [{symbol: 'BTC-USDT-SWAP', targetContracts: 10}],
      book: {equityUsd: 40, peakEquity: 50},
      quotes,
      specs,
    });
    assert.equal(capped.flatten, true);
    assert.equal(capped.targets[0].targetContracts, 0);
  } finally {
    await runtime.stop();
    rmSync(dataDir, {recursive: true, force: true});
  }
});

test('hot-apply updates allocation on a flat isolated book', async () => {
  const dataDir = tmpDir();
  const mgr = new CartridgeManager({dataDir});
  const runtime = new CartridgeRuntime({
    dataDir,
    manager: mgr,
    intervalMs: 60_000,
    getMarket: () => ({quotes: {}, specs: {}, bars4h: {}, bars1d: {}}),
  });
  try {
    const saved = mgr.update('v2-trend-1d', {allocationUsd: 220, enabled: false});
    runtime.hotApply(saved);
    assert.equal(runtime.books.get('v2-trend-1d').startEquity, 220);
    await runtime.evaluateAll();
    assert.equal(runtime.runtime.get('v2-trend-1d').status, 'disabled');
  } finally {
    await runtime.stop();
    rmSync(dataDir, {recursive: true, force: true});
  }
});
