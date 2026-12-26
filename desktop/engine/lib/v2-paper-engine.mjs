/**
 * ArbDesk v2 Zero-API-Key Live Public-Feed Paper Engine (ESM, macOS + Windows + Linux).
 *
 * Connects ONLY to OKX public REST endpoints (no API keys, no signing, no real orders):
 * - GET /api/v5/public/instruments
 * - GET /api/v5/market/candles & /api/v5/market/history-candles
 * - GET /api/v5/market/tickers
 * - GET /api/v5/public/funding-rate-history
 *
 * Runs Sleeve C (4H 6-pair OLS Stat-Arb) + Sleeve B (Half-Risk 1D Vol-Targeted Trend)
 * in a 50/50 combined book, fills at live ask/bid + 0.05% taker fee, persists atomic state,
 * and exports a HUD-ready status payload with equityHistory & Lightweight Charts pnlCandles.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ProxyAgent } from "undici";
import {
  SYMBOLS,
  PAIRS,
  PAIR_SYMS,
  H4_MS,
  D1_MS,
  H8_MS,
  CAPITAL,
  C_CFG,
  B_CFG,
  pairKey,
  isoUtc,
  multOf,
  roundDec,
  resample1d,
  alignedPairHist,
  pairZ,
  trendSnapshot,
  newBook,
  createSleeveCState,
  createSleeveBState,
  bookEquity,
  bookUnreal,
  bookGross,
  markPrice,
  execute,
  sleeveCSlice,
  sleeveBSlice,
} from "./v2-strategies.mjs";
import { computeSleeveBStopPrice, computeSleeveCEmergencyStop } from "./v2-okx-protection.mjs";

const OKX_BASE = "https://www.okx.com";
const ALLOWED_PUBLIC_PREFIXES = ["/api/v5/public/", "/api/v5/market/"];
const DEFAULT_WARMUP_DAYS = 40;
const CANDLE_BUCKET_MS = 3600 * 1000; // 1H OHLC PnL candles for Lightweight Charts

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Resolve HTTP(S)_PROXY from ArbDesk desktop settings / process env. Empty when unset. */
export function okxProxyUrl() {
  const raw = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || "";
  return /^https?:\/\//i.test(String(raw).trim()) ? String(raw).trim() : "";
}

function proxyFetchOptions(client, base) {
  const proxy = okxProxyUrl();
  if (!proxy) {
    client._proxyUrl = "";
    client._proxyAgent = null;
    return base;
  }
  if (!client._proxyAgent || client._proxyUrl !== proxy) {
    client._proxyUrl = proxy;
    client._proxyAgent = new ProxyAgent(proxy);
  }
  return { ...base, dispatcher: client._proxyAgent };
}

