/**
 * ArbDesk v2 Pure-JS Strategy Engine (ESM, zero external dependencies).
 *
 * Exact mathematical parity with /workspace/nautilus-research/paper/run_paper.py:
 * - Sleeve C: 4H 6-pair OLS Stat-Arb (ETH/BTC, SOL/ETH, ARB/OP, LTC/BCH, AAVE/UNI, AVAX/NEAR)
 * - Sleeve B: Half-Risk 1D Vol-Targeted Trend (17 OKX USDT-SWAP symbols, 20d Donchian + 3.0x ATR(14) trailing stop)
 */

export const BASE_ASSETS = [
  "BTC", "ETH", "SOL", "XRP", "DOGE", "SUI", "AVAX", "LINK", "AAVE", "UNI",
  "LTC", "BCH", "NEAR", "ARB", "OP", "TAO", "HYPE",
];

export const SYMBOLS = BASE_ASSETS.map((s) => `${s}-USDT-SWAP`);

export const PAIRS = [
  ["ETH-USDT-SWAP", "BTC-USDT-SWAP"],
  ["SOL-USDT-SWAP", "ETH-USDT-SWAP"],
  ["ARB-USDT-SWAP", "OP-USDT-SWAP"],
  ["LTC-USDT-SWAP", "BCH-USDT-SWAP"],
  ["AAVE-USDT-SWAP", "UNI-USDT-SWAP"],
  ["AVAX-USDT-SWAP", "NEAR-USDT-SWAP"],
];

export const PAIR_SYMS = [...new Set(PAIRS.flat())].sort();

export const H4_MS = 4 * 3600 * 1000;
export const D1_MS = 24 * 3600 * 1000;
export const H8_MS = 8 * 3600 * 1000;
export const CAPITAL = 1000.0;
export const TAKER_FEE = 0.0005;

export const C_CFG = Object.freeze({
  lookback_bars: 180,
  z_entry: 2.0,
  z_exit: 0.3,
  z_stop: 3.8,
  cooldown_bars: 6,
  pair_budget_frac: 0.25,
});

export const B_CFG = Object.freeze({
  entry_n: 20,
  exit_n: 10,
  atr_n: 14,
  atr_mult: 3.0,
  vol_n: 20,
  target_port_vol: 0.125,
  n_eff: 6.0,
  max_sym_weight: 0.35,
  max_gross_lev: 1.0,
});

export function pairKey(a, b) {
  return `${a.split("-")[0]}/${b.split("-")[0]}`;
}

export function isoUtc(ms) {
  if (ms == null) return null;
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
}

export function multOf(spec) {
  return Number(spec.ctVal) * Number(spec.ctMult ?? 1);
}

export function decimalsOf(x) {
  const num = Number(x);
  if (!Number.isFinite(num)) return 0;
  let s = String(num);
  if (s.includes("e") || s.includes("E")) {
    s = num.toFixed(12).replace(/0+$/, "");
  }
  if (!s.includes(".")) return 0;
  const frac = s.split(".")[1].replace(/0+$/, "");
  return frac.length;
}

export function roundDec(val, dec) {
  if (!Number.isFinite(val)) return 0;
  const r = Number(val.toFixed(dec));
  return Object.is(r, -0) ? 0 : r;
}

/**
 * Exact mirror of run_paper.py::contracts_for_notional.
 */
export function contractsForNotional(spec, notionalUsd, price) {
  const ct = multOf(spec);
  const lot = Number(spec.lotSz);
  const minq = spec.minSz != null ? Number(spec.minSz) : lot;
  const raw = notionalUsd / (ct * price);
  const n = Math.floor(raw / lot + 1e-9) * lot;
  if (n < minq - 1e-12) return 0.0;
  return roundDec(n, decimalsOf(lot));
}

/**
 * Resample closed 4H candles [openTsMs, o, h, l, c] into complete UTC 1D bars
 * [closeTsMs, o, h, l, c]. Requires all 6 canonical 4H slots for each UTC day.
 */
export function resample1d(c4) {
  const days = new Map();
  for (const r of c4) {
    const d = r[0] - (r[0] % D1_MS);
    let arr = days.get(d);
    if (!arr) {
      arr = [];
      days.set(d, arr);
    }
    arr.push(r);
  }
  const sortedDays = [...days.keys()].sort((a, b) => a - b);
  const out = [];
  for (const d of sortedDays) {
    const bars = days.get(d).slice().sort((a, b) => a[0] - b[0]);
    if (bars.length !== 6) continue;
    let valid = true;
    for (let i = 0; i < 6; i++) {
      if (bars[i][0] !== d + i * H4_MS) {
        valid = false;
        break;
      }
    }
    if (!valid) continue;
    let hi = -Infinity;
    let lo = Infinity;
    for (const b of bars) {
      if (b[2] > hi) hi = b[2];
      if (b[3] < lo) lo = b[3];
    }
    out.push([d + D1_MS, bars[0][1], hi, lo, bars[5][4]]);
  }
  return out;
}

