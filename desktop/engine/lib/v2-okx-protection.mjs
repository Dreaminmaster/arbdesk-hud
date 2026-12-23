/**
 * OKX v5 Exchange-Native Stop-Loss / Take-Profit Protection & Crash-Safe Restart Reconciliation.
 *
 * Ensures directional Sleeve B positions and emergency Sleeve C stops stay protected on OKX
 * servers even when the user's Mac/Windows machine shuts down, sleeps, or loses internet.
 */

import { decimalsOf, roundDec } from "./v2-strategies.mjs";

/**
 * Round a price to an instrument's tickSz and format as an exact OKX decimal string.
 * @param {number} price
 * @param {number|string} tickSz
 * @param {"nearest"|"down"|"up"} mode
 */
export function roundToTick(price, tickSz, mode = "nearest") {
  const px = Number(price);
  const tick = Number(tickSz);
  if (!Number.isFinite(px) || px <= 0) throw new Error(`Invalid price: ${price}`);
  if (!Number.isFinite(tick) || tick <= 0) throw new Error(`Invalid tickSz: ${tickSz}`);

  const dec = decimalsOf(tick);
  const ratio = px / tick;
  let steps;
  if (mode === "down") {
    steps = Math.floor(ratio + 1e-9);
  } else if (mode === "up") {
    steps = Math.ceil(ratio - 1e-9);
  } else {
    steps = Math.round(ratio);
  }
  const rounded = Math.max(tick, steps * tick);
  return rounded.toFixed(dec);
}

/**
 * Format contract size aligned to lotSz as a clean decimal string.
 */
export function formatSize(sz, spec) {
  const abs = Math.abs(Number(sz));
  if (!Number.isFinite(abs) || abs <= 0) throw new Error(`Invalid size: ${sz}`);
  if (!spec) return String(abs);
  const lot = Number(spec.lotSz);
  const minSz = Number(spec.minSz ?? lot);
  const dec = decimalsOf(lot);
  const aligned = roundDec(Math.floor(abs / lot + 1e-9) * lot, dec);
  if (aligned < minSz - 1e-12) {
    throw new Error(`Size ${abs} below minSz ${minSz}`);
  }
  return aligned.toFixed(dec);
}

/**
 * Build a validated OKX v5 conditional algo order payload (POST /api/v5/trade/order-algo).
 * Always enforces ordType: "conditional" and reduceOnly: true.
 */
export function buildAlgoStopOrder({
  instId,
  side,
  sz,
  slTriggerPx,
  tpTriggerPx,
  slOrdPx = "-1",
  tpOrdPx = "-1",
  tdMode = "cross",
  triggerPxType = "mark",
  posSide,
  algoClOrdId,
  spec,
}) {
  if (!instId || typeof instId !== "string") throw new Error("instId is required");
  if (side !== "buy" && side !== "sell") throw new Error(`Invalid closing side: ${side}`);
  if (slTriggerPx == null && tpTriggerPx == null) {
    throw new Error("At least one of slTriggerPx or tpTriggerPx is required");
  }

  // Closing side "sell" protects a LONG position -> round SL down (conservative)
  // Closing side "buy" protects a SHORT position -> round SL up (conservative)
  const slRoundMode = side === "sell" ? "down" : "up";
  const tpRoundMode = side === "sell" ? "up" : "down";

  const body = {
    instId,
    tdMode,
    side,
    ordType: "conditional",
    sz: formatSize(sz, spec),
    reduceOnly: true,
  };

  if (posSide) body.posSide = posSide;
  if (algoClOrdId) body.algoClOrdId = algoClOrdId;

  if (slTriggerPx != null) {
    body.slTriggerPx = spec
      ? roundToTick(slTriggerPx, spec.tickSz, slRoundMode)
      : String(Number(slTriggerPx));
    body.slTriggerPxType = triggerPxType;
    body.slOrdPx = String(slOrdPx);
  }

  if (tpTriggerPx != null) {
    body.tpTriggerPx = spec
      ? roundToTick(tpTriggerPx, spec.tickSz, tpRoundMode)
      : String(Number(tpTriggerPx));
    body.tpTriggerPxType = triggerPxType;
    body.tpOrdPx = String(tpOrdPx);
  }

  const check = validateAlgoStopPayload(body, spec);
  if (!check.ok) {
    throw new Error(`Invalid OKX algo stop payload: ${check.errors.join("; ")}`);
  }

  return {
    endpoint: "/api/v5/trade/order-algo",
    method: "POST",
    body,
  };
}