export function atomicWriteJson(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  const fd = fs.openSync(tmpPath, "w");
  try {
    fs.writeFileSync(fd, payload, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (process.platform !== "win32") throw err;
    fs.rmSync(filePath, { force: true });
    fs.renameSync(tmpPath, filePath);
  }
}

/**
 * Strictly read-only OKX public REST client using Node built-in fetch.
 */
export class OkxPublicClient {
  constructor({ baseUrl = OKX_BASE, timeoutMs = 15000, maxRetries = 4 } = {}) {
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
    this.maxRetries = maxRetries;
    this.calls = 0;
    this.errors = 0;
    this._proxyUrl = "";
    this._proxyAgent = null;
  }

  async get(apiPath, params = {}) {
    if (!ALLOWED_PUBLIC_PREFIXES.some((p) => apiPath.startsWith(p))) {
      throw new Error(`Refusing non-public OKX endpoint: ${apiPath}`);
    }
    const url = new URL(apiPath, this.baseUrl);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }

    let lastErr = null;
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      try {
        this.calls += 1;
        const res = await fetch(url, proxyFetchOptions(this, {
          method: "GET",
          headers: { "User-Agent": "arbdesk-v2-paper-readonly/2.0" },
          signal: controller.signal,
        }));
        clearTimeout(timer);
        if (res.status === 429) {
          throw new Error("HTTP 429 rate limited");
        }
        if (!res.ok) {
          throw new Error(`HTTP ${res.status} ${res.statusText}`);
        }
        const json = await res.json();
        if (String(json.code) !== "0") {
          throw new Error(`OKX code ${json.code}: ${json.msg}`);
        }
        return json.data || [];
      } catch (err) {
        clearTimeout(timer);
        lastErr = err;
        this.errors += 1;
        if (attempt < this.maxRetries - 1) {
          await sleep(Math.min(6000, 800 * (attempt + 1)));
        }
      }
    }
    throw new Error(`OKX GET ${apiPath} failed after ${this.maxRetries} attempts: ${lastErr?.message}`);
  }

  async getInstruments(symbols = SYMBOLS) {
    const want = new Set(symbols);
    const data = await this.get("/api/v5/public/instruments", { instType: "SWAP" });
    const out = {};
    for (const x of data) {
      if (!want.has(x.instId)) continue;
      out[x.instId] = {
        instId: x.instId,
        ctVal: Number(x.ctVal),
        ctMult: Number(x.ctMult || 1),
        lotSz: Number(x.lotSz),
        minSz: Number(x.minSz),
        tickSz: Number(x.tickSz),
        ctValCcy: x.ctValCcy,
        state: x.state,
      };
    }
    const missing = symbols.filter((s) => !out[s]);
    if (missing.length > 0) {
      throw new Error(`Missing OKX instrument specs: ${missing.join(", ")}`);
    }
    return out;
  }

  async getTickers(symbols = SYMBOLS) {
    const want = new Set(symbols);
    const data = await this.get("/api/v5/market/tickers", { instType: "SWAP" });
    const out = {};
    for (const x of data) {
      if (!want.has(x.instId)) continue;
      const bid = Number(x.bidPx);
      const ask = Number(x.askPx);
      const last = Number(x.last);
      if (bid > 0 && ask > 0 && Number.isFinite(last)) {
        out[x.instId] = { bid, ask, last, ts: Number(x.ts || 0) };
      }
    }
    return out;
  }

  /**
   * Fetch confirmed (closed) 4H candles [openTsMs, o, h, l, c] ascending.
   */
  async getCandles4h(instId, days = DEFAULT_WARMUP_DAYS, nowMs = Date.now()) {
    const wantFrom = nowMs - days * D1_MS;
    const rows = new Map();
    let after = null;

    for (let page = 0; page < 8; page++) {
      const endpoint = page === 0 ? "/api/v5/market/candles" : "/api/v5/market/history-candles";
      const params = { instId, bar: "4H", limit: "100" };
      if (after !== null) params.after = String(after);
      const data = await this.get(endpoint, params);
      if (!data.length) break;

      let oldest = Infinity;
      for (const r of data) {
        const ts = Number(r[0]);
        if (ts < oldest) oldest = ts;
        if (String(r[8]) !== "1") continue; // skip unconfirmed/forming bar
        rows.set(ts, [ts, Number(r[1]), Number(r[2]), Number(r[3]), Number(r[4])]);
      }
      if (oldest <= wantFrom || data.length < 100) break;
      after = oldest;
      await sleep(80);
    }

    return [...rows.keys()]
      .sort((a, b) => a - b)
      .filter((ts) => ts >= wantFrom - D1_MS)
      .map((ts) => rows.get(ts));
  }

  async getFundingHistory(instId, limit = 20) {
    const data = await this.get("/api/v5/public/funding-rate-history", { instId, limit: String(limit) });
    const out = {};
    for (const x of data) {
      const rate = Number(x.realizedRate ?? x.fundingRate);
      if (Number.isFinite(rate)) {
        out[Number(x.fundingTime)] = rate;
      }
    }
    return out;
  }
}

