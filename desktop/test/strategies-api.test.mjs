import {mkdtempSync, rmSync, existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';

const engineRoot = join(import.meta.dirname, '..', 'engine');
const {Desk} = await import(pathToFileURL(join(engineRoot, 'lib', 'service.mjs')).href);
const {Ledger} = await import(pathToFileURL(join(engineRoot, 'lib', 'ledger.mjs')).href);
const {config, defaults} = await import(pathToFileURL(join(engineRoot, 'lib', 'config.mjs')).href);

async function withDesk(fn) {
  const dataDir = mkdtempSync(join(tmpdir(), 'arbdesk-api-'));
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

test('GET /api/state keeps cartridges and v2 signals when global mode is live', async () => {
  await withDesk(async ({desk, origin, token}) => {
    let snap = null;
    for (let i = 0; i < 40; i++) {
      snap = (await api(origin, token, '/api/state')).data;
      if (snap?.v2 && Array.isArray(snap.cartridges) && snap.cartridges.length >= 3) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(Array.isArray(snap.cartridges) && snap.cartridges.length >= 3);
    assert.ok(snap.v2);
    desk.engine.c.mode = 'live';
    await desk.syncV2Paper();
    assert.ok(desk.v2Paper, 'switching to live must not tear down V2 runtime');
    const liveSnap = (await api(origin, token, '/api/state')).data;
    assert.ok(liveSnap.v2, 'v2 snapshot missing in live mode');
    assert.ok(Array.isArray(liveSnap.cartridges) && liveSnap.cartridges.length >= 3);
    assert.ok(liveSnap.cartridges.every((c) => c.runtime && c.runtime.protection));
    const meta = (await api(origin, token, '/api/meta')).data;
    assert.ok(meta.v2);
    assert.ok(Array.isArray(meta.cartridges));
  });
});

test('HTTP /api/strategies routes cover list update import export clone delete reset', async () => {
  await withDesk(async ({origin, token, dataDir}) => {
    const listed = await api(origin, token, '/api/strategies');
    assert.equal(listed.res.status, 200);
    assert.equal(listed.data.strategiesDir, join(dataDir, 'strategies'));
    assert.ok(listed.data.totalAllocationUsd > 0);
    assert.equal(listed.data.cartridges.length, 3);
    assert.ok(listed.data.allocator);
    assert.equal(listed.data.allocator.reserveBufferPct, 5);
    assert.equal(existsSync(join(dataDir, 'strategies', 'v1-funding-arb.json')), true);

    const updated = await api(origin, token, '/api/strategies/update', {
      method: 'POST',
      body: {id: 'v2-stat-arb-6pair', enabled: false, allocationUsd: 275, params: {zEntry: 2.2}},
    });
    assert.equal(updated.res.status, 200);
    assert.equal(updated.data.cartridge.enabled, false);
    assert.equal(updated.data.cartridge.allocationUsd, 275);
    assert.equal(updated.data.cartridge.params.zEntry, 2.2);

    const cloned = await api(origin, token, '/api/strategies/clone', {
      method: 'POST',
      body: {id: 'v2-trend-1d', newId: 'trend-copy', name: '趋势副本'},
    });
    assert.equal(cloned.res.status, 200);
    assert.equal(cloned.data.cartridge.builtin, false);
    assert.equal(cloned.data.cartridge.enabled, false);

    const exported = await api(origin, token, '/api/strategies/export?id=trend-copy');
    assert.equal(exported.res.status, 200);
    assert.equal(exported.data.cartridge.id, 'trend-copy');
    assert.equal(exported.data.schemaVersion, 1);

    const imported = await api(origin, token, '/api/strategies/import', {
      method: 'POST',
      body: {
        filename: 'trend-friend.json',
        content: {...exported.data, cartridge: {...exported.data.cartridge, id: 'trend-friend'}},
      },
    });
    assert.equal(imported.res.status, 200);
    assert.equal(imported.data.cartridge.id, 'trend-friend');

    const denied = await api(origin, token, '/api/strategies/delete', {
      method: 'POST',
      body: {id: 'v1-funding-arb'},
    });
    assert.equal(denied.res.status, 400);
    assert.match(denied.data.error, /内置/);

    const deleted = await api(origin, token, '/api/strategies/delete', {
      method: 'POST',
      body: {id: 'trend-copy'},
    });
    assert.equal(deleted.res.status, 200);
    assert.equal(deleted.data.ok, true);

    await api(origin, token, '/api/strategies/update', {
      method: 'POST',
      body: {id: 'v1-funding-arb', allocationUsd: 9},
    });
    const reset = await api(origin, token, '/api/strategies/reset', {
      method: 'POST',
      body: {id: 'v1-funding-arb'},
    });
    assert.equal(reset.res.status, 200);
    assert.equal(reset.data.cartridge.allocationUsd, 45);

    const traversal = await api(origin, token, '/api/strategies/update', {
      method: 'POST',
      body: {id: '../secret', enabled: true},
    });
    assert.equal(traversal.res.status, 400);

    const opened = await api(origin, token, '/api/desktop/open', {
      method: 'POST',
      body: {target: 'strategies'},
    });
    assert.equal(opened.res.status, 200);
    assert.equal(opened.data.ok, true);
    assert.equal(opened.data.target, 'strategies');
    assert.equal(opened.data.opened, join(dataDir, 'strategies'));
  });
});
