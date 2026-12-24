/**
 * Smart Capital Allocator for Strategy Cartridges.
 *
 * Converts fixed-dollar or percent-of-equity budgets into live effective
 * allocations, keeps a reserve buffer, optionally shares idle capital, and
 * smoothly throttles risk as drawdown builds.
 */

import {problem} from './exchange.mjs';

export const ALLOCATION_MODES = Object.freeze(['fixed', 'percent']);

export const DEFAULT_ALLOCATOR_SETTINGS = Object.freeze({
  reserveBufferPct: 5,
  idleCapitalSharing: true,
  drawdownThrottle: true,
});

function fail(message) {
  throw problem(message);
}

function finite(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function allocationModeOf(cartridge) {
  return cartridge?.allocationMode === 'percent' ? 'percent' : 'fixed';
}

export function validateAllocatorSettings(input = {}, {partial = false} = {}) {
  if (input == null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) fail('allocator 设置必须是对象');
  const src = {...DEFAULT_ALLOCATOR_SETTINGS, ...input};
  const out = {};
  if (!partial || input.reserveBufferPct != null) {
    const n = Number(src.reserveBufferPct);
    if (!Number.isFinite(n) || n < 0 || n > 50) fail('reserveBufferPct 需在 0 到 50 之间');
    out.reserveBufferPct = n;
  }
  if (!partial || input.idleCapitalSharing != null) {
    if (typeof src.idleCapitalSharing !== 'boolean') fail('idleCapitalSharing 必须是布尔值');
    out.idleCapitalSharing = src.idleCapitalSharing;
  }
  if (!partial || input.drawdownThrottle != null) {
    if (typeof src.drawdownThrottle !== 'boolean') fail('drawdownThrottle 必须是布尔值');
    out.drawdownThrottle = src.drawdownThrottle;
  }
  return partial ? out : {...DEFAULT_ALLOCATOR_SETTINGS, ...out};
}

export function mergeAllocatorSettings(current, patch = {}) {
  const base = validateAllocatorSettings(current || {});
  const next = validateAllocatorSettings(patch, {partial: true});
  return validateAllocatorSettings({...base, ...next});
}

export function quoteFreeUsd(wallets = [], quote = 'USDT') {
  let total = 0;
  for (const wallet of wallets || []) {
    total += finite(wallet?.free?.[quote], 0);
  }
  return total;
}

export function computeAccountEquity({
  mode = 'paper',
  wallets = [],
  quote = 'USDT',
  totalExposureUsd = 0,
  liveGrossUsd = 0,
  paperEquityUsd = null,
  cartridgeEquityUsd = 0,
  fallbackUsd = 0,
} = {}) {
  const free = quoteFreeUsd(wallets, quote);
  const exposure = Math.max(0, finite(totalExposureUsd, 0), finite(liveGrossUsd, 0));
  if (mode === 'live') {
    const liveEquity = free + exposure;
    if (liveEquity > 0) return liveEquity;
  }
  const paper = finite(paperEquityUsd, NaN);
  if (Number.isFinite(paper) && paper > 0) return paper;
  const marked = Math.max(0, finite(cartridgeEquityUsd, 0));
  if (marked > 0) return marked;
  const walletEquity = free + Math.max(0, finite(totalExposureUsd, 0));
  if (walletEquity > 0) return walletEquity;
  return Math.max(0, finite(fallbackUsd, 0));
}

export function baseAllocationUsd(cartridge, deployableEquityUsd) {
  if (!cartridge || cartridge.enabled === false) return 0;
  if (allocationModeOf(cartridge) === 'percent') {
    const pct = clamp(finite(cartridge.allocationPct, 0), 0, 100);
    return Math.max(0, finite(deployableEquityUsd, 0) * pct / 100);
  }
  return Math.max(0, finite(cartridge.allocationUsd, 0));
}

/**
 * Drawdown throttle:
 * - below 50% of maxDrawdownPct → 1.0x
 * - from 50% to 100% → linear 1.0x → 0.5x
 * - at/above 100% → 0
 * When throttle is off, stay at 1.0x until the hard max-drawdown stop.
 */
export function drawdownRiskMultiplier({
  drawdownPct = 0,
  maxDrawdownPct = 100,
  enabled = true,
} = {}) {
  const dd = Math.max(0, finite(drawdownPct, 0));
  const maxDd = Math.max(0.1, finite(maxDrawdownPct, 100));
  if (dd + 1e-12 >= maxDd) return 0;
  if (!enabled) return 1;
  const start = 0.5 * maxDd;
  if (dd + 1e-12 < start) return 1;
  const span = Math.max(1e-12, maxDd - start);
  const t = clamp((dd - start) / span, 0, 1);
  return 1 - 0.5 * t;
}

export function hasActiveTargets(targets = []) {
  return (targets || []).some((row) => Math.abs(finite(row?.targetContracts, 0)) > 1e-12);
}

export function hasActiveSignals(signals = []) {
  if (!Array.isArray(signals)) return false;
  return signals.some((row) => {
    if (!row || typeof row !== 'object') return false;
    if (Math.abs(finite(row.dir, 0)) > 0) return true;
    if (Math.abs(finite(row.targetContracts, 0)) > 1e-12) return true;
    if (Math.abs(finite(row.qty, 0)) > 1e-12) return true;
    return false;
  });
}

export function isCartridgeIdle({
  cartridge,
  openPositionsCount = 0,
  targets = [],
  signals = [],
} = {}) {
  if (!cartridge || cartridge.enabled === false) return false;
  if (finite(openPositionsCount, 0) > 0) return false;
  if (hasActiveTargets(targets)) return false;
  if (hasActiveSignals(signals)) return false;
  return true;
}

function emptyRow(cartridge) {
  const mode = allocationModeOf(cartridge);
  return {
    id: cartridge.id,
    allocationMode: mode,
    allocationSource: mode,
    baseAllocationUsd: 0,
    normalizedAllocationUsd: 0,
    ownAllocationUsd: 0,
    borrowedUsd: 0,
    lentUsd: 0,
    effectiveAllocationUsd: 0,
    riskMultiplier: 1,
    idle: false,
    maxLeverage: finite(cartridge?.risk?.maxLeverage, 1),
    stopLossPct: finite(cartridge?.risk?.stopLossPct, 2),
    maxDrawdownPct: finite(cartridge?.risk?.maxDrawdownPct, 10),
  };
}

export function allocatePortfolio({
  cartridges = [],
  books = {},
  targetsById = {},
  signalsById = {},
  openPositionsById = {},
  accountEquityUsd = 0,
  settings = DEFAULT_ALLOCATOR_SETTINGS,
} = {}) {
  const cfg = validateAllocatorSettings(settings);
  const equity = Math.max(0, finite(accountEquityUsd, 0));
  const reserveBufferUsd = equity * cfg.reserveBufferPct / 100;
  const deployableEquityUsd = Math.max(0, equity - reserveBufferUsd);

  const rows = (cartridges || []).map((cartridge) => {
    const row = emptyRow(cartridge);
    const book = books[cartridge.id] || {};
    const drawdownPct = finite(book.drawdownPct, 0);
    row.drawdownPct = drawdownPct;
    row.riskMultiplier = cartridge.enabled === false
      ? 0
      : drawdownRiskMultiplier({
        drawdownPct,
        maxDrawdownPct: cartridge.risk?.maxDrawdownPct ?? 10,
        enabled: cfg.drawdownThrottle,
      });
    row.baseAllocationUsd = baseAllocationUsd(cartridge, deployableEquityUsd);
    row.idle = isCartridgeIdle({
      cartridge,
      openPositionsCount: openPositionsById[cartridge.id] ?? Object.values(book.positions || {}).filter((p) => p && Math.abs(finite(p.qty, 0)) > 0).length,
      targets: targetsById[cartridge.id] || [],
      signals: signalsById[cartridge.id] || [],
    });
    return row;
  });

  const requested = rows.reduce((sum, row) => sum + row.baseAllocationUsd, 0);
  const scale = requested > deployableEquityUsd + 1e-12 && requested > 0
    ? deployableEquityUsd / requested
    : 1;
  for (const row of rows) {
    row.normalizedAllocationUsd = row.baseAllocationUsd * scale;
    row.ownAllocationUsd = row.normalizedAllocationUsd * row.riskMultiplier;
    row.effectiveAllocationUsd = row.ownAllocationUsd;
  }

  if (cfg.idleCapitalSharing) {
    // Idle sharing is percent-only: fixed cartridges keep a hard allocationUsd cap
    // and never borrow from, or lend to, percent-mode cartridges.
    const enabled = (id) => cartridges.find((c) => c.id === id)?.enabled !== false;
    const percentRows = rows.filter((row) => row.allocationMode === 'percent' && enabled(row.id));
    const idleRows = percentRows.filter((row) => row.idle && row.ownAllocationUsd > 0);
    const activeRows = percentRows.filter((row) => !row.idle && row.effectiveAllocationUsd >= 0 && row.riskMultiplier > 0);
    const idlePool = idleRows.reduce((sum, row) => sum + row.ownAllocationUsd, 0);
    const activeWeight = activeRows.reduce((sum, row) => sum + Math.max(row.ownAllocationUsd, 1e-9), 0);
    if (idlePool > 1e-12 && activeRows.length && activeWeight > 0) {
      for (const idle of idleRows) {
        idle.lentUsd = idle.ownAllocationUsd;
        idle.effectiveAllocationUsd = 0;
      }
      let remaining = idlePool;
      activeRows.forEach((row, index) => {
        const cart = cartridges.find((c) => c.id === row.id);
        const weight = Math.max(row.ownAllocationUsd, 1e-9);
        let borrow = index === activeRows.length - 1
          ? remaining
          : idlePool * (weight / activeWeight);
        borrow = Math.max(0, Math.min(borrow, remaining));
        const leverage = Math.max(0.01, finite(cart?.risk?.maxLeverage, 1));
        const maxAllocByLeverage = deployableEquityUsd;
        const room = Math.max(0, maxAllocByLeverage - row.ownAllocationUsd);
        borrow = Math.min(borrow, room);
        // Borrowed capital still trades under this cartridge's own leverage cap:
        // notional budget remains effectiveAllocationUsd * maxLeverage.
        void leverage;
        row.borrowedUsd = borrow;
        row.effectiveAllocationUsd = row.ownAllocationUsd + borrow;
        if (borrow > 1e-12) row.allocationSource = 'shared';
        remaining -= borrow;
      });
      if (remaining > 1e-9 && idleRows.length) {
        // Unplaced remainder stays with idle cartridges rather than disappearing.
        const idleWeight = idleRows.reduce((sum, row) => sum + row.lentUsd, 0) || idleRows.length;
        for (const idle of idleRows) {
          const giveBack = remaining * ((idle.lentUsd || 1) / idleWeight);
          idle.lentUsd = Math.max(0, idle.lentUsd - giveBack);
          idle.effectiveAllocationUsd += giveBack;
        }
      }
    }
  }

  let allocatedUsd = 0;
  const byId = {};
  for (const row of rows) {
    allocatedUsd += row.effectiveAllocationUsd;
    byId[row.id] = row;
  }
  allocatedUsd = Math.min(allocatedUsd, deployableEquityUsd);
  const idleUsd = Math.max(0, deployableEquityUsd - allocatedUsd);
  const roundUsd = (value) => Math.round((Number(value) || 0) * 1e8) / 1e8;

  return {
    byId,
    summary: {
      accountEquityUsd: roundUsd(equity),
      reserveBufferUsd: roundUsd(reserveBufferUsd),
      deployableEquityUsd: roundUsd(deployableEquityUsd),
      allocatedUsd: roundUsd(allocatedUsd),
      idleUsd: roundUsd(idleUsd),
      reserveBufferPct: cfg.reserveBufferPct,
      idleCapitalSharing: cfg.idleCapitalSharing,
      drawdownThrottle: cfg.drawdownThrottle,
    },
  };
}

export function minContractNotionalUsd(spec, price) {
  const minSz = finite(spec?.minSz, NaN);
  const px = finite(price, NaN);
  if (!Number.isFinite(minSz) || minSz <= 0 || !Number.isFinite(px) || px <= 0) return 0;
  const mult = finite(spec?.ctVal, 1) * finite(spec?.ctMult, 1);
  return minSz * mult * px;
}

export function quotePrice(quote) {
  return Math.max(
    finite(quote?.ask, 0),
    finite(quote?.bid, 0),
    finite(quote?.last, 0),
    0,
  );
}