/**
 * Build an attachAlgoOrds array element for OKX v5 entry orders (POST /api/v5/trade/order)
 * so exchange-native stop-loss / take-profit is attached atomically with the entry fill.
 */
export function buildAttachAlgoOrds({
  positionDir,
  slTriggerPx,
  tpTriggerPx,
  slOrdPx = "-1",
  tpOrdPx = "-1",
  triggerPxType = "mark",
  attachAlgoClOrdId,
  spec,
}) {
  if (positionDir !== 1 && positionDir !== -1) {
    throw new Error(`positionDir must be 1 (long) or -1 (short), got ${positionDir}`);
  }
  if (slTriggerPx == null && tpTriggerPx == null) {
    throw new Error("At least one of slTriggerPx or tpTriggerPx is required");
  }
  const slRoundMode = positionDir === 1 ? "down" : "up";
  const tpRoundMode = positionDir === 1 ? "up" : "down";

  const entry = {};
  if (attachAlgoClOrdId) entry.attachAlgoClOrdId = attachAlgoClOrdId;
  if (slTriggerPx != null) {
    entry.slTriggerPx = spec
      ? roundToTick(slTriggerPx, spec.tickSz, slRoundMode)
      : String(Number(slTriggerPx));
    entry.slTriggerPxType = triggerPxType;
    entry.slOrdPx = String(slOrdPx);
  }
  if (tpTriggerPx != null) {
    entry.tpTriggerPx = spec
      ? roundToTick(tpTriggerPx, spec.tickSz, tpRoundMode)
      : String(Number(tpTriggerPx));
    entry.tpTriggerPxType = triggerPxType;
    entry.tpOrdPx = String(tpOrdPx);
  }
  return [entry];
}

/**
 * Validate an OKX v5 conditional stop-loss / take-profit payload.
 */
