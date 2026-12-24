import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');

function loadMetrics() {
  const src = readFileSync(join(desktop, 'ui', 'desk-metrics.js'), 'utf8');
  const sandbox = {globalThis: {}};
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox);
  return sandbox.ArbDeskDeskMetrics;
}

const liveSnap = {
  mode: 'live',
  wallets: [
    {key: 'okx|trading', free: {USDT: 113.79}},
  ],
  risk: {
    totalExposureUsd: 37.27,
    dailyPnl: -0.2054,
    dailyUnrealizedPnl: -0.2054,
  },
  positions: [
    {
      id: '46c3afb4-b33a-4bc7-9fe4-71cd317cc226',
      route: 'PROS/USDT',
      type: 'funding',
      qty: 32,
      entryBuy: 0.5836,
      legs: [{kind: 'spot', symbol: 'PROS/USDT', side: 'buy'}],
    },
    {
      id: '21415804-5b93-4cb5-9cb2-521a8bc96998',
      route: 'VVV/USDT',
      type: 'funding',
      qty: 0.6,
      entryBuy: 1.2,
      legs: [{kind: 'spot', symbol: 'VVV/USDT', side: 'buy'}],
    },
  ],
  routeCount: 4,
  v2: {
    ready: true,
    blended: {equity: 1000, grossUsd: 0, pnlUsd: 0},
    openPositions: [],
    pairs: {a: {}, b: {}, c: {}, d: {}, e: {}, f: {}},
  },
  cartridges: [
    {
      id: 'v1-funding-arb',
      name: 'OKX 现期资金费率套利',
      kind: 'funding-arb',
      enabled: true,
      mode: 'live',
      runtime: {
        signals: [
          {route: 'PROS/USDT', qty: 32, type: 'funding'},
          {route: 'VVV/USDT', qty: 0.6, type: 'funding'},
        ],
        openPositionsCount: 0,
        positions: [],
        netPnlUsd: 0,
      },
    },
    {
      id: 'v2-stat-arb-6pair',
      kind: 'stat-arb',
      enabled: true,
      mode: 'paper',
      runtime: {openPositionsCount: 0, positions: [], netPnlUsd: 0, grossUsd: 0},
    },
  ],
};

const paperSnap = {
  ...liveSnap,
  mode: 'paper',
  wallets: [{key: 'okx|trading', free: {USDT: 12}}],
  positions: [],
};

test('live-mode KPIs use OKX wallet, live exposure, live PnL, and live positions over paper v2', () => {
  const metrics = loadMetrics();
  const live = metrics.deskKpis(liveSnap, {cfg: {mode: 'live', quote: 'USDT'}});
  assert.equal(live.source, 'live');
  assert.ok(Math.abs(live.balanceUsd - 113.79) < 1e-9);
  assert.ok(Math.abs(live.exposureUsd - 37.27) < 1e-9);
  assert.ok(Math.abs(live.pnlUsd - (-0.2054)) < 1e-9);
  assert.equal(live.positionsCount, 2);
  assert.notEqual(live.balanceUsd, 1000);
  assert.notEqual(live.positionsCount, 0);

  const paper = metrics.deskKpis(paperSnap, {cfg: {mode: 'paper', quote: 'USDT'}});
  assert.equal(paper.source, 'paper');
  assert.equal(paper.balanceUsd, 1000);
  assert.equal(paper.exposureUsd, 0);
  assert.equal(paper.pnlUsd, 0);
  assert.equal(paper.positionsCount, 0);
});

test('live-mode positions table prefers state.positions over empty paper v2 book', () => {
  const metrics = loadMetrics();
  const liveRows = metrics.deskPositionRows(liveSnap, {cfg: {mode: 'live'}});
  assert.equal(liveRows.length, 2);
  assert.equal(liveRows[0].kind, 'v1');
  assert.equal(liveRows[0].position.route, 'PROS/USDT');
  assert.equal(liveRows[1].position.qty, 0.6);

  const paperRows = metrics.deskPositionRows(paperSnap, {cfg: {mode: 'paper'}});
  assert.equal(paperRows.length, 0);

  const withLiveCart = {
    ...liveSnap,
    cartridges: [
      ...liveSnap.cartridges,
      {
        id: 'v2-trend-1d',
        name: 'OKX 日线波动率趋势',
        kind: 'trend-1d',
        enabled: true,
        mode: 'live',
        runtime: {
          positions: [{symbol: 'BTC-USDT-SWAP', qty: 0.01, avg: 90000, markPx: 90100, unrealUsd: 1}],
          openPositionsCount: 1,
          grossUsd: 901,
          netPnlUsd: 1,
        },
      },
    ],
  };
  const mixed = metrics.deskKpis(withLiveCart, {cfg: {mode: 'live', quote: 'USDT'}});
  assert.equal(mixed.positionsCount, 3);
  assert.ok(Math.abs(mixed.exposureUsd - (37.27 + 901)) < 1e-9);
  assert.ok(Math.abs(mixed.pnlUsd - (-0.2054 + 1)) < 1e-9);
  const mixedRows = metrics.deskPositionRows(withLiveCart, {cfg: {mode: 'live'}});
  assert.equal(mixedRows.length, 3);
  assert.equal(mixedRows[2].kind, 'cartridge');
});

test('cartridge signal tables use Chinese headers and hide raw funding UUIDs', () => {
  const metrics = loadMetrics();
  const funding = metrics.cartridgeSignalTable({
    kind: 'funding-arb',
    runtime: {
      signals: [
        {id: '46c3afb4-b33a-4bc7-9fe4-71cd317cc226', route: 'PROS/USDT', qty: 32, type: 'funding'},
        {id: '21415804-5b93-4cb5-9cb2-521a8bc96998', route: 'VVV/USDT', qty: 0.6, type: 'funding'},
      ],
    },
  });
  assert.deepEqual([...funding.headers], ['标的', '数量', '类型']);
  assert.equal(funding.rows[0][0], 'PROS/USDT');
  assert.equal(funding.rows[1][0], 'VVV/USDT');
  assert.ok(!JSON.stringify(funding).includes('46c3afb4-b33a-4bc7-9fe4-71cd317cc226'));

  const stat = metrics.cartridgeSignalTable({
    kind: 'stat-arb',
    runtime: {signals: [{pair: 'ETH/BTC', z: 1.75, dir: 0, beta: 0.82}]},
  });
  assert.deepEqual([...stat.headers], ['交易对', 'Z-Score', '方向', 'Beta']);

  const trend = metrics.cartridgeSignalTable({
    kind: 'trend-1d',
    runtime: {signals: [{symbol: 'BTC-USDT-SWAP', breakout: 'inside', close: 90000, stopTriggerPx: 85000}]},
  });
  assert.deepEqual([...trend.headers], ['标的', '形态', '现价', '止损']);
});

test('UI sources keep live KPI helpers, nowrap CSV button, and Chinese signal headers', () => {
  const app = readFileSync(join(desktop, 'ui', 'app.js'), 'utf8');
  const html = readFileSync(join(desktop, 'ui', 'index.html'), 'utf8');
  const css = readFileSync(join(desktop, 'ui', 'styles.css'), 'utf8');
  assert.ok(html.includes('/desk-metrics.js'));
  assert.ok(app.includes('deskMetrics.deskKpis'));
  assert.ok(app.includes('state.snap?.mode === "live"'));
  assert.ok(css.includes('#btn-csv'));
  assert.ok(css.includes('white-space: nowrap'));
  assert.ok(css.includes('flex-shrink: 0'));
  assert.ok(!app.includes('keys.map((k) => `<th>${esc(k)}</th>`)'));
});