/**
 * Aggregate timestamped equity points into OHLC PnL candles for TradingView Lightweight Charts.
 * Each candle has { time (unix seconds), open, high, low, close } representing cumulative PnL USD.
 */
export function buildPnlCandles(equityHistory, bucketMs = CANDLE_BUCKET_MS) {
  const buckets = new Map();
  for (const pt of equityHistory) {
    const bucketStartMs = Math.floor(pt.tsMs / bucketMs) * bucketMs;
    const pnl = roundDec(pt.pnlUsd, 4);
    let c = buckets.get(bucketStartMs);
    if (!c) {
      c = {
        time: Math.floor(bucketStartMs / 1000),
        open: pnl,
        high: pnl,
        low: pnl,
        close: pnl,
      };
      buckets.set(bucketStartMs, c);
    } else {
      if (pnl > c.high) c.high = pnl;
      if (pnl < c.low) c.low = pnl;
      c.close = pnl;
    }
  }
  return [...buckets.keys()]
    .sort((a, b) => a - b)
    .map((k) => buckets.get(k));
}

export class V2PaperEngine {
  constructor({
    stateDir,
    capital = CAPITAL,
    warmupDays = DEFAULT_WARMUP_DAYS,
    client = new OkxPublicClient(),
  } = {}) {
    if (!stateDir) throw new Error("stateDir is required");
    this.stateDir = stateDir;
    this.statePath = path.join(stateDir, "paper-state.json");
    this.statusPath = path.join(stateDir, "paper-status.json");
    this.capital = capital;
    this.warmupDays = warmupDays;
    this.client = client;

    this.specs = null;
    this.c4 = {};
    this.quotes = {};
    this.state = null;
    this.lastHudStatus = null;
    this.cCfg = { ...C_CFG };
    this.bCfg = { ...B_CFG };
  }

  applyStrategyParams({ cCfg = {}, bCfg = {} } = {}) {
    this.cCfg = { ...C_CFG, ...cCfg };
    this.bCfg = { ...B_CFG, ...bCfg };
  }

  loadState() {
    if (!fs.existsSync(this.statePath)) return null;
    return JSON.parse(fs.readFileSync(this.statePath, "utf8"));
  }

  saveState() {
    atomicWriteJson(this.statePath, this.state);
  }

  latestCommon4hClose() {
    const closes = SYMBOLS.map((s) => {
      const bars = this.c4[s];
      return bars && bars.length ? bars[bars.length - 1][0] + H4_MS : 0;
    });
    return Math.min(...closes);
  }

  latestCommon1dClose() {
    const closes = SYMBOLS.map((s) => {
      const d1 = resample1d(this.c4[s] || []);
      return d1.length ? d1[d1.length - 1][0] : 0;
    });
    return Math.min(...closes);
  }

  async warmup(nowMs = Date.now()) {
    fs.mkdirSync(this.stateDir, { recursive: true });
    this.specs = await this.client.getInstruments(SYMBOLS);

    // Fetch 4H candles with bounded concurrency (4 at a time)
    const queue = [...SYMBOLS];
    const workers = Array.from({ length: 4 }, async () => {
      while (queue.length > 0) {
        const sym = queue.shift();
        this.c4[sym] = await this.client.getCandles4h(sym, this.warmupDays, nowMs);
      }
    });
    await Promise.all(workers);

    const existing = this.loadState();
    const latest4 = this.latestCommon4hClose();
    const latest1 = this.latestCommon1dClose();

    if (existing) {
      this.state = existing;
    } else {
      this.state = {
        version: 2,
        created_ms: nowMs,
        capital: this.capital,
        books: {
          C: newBook(this.capital),
          B: newBook(this.capital),
        },
        c_state: createSleeveCState(),
        b_state: createSleeveBState(),
        last_c_close_ms: latest4,
        last_b_close_ms: latest1,
        last_funding_check_ms: Math.floor(nowMs / H8_MS) * H8_MS,
        trades: [],
        equity_history: [],
      };
      this.saveState();
    }
    return {
      instruments: Object.keys(this.specs).length,
      bars4hMin: Math.min(...SYMBOLS.map((s) => (this.c4[s] || []).length)),
      bars1dMin: Math.min(...SYMBOLS.map((s) => resample1d(this.c4[s] || []).length)),
      last4hCloseUtc: isoUtc(latest4),
      last1dCloseUtc: isoUtc(latest1),
    };
  }