export function validateAlgoStopPayload(payload, spec = null) {
  const errors = [];
  if (!payload || typeof payload !== "object") {
    return { ok: false, errors: ["payload must be an object"] };
  }
  if (!payload.instId || typeof payload.instId !== "string") errors.push("missing instId");
  if (payload.ordType !== "conditional") errors.push(`ordType must be 'conditional', got '${payload.ordType}'`);
  if (payload.reduceOnly !== true) errors.push("reduceOnly must be boolean true");
  if (payload.side !== "buy" && payload.side !== "sell") errors.push(`invalid side '${payload.side}'`);

  const sz = Number(payload.sz);
  if (!Number.isFinite(sz) || sz <= 0) errors.push(`invalid sz '${payload.sz}'`);

  const hasSl = payload.slTriggerPx != null;
  const hasTp = payload.tpTriggerPx != null;
  if (!hasSl && !hasTp) errors.push("must specify slTriggerPx or tpTriggerPx");

  const validTypes = new Set(["last", "index", "mark"]);
  if (hasSl) {
    const sl = Number(payload.slTriggerPx);
    if (!Number.isFinite(sl) || sl <= 0) errors.push(`invalid slTriggerPx '${payload.slTriggerPx}'`);
    if (payload.slOrdPx !== "-1" && !(Number(payload.slOrdPx) > 0)) {
      errors.push(`invalid slOrdPx '${payload.slOrdPx}'`);
    }
    if (payload.slTriggerPxType && !validTypes.has(payload.slTriggerPxType)) {
      errors.push(`invalid slTriggerPxType '${payload.slTriggerPxType}'`);
    }
    if (spec && Number.isFinite(sl) && sl > 0) {
      const tick = Number(spec.tickSz);
      const rem = Math.abs(sl / tick - Math.round(sl / tick));
      if (rem > 1e-6) errors.push(`slTriggerPx ${payload.slTriggerPx} not aligned to tickSz ${tick}`);
    }
  }
  if (hasTp) {
    const tp = Number(payload.tpTriggerPx);
    if (!Number.isFinite(tp) || tp <= 0) errors.push(`invalid tpTriggerPx '${payload.tpTriggerPx}'`);
    if (payload.tpOrdPx !== "-1" && !(Number(payload.tpOrdPx) > 0)) {
      errors.push(`invalid tpOrdPx '${payload.tpOrdPx}'`);
    }
  }
  if (spec && Number.isFinite(sz) && sz > 0) {
    const minSz = Number(spec.minSz ?? spec.lotSz);
    const lot = Number(spec.lotSz);
    if (sz < minSz - 1e-12) errors.push(`sz ${sz} below minSz ${minSz}`);
    const remLot = Math.abs(sz / lot - Math.round(sz / lot));
    if (remLot > 1e-6) errors.push(`sz ${sz} not aligned to lotSz ${lot}`);
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Compute Sleeve B protective server-side stop price (tighter of 3x ATR(14) trail or Donchian 10d exit).
 */
export function computeSleeveBStopPrice({ dir, extremePx, atr14, atrMult = 3.0, donchianExitPx = null, spec = null }) {
  if (dir !== 1 && dir !== -1) throw new Error(`Invalid dir: ${dir}`);
  const rawAtrStop = dir === 1 ? extremePx - atrMult * atr14 : extremePx + atrMult * atr14;
  let trigger = rawAtrStop;
  if (donchianExitPx != null && Number.isFinite(donchianExitPx)) {
    trigger = dir === 1 ? Math.max(rawAtrStop, donchianExitPx) : Math.min(rawAtrStop, donchianExitPx);
  }
  trigger = Math.max(trigger, spec ? Number(spec.tickSz) : 1e-8);
  if (spec) {
    return Number(roundToTick(trigger, spec.tickSz, dir === 1 ? "down" : "up"));
  }
  return trigger;
}

/**
 * Compute emergency catastrophic stop-loss for a Sleeve C leg when offline.
 */
export function computeSleeveCEmergencyStop({ dir, entryPx, stopPct = 0.08, spec = null }) {
  if (dir !== 1 && dir !== -1) throw new Error(`Invalid dir: ${dir}`);
  const raw = dir === 1 ? entryPx * (1 - stopPct) : entryPx * (1 + stopPct);
  const trigger = Math.max(raw, spec ? Number(spec.tickSz) : 1e-8);
  if (spec) {
    return Number(roundToTick(trigger, spec.tickSz, dir === 1 ? "down" : "up"));
  }
  return trigger;
}

/**
 * Crash-Safe Restart Reconciliation.
 *
 * Compares live OKX exchange positions & pending conditional algo orders against local persisted
 * state on reconnect/restart:
 * - Adopts exchange position truth (never duplicates entries for already-open positions).
 * - Clears ghost local positions that were closed while offline.
 * - Flags and generates repair payloads for any open position missing a valid reduceOnly SL.
 * - Flags orphan conditional algo orders on flat symbols for cancellation.
 */
export function reconcilePositions({
  localPositions = {},
  exchangePositions = [],
  exchangeAlgoOrders = [],
  specs = {},
  defaultEmergencyStopPct = 0.08,
  tdMode = "cross",
}) {
  const exMap = new Map();
  for (const p of exchangePositions) {
    const qty = Number(p.pos ?? p.qty ?? 0);
    if (!Number.isFinite(qty) || Math.abs(qty) < 1e-12) continue;
    exMap.set(p.instId, {
      instId: p.instId,
      qty,
      avgPx: Number(p.avgPx ?? p.avg ?? 0),
      markPx: Number(p.markPx ?? p.avgPx ?? p.avg ?? 0),
      dir: qty > 0 ? 1 : -1,
    });
  }

  const algoByInst = new Map();
  for (const o of exchangeAlgoOrders) {
    if (o.state && o.state !== "live" && o.state !== "effective") continue;
    const list = algoByInst.get(o.instId) || [];
    list.push(o);
    algoByInst.set(o.instId, list);
  }

  const adoptedPositions = {};
  const actions = [];
  const repairAlgoOrders = [];
  const cancelAlgoOrders = [];
  const blockedDuplicateEntries = new Set();

  // 1. Inspect every live exchange position (exchange is source of truth)
  for (const [instId, ex] of exMap.entries()) {
    const loc = localPositions[instId];
    const locQty = Number(loc?.qty ?? 0);
    const closingSide = ex.dir === 1 ? "sell" : "buy";
    const spec = specs[instId] || null;

    blockedDuplicateEntries.add(instId);

    adoptedPositions[instId] = {
      qty: ex.qty,
      avg: ex.avgPx,
      dir: ex.dir,
      sleeve: loc?.sleeve ?? "ADOPTED",
      extremePx: loc?.extremePx ?? ex.markPx,
      atr14: loc?.atr14 ?? null,
      donchianExitPx: loc?.donchianExitPx ?? null,
      reconciledFromExchange: true,
    };

    if (Math.abs(locQty) < 1e-12) {
      actions.push({
        type: "ADOPT_UNEXPECTED",
        instId,
        exchangeQty: ex.qty,
        localQty: 0,
        note: "Position open on OKX but absent locally; adopted without re-entering",
      });
    } else if (Math.abs(locQty - ex.qty) > 1e-9) {
      actions.push({
        type: "SYNC_QTY_MISMATCH",
        instId,
        exchangeQty: ex.qty,
        localQty: locQty,
        note: "Adopted exchange contract quantity as truth",
      });
    }

    // Check whether a valid reduceOnly server-side stop-loss covers this position
    const algos = algoByInst.get(instId) || [];
    const hasValidSl = algos.some((a) => {
      const aReduce = a.reduceOnly === true || a.reduceOnly === "true";
      const aSideOk = a.side === closingSide;
      const aSz = Number(a.sz ?? 0);
      const aSl = Number(a.slTriggerPx ?? 0);
      return aReduce && aSideOk && aSl > 0 && aSz >= Math.abs(ex.qty) - 1e-9;
    });

    if (!hasValidSl) {
      const refPx = ex.markPx > 0 ? ex.markPx : ex.avgPx;
      let slTriggerPx;
      if (loc?.atr14 != null && loc.atr14 > 0) {
        slTriggerPx = computeSleeveBStopPrice({
          dir: ex.dir,
          extremePx: loc.extremePx ?? refPx,
          atr14: loc.atr14,
          donchianExitPx: loc.donchianExitPx ?? null,
          spec,
        });
      } else {
        slTriggerPx = computeSleeveCEmergencyStop({
          dir: ex.dir,
          entryPx: refPx,
          stopPct: defaultEmergencyStopPct,
          spec,
        });
      }

      const order = buildAlgoStopOrder({
        instId,
        side: closingSide,
        sz: Math.abs(ex.qty),
        slTriggerPx,
        slOrdPx: "-1",
        tdMode,
        triggerPxType: "mark",
        spec,
      });
      repairAlgoOrders.push(order);
      actions.push({
        type: "REPAIR_MISSING_SL",
        instId,
        closingSide,
        sz: Math.abs(ex.qty),
        slTriggerPx: order.body.slTriggerPx,
        note: "No valid reduceOnly server-side stop-loss found on OKX; generated repair algo order",
      });
    }
  }

  // 2. Clear ghost local positions that are flat on exchange
  for (const [instId, loc] of Object.entries(localPositions)) {
    const locQty = Number(loc?.qty ?? 0);
    if (Math.abs(locQty) > 1e-12 && !exMap.has(instId)) {
      actions.push({
        type: "CLEAR_GHOST_LOCAL",
        instId,
        localQty: locQty,
        exchangeQty: 0,
        note: "Local position is flat on OKX (likely stopped out while offline); cleared locally",
      });
    }
  }

  // 3. Flag orphan algo orders on flat symbols
  for (const [instId, algos] of algoByInst.entries()) {
    if (!exMap.has(instId)) {
      for (const a of algos) {
        cancelAlgoOrders.push({ instId, algoId: a.algoId });
        actions.push({
          type: "CANCEL_ORPHAN_ALGO",
          instId,
          algoId: a.algoId,
          note: "Conditional algo order exists for flat symbol; queued for cancellation",
        });
      }
    }
  }

  return {
    adoptedPositions,
    actions,
    repairAlgoOrders,
    cancelAlgoOrders,
    blockedDuplicateEntries: [...blockedDuplicateEntries].sort(),
    healthy: repairAlgoOrders.length === 0 && cancelAlgoOrders.length === 0 && actions.length === 0,
  };
}