/**
 * Inner-join two bar series on timestamp (index 0).
 */
export function alignedPairHist(c4Close, a, b) {
  const listA = c4Close[a] || [];
  const listB = c4Close[b] || [];
  const mapB = new Map();
  for (const x of listB) mapB.set(x[0], x);
  const ha = [];
  const hb = [];
  for (const x of listA) {
    const match = mapB.get(x[0]);
    if (match) {
      ha.push(x);
      hb.push(match);
    }
  }
  return { ha, hb };
}

/**
 * Exact mirror of run_paper.py::pair_z (OLS on log closes, beta clamped [0.5, 2.0], ddof=1 std).
 */
export function pairZ(histA, histB, lb = 180) {
  if (histA.length < lb || histB.length < lb) {
    return { z: null, beta: null };
  }
  const sliceA = histA.slice(-lb);
  const sliceB = histB.slice(-lb);
  const ya = new Float64Array(lb);
  const xb = new Float64Array(lb);
  let sumY = 0;
  let sumX = 0;
  for (let i = 0; i < lb; i++) {
    const y = Math.log(sliceA[i][4]);
    const x = Math.log(sliceB[i][4]);
    ya[i] = y;
    xb[i] = x;
    sumY += y;
    sumX += x;
  }
  const ym = sumY / lb;
  const xm = sumX / lb;
  let varX = 0;
  let covXY = 0;
  for (let i = 0; i < lb; i++) {
    const dx = xb[i] - xm;
    const dy = ya[i] - ym;
    varX += dx * dx;
    covXY += dx * dy;
  }
  if (varX < 1e-12) {
    return { z: null, beta: null };
  }
  let beta = covXY / varX;
  beta = Math.max(0.5, Math.min(2.0, beta));
  const alpha = ym - beta * xm;

  const spread = new Float64Array(lb);
  let sumS = 0;
  for (let i = 0; i < lb; i++) {
    const s = ya[i] - (alpha + beta * xb[i]);
    spread[i] = s;
    sumS += s;
  }
  const meanS = sumS / lb;
  let sumSq = 0;
  for (let i = 0; i < lb; i++) {
    const ds = spread[i] - meanS;
    sumSq += ds * ds;
  }
  const sd = Math.sqrt(sumSq / (lb - 1));
  if (sd < 1e-8) {
    return { z: null, beta: null };
  }
  const z = (spread[lb - 1] - meanS) / sd;
  return { z, beta };
}

/**
 * Exact mirror of run_paper.py::atr (simple average of last n true ranges).
 */
export function atr(bars, n) {
  let sum = 0;
  const start = bars.length - n;
  for (let i = start; i < bars.length; i++) {
    const h = bars[i][2];
    const l = bars[i][3];
    const pc = bars[i - 1][4];
    sum += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
  }
  return sum / n;
}

/**
 * Exact mirror of run_paper.py::ann_vol (sample std ddof=1 of last n log returns * sqrt(365), floor 0.25).
 */
export function annVol(bars, n) {
  const start = bars.length - (n + 1);
  const rets = new Float64Array(n);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const r = Math.log(bars[start + i + 1][4] / bars[start + i][4]);
    rets[i] = r;
    sum += r;
  }
  const mean = sum / n;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const d = rets[i] - mean;
    sumSq += d * d;
  }
  const v = Math.sqrt(sumSq / (n - 1)) * Math.sqrt(365.0);
  return Math.max(v, 0.25);
}

