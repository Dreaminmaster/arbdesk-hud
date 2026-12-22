import { Desk } from './lib/service.mjs';
import { Ledger } from './lib/ledger.mjs';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ensureDataDir, resolveDataDir, sqlitePath } from './lib/paths.mjs';

const folder = ensureDataDir(resolveDataDir());
const logPath = join(folder, 'logs', 'live-okx.log');
const statusPath = join(folder, 'live-okx-status.json');

function log(msg, obj) {
  const line = `[${new Date().toISOString()}] ${msg}${obj ? ' ' + JSON.stringify(obj) : ''}\n`;
  appendFileSync(logPath, line);
  process.stdout.write(line);
}

const apiKey = process.env.OKX_API_KEY;
const secret = process.env.OKX_API_SECRET;
const password = process.env.OKX_API_PASSPHRASE;
if (!apiKey || !secret || !password) {
  log('FATAL: Missing OKX_API_KEY / OKX_API_SECRET / OKX_API_PASSPHRASE env vars');
  process.exit(1);
}

const db = new Ledger(sqlitePath(folder));
const desk = new Desk(db, { disableAutostart: true });

const liveCfg = {
  mode: 'live',
  venues: ['okx'],
  strategies: ['basis', 'funding', 'cycle'],
  symbols: [
    'VVV/USDT', 'PROS/USDT', 'HYPE/USDT', 'TAO/USDT',
    'UNI/USDT', 'LTC/USDT', 'BTC/USDT', 'ETH/USDT', 'SOL/USDT', 'ETH/BTC'
  ],
  quote: 'USDT',
  size: 20,
  minBps: 5,
  slipBps: 2,
  exitBps: 2,
  rebalanceBps: 10,
  hours: 168,
  maxAge: 5000,
  maxSkew: 2000,
  cooldown: 30,
  transport: 'auto',
  autoFees: true,
  autoSize: true,
  trim: true,
  maxTotalExposureUsd: 45,
  maxVenueExposureUsd: 45,
  maxDailyLossUsd: 5,
  maxTradeLossUsd: 2,
  minDepthMultiple: 2,
  hedgeRetries: 2,
  hedgeSlipBps: 25,
  hedgeMultiLeg: true,
  maxOrderLatencyMs: 3000,
  allowAutoResume: false,
  realisticPaper: true,
};

let timer = null;
let closing = false;

async function shutdown(sig) {
  if (closing) return;
  closing = true;
  if (timer) clearInterval(timer);
  log('Shutting down cleanly', { sig });
  try { await desk.close(); } catch (e) { log('Close error', { err: e.message }); }
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

try {
  const url = await desk.listen(Number(process.env.ARBDESK_PORT || 17876));
  log('ArbDesk server listening', { url });
  await desk.command('/api/start', {
    cfg: liveCfg,
    keys: { okx: { apiKey, secret, password } },
    remember: false,
  });
  log('OKX live engine started', {
    venues: liveCfg.venues,
    strategies: liveCfg.strategies,
    symbols: liveCfg.symbols.length,
    size: liveCfg.size,
    maxTotalExposureUsd: liveCfg.maxTotalExposureUsd,
    maxDailyLossUsd: liveCfg.maxDailyLossUsd,
  });

  const writeStatus = () => {
    try {
      const snap = desk.engine?.snapshot();
      if (!snap) return;
      const summary = {
        at: new Date().toISOString(),
        mode: snap.mode,
        running: snap.running,
        ready: snap.ready,
        locked: snap.locked,
        routeCount: snap.routeCount,
        positionsCount: snap.positions?.length || 0,
        jobsCount: snap.jobs?.length || 0,
        risk: snap.risk,
        venues: snap.venues,
        topRoutes: (snap.rows || []).slice(0, 5).map(r => ({
          type: r.type,
          route: r.route,
          bps: +Number(r.bps || 0).toFixed(2),
          net: +Number(r.net || 0).toFixed(4),
          worstNet: r.worstNet != null ? +Number(r.worstNet).toFixed(4) : null,
          blocked: r.blocked || null,
        })),
        recentJobs: (snap.jobs || []).slice(0, 5).map(j => ({
          id: j.id, state: j.state, type: j.type, route: j.route, net: j.net, note: j.note,
        })),
        positions: snap.positions || [],
      };
      writeFileSync(statusPath, JSON.stringify(summary, null, 2));
    } catch (e) {
      log('Status write error', { err: e.message });
    }
  };

  setTimeout(writeStatus, 6000);
  timer = setInterval(writeStatus, 30000);
} catch (e) {
  log('Startup failed', { err: e.message });
  await desk.close().catch(() => {});
  process.exit(1);
}
