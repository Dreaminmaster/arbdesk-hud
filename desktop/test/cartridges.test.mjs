import {mkdtempSync, readFileSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

const engineLib = join(import.meta.dirname, '..', 'engine', 'lib');
const {CartridgeManager, factoryCartridge, BUILTIN_IDS} = await import(pathToFileURL(join(engineLib, 'cartridges.mjs')).href);
const {ensureStrategiesDir} = await import(pathToFileURL(join(engineLib, 'paths.mjs')).href);

function tmpDir() {
  return mkdtempSync(join(tmpdir(), 'arbdesk-cartridges-'));
}

test('seeds three factory cartridges and never overwrites user edits', () => {
  const dataDir = tmpDir();
  try {
    const mgr = new CartridgeManager({dataDir, liveMode: false});
    const dir = ensureStrategiesDir(dataDir);
    assert.equal(mgr.dir, dir);
    const list = mgr.list();
    assert.equal(list.length, 3);
    assert.deepEqual(list.map((c) => c.id), [...BUILTIN_IDS]);
    assert.equal(list[0].kind, 'funding-arb');
    assert.equal(list[0].mode, 'paper');
    assert.equal(list[0].allocationUsd, 45);
    assert.equal(list[0].allocationMode, 'fixed');
    assert.equal(list[0].allocationPct, 0);
    assert.equal(list[0].risk.nativeStopLoss, true);
    assert.equal(list[1].kind, 'stat-arb');
    assert.equal(list[1].params.lookbackBars, 180);
    assert.equal(list[2].kind, 'trend-1d');
    assert.equal(list[2].params.breakoutDays, 20);
    for (const cart of list) {
      assert.equal(cart.schemaVersion, 1);
      assert.equal(cart.builtin, true);
      assert.ok(Array.isArray(cart.paramSchema) && cart.paramSchema.length);
    }

    mgr.update('v2-trend-1d', {name: '用户改名', allocationUsd: 321});
    const reloaded = new CartridgeManager({dataDir, liveMode: true});
    const again = reloaded.get('v2-trend-1d');
    assert.equal(again.name, '用户改名');
    assert.equal(again.allocationUsd, 321);
    assert.equal(reloaded.get('v1-funding-arb').mode, 'paper');
  } finally {
    rmSync(dataDir, {recursive: true, force: true});
  }
});

test('live-mode seed uses live for funding-arb only when file is missing', () => {
  const dataDir = tmpDir();
  try {
    const mgr = new CartridgeManager({dataDir, liveMode: true});
    assert.equal(mgr.get('v1-funding-arb').mode, 'live');
    assert.equal(mgr.get('v2-stat-arb-6pair').mode, 'paper');
  } finally {
    rmSync(dataDir, {recursive: true, force: true});
  }
});

test('update clone delete reset import export and path traversal protection', () => {
  const dataDir = tmpDir();
  try {
    const mgr = new CartridgeManager({dataDir});
    const updated = mgr.update('v2-stat-arb-6pair', {
      enabled: false,
      allocationUsd: 250,
      params: {zEntry: 2.4},
      risk: {stopLossPct: 4},
    });
    assert.equal(updated.enabled, false);
    assert.equal(updated.allocationUsd, 250);
    assert.equal(updated.params.zEntry, 2.4);
    assert.equal(updated.params.lookbackBars, 180);
    assert.equal(updated.risk.stopLossPct, 4);
    assert.equal(updated.risk.maxLeverage, 1);

    const cloned = mgr.clone('v2-stat-arb-6pair', {newId: 'stat-clone', name: '克隆配对'});
    assert.equal(cloned.builtin, false);
    assert.equal(cloned.enabled, false);
    assert.equal(cloned.mode, 'paper');
    assert.equal(cloned.name, '克隆配对');

    assert.throws(() => mgr.remove('v1-funding-arb'), /内置/);
    const removed = mgr.remove('stat-clone');
    assert.equal(removed.ok, true);
    assert.equal(mgr.exists('stat-clone'), false);

    mgr.update('v1-funding-arb', {allocationUsd: 12, name: '临时'});
    const reset = mgr.reset('v1-funding-arb');
    assert.equal(reset.allocationUsd, 45);
    assert.equal(reset.name, factoryCartridge('v1-funding-arb').name);

    const exported = mgr.exportCartridge('v2-trend-1d');
    assert.equal(exported.schemaVersion, 1);
    assert.equal(exported.cartridge.id, 'v2-trend-1d');
    assert.equal(exported.script, null);

    const imported = mgr.importCartridge({
      filename: 'friend-trend.json',
      content: {
        ...exported.cartridge,
        id: 'friend-trend',
        name: '朋友趋势',
        builtin: true,
      },
    });
    assert.equal(imported.id, 'friend-trend');
    assert.equal(imported.builtin, false);

    const bundle = mgr.exportCartridge('friend-trend');
    const roundTrip = mgr.importCartridge({
      filename: 'friend-trend-2.json',
      content: {...bundle, cartridge: {...bundle.cartridge, id: 'friend-trend-2'}},
    });
    assert.equal(roundTrip.id, 'friend-trend-2');

    assert.throws(() => mgr.importCartridge({
      filename: 'friend-trend.json',
      content: imported,
    }), /已存在/);

    assert.throws(() => mgr.get('../etc/passwd'), /非法|无效|路径/);
    assert.throws(() => mgr.get('foo/bar'), /非法|路径/);
    assert.throws(() => mgr.importCartridge({
      filename: '../escape.json',
      content: {...imported, id: 'escape'},
    }), /非法|路径/);
    assert.throws(() => mgr.clone('v2-trend-1d', {newId: '..\\windows'}), /非法|无效|路径/);
  } finally {
    rmSync(dataDir, {recursive: true, force: true});
  }
});

test('custom script import export clone copies mjs entry', () => {
  const dataDir = tmpDir();
  try {
    const mgr = new CartridgeManager({dataDir});
    const script = 'export async function evaluate(){ return [{ symbol: "BTC-USDT-SWAP", targetContracts: 1, reason: "test" }]; }\n';
    const imported = mgr.importCartridge({
      filename: 'custom-alpha.json',
      content: {
        schemaVersion: 1,
        id: 'custom-alpha',
        name: 'Custom Alpha',
        version: '0.1.0',
        kind: 'custom',
        builtin: false,
        entry: './custom-alpha.mjs',
        description: 'test',
        enabled: true,
        mode: 'paper',
        allocationUsd: 100,
        risk: {maxLeverage: 1, stopLossPct: 2, maxDrawdownPct: 10, nativeStopLoss: true},
        params: {},
        paramSchema: [],
      },
      scriptFilename: 'custom-alpha.mjs',
      scriptContent: script,
    });
    assert.equal(imported.entry, './custom-alpha.mjs');
    const exported = mgr.exportCartridge('custom-alpha');
    assert.match(exported.script, /evaluate/);
    const cloned = mgr.clone('custom-alpha', {newId: 'custom-beta'});
    assert.equal(cloned.entry, './custom-beta.mjs');
    assert.equal(existsSync(join(mgr.dir, 'custom-beta.mjs')), true);
    mgr.remove('custom-alpha');
    assert.equal(existsSync(join(mgr.dir, 'custom-alpha.json')), false);
    assert.equal(existsSync(join(mgr.dir, 'custom-beta.mjs')), true);
    const persisted = JSON.parse(readFileSync(join(mgr.dir, 'custom-beta.json'), 'utf8'));
    assert.equal(persisted.id, 'custom-beta');
  } finally {
    rmSync(dataDir, {recursive: true, force: true});
  }
});