export function trendSnapshot(bars, cfg = B_CFG) {
  const minBars = Math.max(cfg.entry_n, cfg.vol_n, cfg.atr_n) + 2;
  if (!bars || bars.length < minBars) {
    return { ready: false, bars: bars ? bars.length : 0 };
  }
  const c = bars[bars.length - 1][4];
  const enSlice = bars.slice(-(cfg.entry_n + 1), -1);
  const exSlice = bars.slice(-(cfg.exit_n + 1), -1);
  const hiEn = Math.max(...enSlice.map((b) => b[2]));
  const loEn = Math.min(...enSlice.map((b) => b[3]));
  const hiEx = Math.max(...exSlice.map((b) => b[2]));
  const loEx = Math.min(...exSlice.map((b) => b[3]));
  const sig = c > hiEn ? 1 : (c < loEn ? -1 : 0);
  const vol = annVol(bars, cfg.vol_n);
  const w = Math.min(cfg.max_sym_weight, (cfg.target_port_vol / Math.sqrt(cfg.n_eff)) / vol);
  return {
    ready: true,
    bars: bars.length,
    last_1d_close_utc: isoUtc(bars[bars.length - 1][0]),
    close: c,
    donchian20_high: hiEn,
    donchian20_low: loEn,
    exit10_high: hiEx,
    exit10_low: loEx,
    atr14: roundDec(atr(bars, cfg.atr_n), 8),
    ann_vol: roundDec(vol, 4),
    target_weight: roundDec(w, 4),
    breakout: sig === 1 ? "long_breakout" : (sig === -1 ? "short_breakout" : "inside"),
    dist_to_high_pct: roundDec(100 * (c / hiEn - 1), 3),
    dist_to_low_pct: roundDec(100 * (c / loEn - 1), 3),
  };
}

// =====================================================================
// Paper book accounting (exact mirror of run_paper.py)
// =====================================================================
export function newBook(capital = CAPITAL) {
  return {
    capital,
    cash: capital,
    pos: {},
    realized: 0.0,
    fees: 0.0,
    funding: 0.0,
    spread_cost: 0.0,
    n_fills: 0,
    funding_done: {},
    peak_equity: capital,
  };
}

export function createSleeveCState() {
  const st = {};
  for (const [a, b] of PAIRS) {
    st[pairKey(a, b)] = { dir: 0, qty_a: 0.0, qty_b: 0.0, cooldown: 0 };
  }
  return st;
}

export function createSleeveBState() {
  const direction = {};
  for (const s of SYMBOLS) direction[s] = 0;
  return { direction, extreme: {} };
}

export function posOf(book, sym) {
  return Number(book.pos[sym]?.qty ?? 0.0);
}

export function markPrice(q, qty) {
  return qty > 0 ? q.bid : q.ask;
}

export function bookUnreal(book, specs, quotes) {
  let u = 0.0;
  for (const [sym, p] of Object.entries(book.pos)) {
    if (!p || p.qty === 0 || !quotes[sym]) continue;
    u += p.qty * multOf(specs[sym]) * (markPrice(quotes[sym], p.qty) - p.avg);
  }
  return u;
}

export function bookEquity(book, specs, quotes) {
  return book.cash + bookUnreal(book, specs, quotes);
}

export function bookGross(book, specs, quotes) {
  let g = 0.0;
  for (const [sym, p] of Object.entries(book.pos)) {
    if (p && p.qty !== 0 && quotes[sym]) {
      const mid = (quotes[sym].bid + quotes[sym].ask) / 2;
      g += Math.abs(p.qty) * multOf(specs[sym]) * mid;
    }
  }
  return g;
}

export function execute(book, sleeve, sym, target, specs, quotes, reason, tsMs, barCloseMs, sink = null) {
  const cur = posOf(book, sym);
  const spec = specs[sym];
  const lot = Number(spec.lotSz);
  const prec = decimalsOf(lot);
  const diff = roundDec(target - cur, prec);
  if (Math.abs(diff) < lot / 2) return null;

  const q = quotes[sym];
  if (!q) return null;

  const side = diff > 0 ? "buy" : "sell";
  const px = diff > 0 ? q.ask : q.bid;
  const mid = (q.bid + q.ask) / 2;
  const m = multOf(spec);
  const qty = Math.abs(diff);
  const notional = qty * m * px;
  const fee = TAKER_FEE * notional;
  const halfSpreadBps = ((q.ask - q.bid) / 2 / mid) * 1e4;
  const spreadCost = qty * m * Math.abs(px - mid);

  const p = book.pos[sym] || { qty: 0.0, avg: 0.0 };
  const oldQty = p.qty;
  let avg = p.avg;
  let newQty = roundDec(oldQty + diff, prec);
  let realized = 0.0;

  if (oldQty === 0 || (oldQty > 0) === (diff > 0)) {
    avg = (Math.abs(oldQty) * avg + qty * px) / (Math.abs(oldQty) + qty);
  } else {
    const closed = Math.min(qty, Math.abs(oldQty));
    realized = closed * m * (px - avg) * (oldQty > 0 ? 1 : -1);
    if (qty > Math.abs(oldQty) + 1e-12) {
      avg = px;
    }
  }
  if (Math.abs(newQty) < lot / 2) {
    newQty = 0.0;
    avg = 0.0;
  }

  book.pos[sym] = { qty: newQty, avg };
  book.cash += realized - fee;
  book.realized += realized;
  book.fees += fee;
  book.spread_cost += spreadCost;
  book.n_fills += 1;

  const rec = {
    ts_ms: tsMs,
    ts_utc: isoUtc(tsMs),
    sleeve,
    symbol: sym,
    side,
    contracts: qty,
    contract_value: m,
    fill_price: px,
    mid_price: roundDec(mid, 10),
    bid: q.bid,
    ask: q.ask,
    half_spread_bps: roundDec(halfSpreadBps, 4),
    notional_usd: roundDec(notional, 6),
    fee_usd: roundDec(fee, 6),
    realized_pnl_usd: roundDec(realized, 6),
    pos_before: oldQty,
    pos_after: newQty,
    reason,
    signal_bar_close_utc: isoUtc(barCloseMs),
    quote_ts_utc: q.ts ? isoUtc(q.ts) : null,
  };
  if (typeof sink === "function") sink(rec);
  return rec;
}