  async refreshClosedBars(nowMs) {
    const end=Math.floor(nowMs/H4_MS)*H4_MS;
    if(this.latestCommon4hClose()===end&&SYMBOLS.every(s=>this.c4[s].every((r,i,a)=>!i||r[0]-a[i-1][0]===H4_MS)))return;
    const queue=SYMBOLS.filter(s=>this.c4[s]?.at(-1)?.[0]!==end-H4_MS||
      this.c4[s].some((r,i,a)=>i&&r[0]-a[i-1][0]!==H4_MS));
    const staged={};
    const work=async()=>{
      while(queue.length){
        const s=queue.shift(),old=this.c4[s]||[];
        const gap=Math.ceil((end-(old.at(-1)?.[0]??0))/D1_MS);
        const days=old.some((r,i,a)=>i&&r[0]-a[i-1][0]!==H4_MS)?this.warmupDays:Math.min(Math.max(2,gap+1),this.warmupDays);
        const rows=await this.client.getCandles4h(s,days,nowMs);
        const map=new Map();
        for(const r of [...old,...rows]){
          if(r[0]<end && r[0]>=end-this.warmupDays*D1_MS && r[0]%H4_MS===0 &&
             r[3]>0 && r[2]>=Math.max(r[1],r[4]) && r[3]<=Math.min(r[1],r[4]))map.set(r[0],r);
        }
        const joined=[...map.values()].sort((x,y)=>x[0]-y[0]);
        if(joined.at(-1)?.[0]!==end-H4_MS||joined.some((x,i)=>i&&x[0]-joined[i-1][0]!==H4_MS))
          throw Error('尚未取得完整 4H K 线 '+s);
        staged[s]=joined;
      }
    };
    const results=await Promise.allSettled(Array.from({length:4},work));
    const failed=results.find(r=>r.status==='rejected');if(failed)throw failed.reason;
    Object.assign(this.c4,staged);
  }

  async applyFundingIfNeeded(nowMs) {
    const curSlot = Math.floor(nowMs / 3600000) * 3600000;
    const previous=this.state.last_funding_check_ms||this.state.created_ms;
    if (curSlot <= (this.state.last_funding_check_ms || 0)) return;

    const openSyms = new Set();
    for (const k of ["C", "B"]) {
      for (const [s, p] of Object.entries(this.state.books[k].pos)) {
        if (p && p.qty !== 0) openSyms.add(s);
      }
    }
    for (const s of openSyms) {
      const hist = await this.client.getFundingHistory(s, 400);
      const q = this.quotes[s];
      if (!q) continue;
      const mid = (q.bid + q.ask) / 2;
      const m = multOf(this.specs[s]);
      for (const k of ["C", "B"]) {
        const bk = this.state.books[k];
        const qty = bk.pos[s]?.qty || 0;
        if (qty === 0) continue;
        for (const [ftStr, rate] of Object.entries(hist)) {
          const ft = Number(ftStr);
          if (ft <= Math.max(previous,this.state.created_ms) || ft > curSlot) continue;
          const doneKey = `${s}:${ft}`;
          if (bk.funding_done[doneKey]) continue;
          const payment = -qty * m * mid * rate;
          bk.cash += payment;
          bk.funding += payment;
          bk.funding_done[doneKey] = true;
        }
      }
    }
    this.state.last_funding_check_ms = curSlot;
  }