// =====================================================================
// Sleeve C: 4H 6-pair OLS Stat-Arb (exact mirror of run_paper.py::sleeve_c_slice)
// =====================================================================
export function sleeveCSlice(cst, book, c4Close, specs, eqInput, cfg = C_CFG) {
  const eq = Math.max(eqInput, 100.0);
  let changed = false;
  const events = [];
  const info = {};

  for (const [a, b] of PAIRS) {
    const key = pairKey(a, b);
    const st = cst[key];
    if (st.cooldown > 0) {
      st.cooldown -= 1;
    }
    const { ha, hb } = alignedPairHist(c4Close, a, b);
    const { z, beta } = pairZ(ha, hb, cfg.lookback_bars);
    info[key] = {
      z: z === null ? null : roundDec(z, 4),
      beta: beta === null ? null : roundDec(beta, 4),
      bars: ha.length,
      dir: st.dir,
      cooldown: st.cooldown,
      qty_a: st.qty_a,
      qty_b: st.qty_b,
    };
    if (z === null) continue;

    if (st.dir !== 0) {
      let exitReason = null;
      if (Math.abs(z) <= cfg.z_exit) {
        exitReason = "mean_revert";
      } else if ((st.dir === 1 && z >= 0.0) || (st.dir === -1 && z <= 0.0)) {
        exitReason = "zero_cross";
      } else if ((st.dir === 1 && z <= -cfg.z_stop) || (st.dir === -1 && z >= cfg.z_stop)) {
        exitReason = "stop_loss";
      }
      if (exitReason) {
        events.push({ pair: key, action: "exit", reason: exitReason, z: roundDec(z, 3) });
        st.dir = 0;
        st.qty_a = 0.0;
        st.qty_b = 0.0;
        if (exitReason === "stop_loss") {
          st.cooldown = cfg.cooldown_bars;
        }
        changed = true;
      }
    }

    if (st.dir === 0 && st.cooldown === 0) {
      let sig = 0;
      if (z <= -cfg.z_entry) sig = 1;
      else if (z >= cfg.z_entry) sig = -1;

      if (sig !== 0) {
        const pa = ha[ha.length - 1][4];
        const pb = hb[hb.length - 1][4];
        const budget = cfg.pair_budget_frac * eq;
        const notA = budget / (1.0 + beta);
        const notB = (budget * beta) / (1.0 + beta);
        const qa = contractsForNotional(specs[a], notA, pa);
        const qb = contractsForNotional(specs[b], notB, pb);
        if (qa > 0 && qb > 0) {
          st.dir = sig;
          st.qty_a = sig * qa;
          st.qty_b = -sig * qb;
          st.entry_z = roundDec(z, 3);
          events.push({
            pair: key,
            action: "enter",
            dir: sig,
            z: roundDec(z, 3),
            beta: roundDec(beta, 4),
            qty_a: st.qty_a,
            qty_b: st.qty_b,
          });
          changed = true;
        }
      }
    }

    info[key].dir = st.dir;
    info[key].cooldown = st.cooldown;
    info[key].qty_a = st.qty_a;
    info[key].qty_b = st.qty_b;
  }

  let targets = null;
  if (changed) {
    const acc = {};
    for (const s of PAIR_SYMS) acc[s] = 0.0;
    for (const [a, b] of PAIRS) {
      const st = cst[pairKey(a, b)];
      acc[a] += st.qty_a;
      acc[b] += st.qty_b;
    }
    targets = acc;
  }
  return { targets, events, info };
}