  computeLiveSpreadsBps() {
    const bySymbol = {};
    const vals = [];
    for (const s of SYMBOLS) {
      const q = this.quotes[s];
      if (!q || q.bid <= 0 || q.ask <= 0) continue;
      const mid = (q.bid + q.ask) / 2;
      const halfBps = roundDec(((q.ask - q.bid) / 2 / mid) * 1e4, 4);
      bySymbol[s] = halfBps;
      vals.push(halfBps);
    }
    vals.sort((a, b) => a - b);
    const median = vals.length
      ? vals.length % 2 === 1
        ? vals[(vals.length - 1) / 2]
        : roundDec((vals[vals.length / 2 - 1] + vals[vals.length / 2]) / 2, 4)
      : null;
    return {
      bySymbol,
      medianHalfSpreadBps: median,
      maxHalfSpreadBps: vals.length ? vals[vals.length - 1] : null,
    };
  }

  buildHudStatus(nowMs = Date.now()) {
    const c4Close = {};
    const d1 = {};
    for (const s of SYMBOLS) {
      c4Close[s] = (this.c4[s] || []).map((r) => [r[0] + H4_MS, r[1], r[2], r[3], r[4]]);
      d1[s] = resample1d(this.c4[s] || []);
    }

    const bkC = this.state.books.C;
    const bkB = this.state.books.B;
    const eqC = bookEquity(bkC, this.specs, this.quotes);
    const eqB = bookEquity(bkB, this.specs, this.quotes);
    bkC.peak_equity = Math.max(bkC.peak_equity || this.capital, eqC);
    bkB.peak_equity = Math.max(bkB.peak_equity || this.capital, eqB);

    const combinedEq = 0.5 * eqC + 0.5 * eqB;
    const combinedPnlUsd = combinedEq - this.capital;
    const combinedPnlPct = (combinedPnlUsd / this.capital) * 100;

    // Pair z-scores & state for Sleeve C
    const pairs = {};
    for (const [a, b] of PAIRS) {
      const key = pairKey(a, b);
      const { ha, hb } = alignedPairHist(c4Close, a, b);
      const { z, beta } = pairZ(ha, hb, this.cCfg.lookback_bars);
      const st = this.state.c_state[key];
      pairs[key] = {
        legA: a,
        legB: b,
        z: z === null ? null : roundDec(z, 4),
        beta: beta === null ? null : roundDec(beta, 4),
        bars: ha.length,
        dir: st.dir,
        cooldown: st.cooldown,
        qtyA: st.qty_a,
        qtyB: st.qty_b,
      };
    }

    // 1D breakout & trailing stop snapshots for Sleeve B
    const symbolsB = {};
    for (const s of SYMBOLS) {
      const snap = trendSnapshot(d1[s], this.bCfg);
      const dir = this.state.b_state.direction[s] || 0;
      const ext = this.state.b_state.extreme[s] ?? null;
      let stopTriggerPx = null;
      if (dir !== 0 && snap.ready) {
        stopTriggerPx = computeSleeveBStopPrice({
          dir,
          extremePx: ext ?? snap.close,
          atr14: snap.atr14,
          atrMult: this.bCfg.atr_mult,
          donchianExitPx: dir === 1 ? snap.exit10_low : snap.exit10_high,
          spec: this.specs[s],
        });
      }
      symbolsB[s] = { ...snap, dir, extremePx: ext, stopTriggerPx };
    }

    // Open positions across both sleeves
    const openPositions = [];
    for (const [sleeveName, bk] of [["C", bkC], ["B", bkB]]) {
      for (const [sym, p] of Object.entries(bk.pos)) {
        if (!p || p.qty === 0) continue;
        const q = this.quotes[sym];
        const mPx = q ? markPrice(q, p.qty) : p.avg;
        const unreal = p.qty * multOf(this.specs[sym]) * (mPx - p.avg);
        const stopTriggerPx = sleeveName === "B"
          ? symbolsB[sym]?.stopTriggerPx ?? null
          : computeSleeveCEmergencyStop({ dir: p.qty > 0 ? 1 : -1, entryPx: p.avg, spec: this.specs[sym] });
        openPositions.push({
          sleeve: sleeveName,
          symbol: sym,
          side: p.qty > 0 ? "long" : "short",
          qty: p.qty,
          avgPx: roundDec(p.avg, 8),
          markPx: roundDec(mPx, 8),
          unrealPnlUsd: roundDec(unreal, 4),
          stopTriggerPx,
        });
      }
    }

    // Peak drawdown on blended equity history
    let peak = this.capital;
    let maxDdPct = 0;
    for (const pt of this.state.equity_history) {
      if (pt.equity > peak) peak = pt.equity;
      const dd = ((pt.equity - peak) / peak) * 100;
      if (dd < maxDdPct) maxDdPct = dd;
    }

    return {
      mode: "PAPER_ZERO_KEY_PUBLIC_OKX",
      updatedUtc: isoUtc(nowMs),
      updatedMs: nowMs,
      currentBars:this.latestCommon4hClose()===Math.floor(nowMs/H4_MS)*H4_MS&&
        this.latestCommon1dClose()===Math.floor(nowMs/D1_MS)*D1_MS,
      capital: this.capital,
      blended: {
        equity: roundDec(combinedEq, 4),
        pnlUsd: roundDec(combinedPnlUsd, 4),
        pnlPct: roundDec(combinedPnlPct, 4),
        maxDrawdownPct: roundDec(maxDdPct, 4),
        grossUsd: roundDec(0.5 * bookGross(bkC, this.specs, this.quotes) + 0.5 * bookGross(bkB, this.specs, this.quotes), 2),
      },
      equityHistory: this.state.equity_history,
      pnlCandles: buildPnlCandles(this.state.equity_history),
      sleeves: {
        C: {
          cfg: this.cCfg,
          equity: roundDec(eqC, 4),
          unrealizedUsd: roundDec(bookUnreal(bkC, this.specs, this.quotes), 4),
          realizedUsd: roundDec(bkC.realized, 4),
          feesUsd: roundDec(bkC.fees, 4),
          fundingUsd: roundDec(bkC.funding, 4),
          nFills: bkC.n_fills,
          pairs,
        },
        B: {
          cfg: this.bCfg,
          equity: roundDec(eqB, 4),
          unrealizedUsd: roundDec(bookUnreal(bkB, this.specs, this.quotes), 4),
          realizedUsd: roundDec(bkB.realized, 4),
          feesUsd: roundDec(bkB.fees, 4),
          fundingUsd: roundDec(bkB.funding, 4),
          nFills: bkB.n_fills,
          symbols: symbolsB,
        },
        combined: {
          weights: { C: 0.5, B: 0.5 },
          equity: roundDec(combinedEq, 4),
          pnlUsd: roundDec(combinedPnlUsd, 4),
          pnlPct: roundDec(combinedPnlPct, 4),
        },
      },
      openPositions,
      trades: this.state.trades,
      liveSpreadsBps: this.computeLiveSpreadsBps(),
      clientStats: {
        calls: this.client.calls,
        errors: this.client.errors,
      },
    };
  }