// =====================================================================
// Sleeve B: Half-Risk 1D Vol-Targeted Trend (exact mirror of run_paper.py::sleeve_b_slice)
// =====================================================================
export function sleeveBSlice(bst, book, d1, specs, eqInput, cfg = B_CFG) {
  const eq = Math.max(eqInput, 100.0);
  const perSymVolBudget = cfg.target_port_vol / Math.sqrt(cfg.n_eff);
  const { direction, extreme } = bst;
  const events = [];
  const changed = new Set();
  const minBars = Math.max(cfg.entry_n, cfg.vol_n, cfg.atr_n) + 2;

  const gross = () => {
    let g = 0.0;
    for (const s of SYMBOLS) {
      const q = posOf(book, s);
      if (q !== 0 && d1[s] && d1[s].length > 0) {
        g += Math.abs(q * multOf(specs[s]) * d1[s][d1[s].length - 1][4]);
      }
    }
    return g;
  };

  // 1. Exits
  for (const s of SYMBOLS) {
    const bars = d1[s] || [];
    if (bars.length < minBars) continue;
    const c = bars[bars.length - 1][4];
    const curDir = direction[s] || 0;
    if (curDir === 0) continue;

    const a = atr(bars, cfg.atr_n);
    const exSlice = bars.slice(-(cfg.exit_n + 1), -1);
    const hiExit = Math.max(...exSlice.map((b) => b[2]));
    const loExit = Math.min(...exSlice.map((b) => b[3]));

    if (curDir === 1) {
      extreme[s] = Math.max(extreme[s] ?? c, c);
      if (c < extreme[s] - cfg.atr_mult * a || c < loExit) {
        const why = c < extreme[s] - cfg.atr_mult * a ? "atr_trail" : "donchian10_exit";
        direction[s] = 0;
        delete extreme[s];
        changed.add(s);
        events.push({ symbol: s, action: "exit_long", reason: why, close: c });
      }
    } else if (curDir === -1) {
      extreme[s] = Math.min(extreme[s] ?? c, c);
      if (c > extreme[s] + cfg.atr_mult * a || c > hiExit) {
        const why = c > extreme[s] + cfg.atr_mult * a ? "atr_trail" : "donchian10_exit";
        direction[s] = 0;
        delete extreme[s];
        changed.add(s);
        events.push({ symbol: s, action: "exit_short", reason: why, close: c });
      }
    }
  }

  // 2. Entries
  let curGross = gross();
  const maxGross = cfg.max_gross_lev * eq;
  const entries = [];

  for (const s of SYMBOLS) {
    if ((direction[s] || 0) !== 0) continue;
    const bars = d1[s] || [];
    if (bars.length < minBars) continue;
    const c = bars[bars.length - 1][4];
    const enSlice = bars.slice(-(cfg.entry_n + 1), -1);
    const hiEn = Math.max(...enSlice.map((b) => b[2]));
    const loEn = Math.min(...enSlice.map((b) => b[3]));
    const sig = c > hiEn ? 1 : (c < loEn ? -1 : 0);
    if (sig !== 0) {
      const vol = annVol(bars, cfg.vol_n);
      const w = Math.min(cfg.max_sym_weight, perSymVolBudget / vol);
      entries.push([s, sig, c, eq * w]);
    }
  }

  const targets = {};
  for (const [s, sig, c, rawNotional] of entries) {
    let notional = rawNotional;
    if (curGross + notional > maxGross) {
      const rem = maxGross - curGross;
      if (rem < 20.0) {
        events.push({ symbol: s, action: "skip_gross_cap", remaining_usd: roundDec(rem, 2) });
        continue;
      }
      notional = rem;
    }
    const qty = contractsForNotional(specs[s], notional, c);
    if (qty <= 0) {
      events.push({ symbol: s, action: "skip_below_min_size", notional: roundDec(notional, 2) });
      continue;
    }
    targets[s] = sig * qty;
    direction[s] = sig;
    extreme[s] = c;
    curGross += qty * multOf(specs[s]) * c;
    events.push({
      symbol: s,
      action: sig === 1 ? "enter_long" : "enter_short",
      close: c,
      notional_target: roundDec(notional, 2),
      contracts: qty,
    });
  }

  for (const s of changed) {
    if (!(s in targets)) {
      targets[s] = 0.0;
    }
  }

  return { targets, events };
}