  marketSnapshot() {
    const bars1d = {};
    for (const s of SYMBOLS) bars1d[s] = resample1d(this.c4[s] || []);
    return {
      quotes: this.quotes || {},
      bars4h: this.c4 || {},
      bars1d,
      specs: this.specs || {},
    };
  }

  async step({ nowMs = Date.now() } = {}) {
    if (!this.specs || !this.state) {
      await this.warmup(nowMs);
    }

    await this.refreshClosedBars(nowMs);
    this.quotes = await this.client.getTickers(SYMBOLS);
    if(SYMBOLS.some(s=>!(this.quotes[s]?.bid>0&&this.quotes[s]?.ask>=this.quotes[s]?.bid)))throw Error('不完整的公开盘口');
    await this.applyFundingIfNeeded(nowMs);

    const sink = (rec) => {
      this.state.trades.push(rec);
    };

    // Check if a new 4H bar has closed since last_c_close_ms
    const latest4 = this.latestCommon4hClose();
    if (latest4 > this.state.last_c_close_ms) {
      const c4Close = {};
      for (const s of PAIR_SYMS) {
        c4Close[s] = (this.c4[s] || []).map((r) => [r[0] + H4_MS, r[1], r[2], r[3], r[4]]);
      }
      const eqC = bookEquity(this.state.books.C, this.specs, this.quotes);
      const { targets } = sleeveCSlice(this.state.c_state, this.state.books.C, c4Close, this.specs, eqC, this.cCfg);
      if (targets) {
        for (const [sym, tg] of Object.entries(targets)) {
          execute(this.state.books.C, "C", sym, tg, this.specs, this.quotes, "sleeve_c_4h", nowMs, latest4, sink);
        }
      }
      this.state.last_c_close_ms = latest4;
    }

    // Check if a new 1D bar has closed since last_b_close_ms
    const latest1 = this.latestCommon1dClose();
    if (latest1 > this.state.last_b_close_ms) {
      const d1 = {};
      for (const s of SYMBOLS) d1[s] = resample1d(this.c4[s] || []);
      const eqB = bookEquity(this.state.books.B, this.specs, this.quotes);
      const { targets } = sleeveBSlice(this.state.b_state, this.state.books.B, d1, this.specs, eqB, this.bCfg);
      for (const [sym, tg] of Object.entries(targets)) {
        execute(this.state.books.B, "B", sym, tg, this.specs, this.quotes, "sleeve_b_1d", nowMs, latest1, sink);
      }
      this.state.last_b_close_ms = latest1;
    }

    // Record timestamped equity point
    const eqC = bookEquity(this.state.books.C, this.specs, this.quotes);
    const eqB = bookEquity(this.state.books.B, this.specs, this.quotes);
    const combinedEq = 0.5 * eqC + 0.5 * eqB;
    this.state.equity_history.push({
      time: Math.floor(nowMs / 1000),
      tsMs: nowMs,
      equity: roundDec(combinedEq, 4),
      pnlUsd: roundDec(combinedEq - this.capital, 4),
      sleeveCEquity: roundDec(eqC, 4),
      sleeveBEquity: roundDec(eqB, 4),
    });
    if (this.state.equity_history.length > 5000) {
      this.state.equity_history = this.state.equity_history.slice(-5000);
    }

    this.saveState();
    this.lastHudStatus = this.buildHudStatus(nowMs);
    atomicWriteJson(this.statusPath, this.lastHudStatus);
    return this.lastHudStatus;
  }
}

// CLI smoke runner: node lib/v2-paper-engine.mjs --once [stateDir]
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain && process.argv.includes("--once")) {
  const dirArg = process.argv.find((a) => !a.startsWith("-") && a !== process.argv[0] && a !== process.argv[1]);
  const stateDir = dirArg || path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".paper-smoke");
  const engine = new V2PaperEngine({ stateDir });
  const warm = await engine.warmup();
  const hud = await engine.step();
  console.log(JSON.stringify({
    warmup: warm,
    mode: hud.mode,
    updatedUtc: hud.updatedUtc,
    blended: hud.blended,
    medianHalfSpreadBps: hud.liveSpreadsBps.medianHalfSpreadBps,
    pairs: Object.fromEntries(Object.entries(hud.sleeves.C.pairs).map(([k, v]) => [k, { z: v.z, beta: v.beta, dir: v.dir }])),
    bBreakouts: Object.entries(hud.sleeves.B.symbols).filter(([, v]) => v.breakout !== "inside").map(([s, v]) => ({ s, breakout: v.breakout })),
    equityHistoryLen: hud.equityHistory.length,
    pnlCandlesLen: hud.pnlCandles.length,
    clientStats: hud.clientStats,
  }, null, 2));
}
