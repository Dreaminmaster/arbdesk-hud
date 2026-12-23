/**
 * Per-cartridge evaluation, isolated accounting, risk caps, and live execution.
 */

import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {atomicWriteJson} from './cartridges.mjs';
import {LiveProtectionSession, stopPriceFromPct} from './live-protection.mjs';
import {OkxLiveClient, symbolToInstId} from './okx-live-client.mjs';
import {PAIRS, SYMBOLS, pairKey} from './v2-strategies.mjs';

function nowMs() {
  return Date.now();
}

function emptyBook(allocationUsd) {
  return {
    cash: Number(allocationUsd) || 0,
    startEquity: Number(allocationUsd) || 0,
    peakEquity: Number(allocationUsd) || 0,
    equityUsd: Number(allocationUsd) || 0,
    netPnlUsd: 0,
    positions: {},
    fills: [],
  };
}

function markPrice(quote, dir) {
  if (!quote) return null;
  if (dir >= 0) return Number(quote.bid ?? quote.last ?? quote.ask);
  return Number(quote.ask ?? quote.last ?? quote.bid);
}

function positionNotional(pos, quote, spec) {
  const px = Number(quote?.last ?? quote?.bid ?? pos.avg ?? 0);
  const mult = Number(spec?.ctVal ?? 1) * Number(spec?.ctMult ?? 1);
  return Math.abs(Number(pos.qty || 0)) * mult * px;
}

export function applyRiskCaps({cartridge, targets, book, quotes = {}, specs = {}}) {
  const allocation = Number(cartridge.allocationUsd) || 0;
  const maxLev = Number(cartridge.risk?.maxLeverage ?? 1);
  const maxDd = Number(cartridge.risk?.maxDrawdownPct ?? 100);
  const equity = Number(book?.equityUsd ?? allocation);
  const peak = Math.max(Number(book?.peakEquity ?? allocation), equity, allocation);
  const drawdownPct = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
  const flatten = drawdownPct + 1e-12 >= maxDd;
  const budget = allocation * maxLev;
  const cleaned = [];
  let gross = 0;
  for (const row of targets || []) {
    if (!row || !row.symbol) continue;
    const symbol = symbolToInstId(row.symbol);
    let qty = Number(row.targetContracts || 0);
    if (!Number.isFinite(qty)) qty = 0;
    if (flatten) qty = 0;
    const spec = specs[symbol] || {ctVal: 1, ctMult: 1};
    const quote = quotes[symbol] || quotes[row.symbol];
    const px = Math.max(
      Number(quote?.ask || 0),
      Number(quote?.bid || 0),
      Number(quote?.last || 0),
      1e-12,
    ) || 1;
    const notional = Math.abs(qty) * Number(spec.ctVal ?? 1) * Number(spec.ctMult ?? 1) * px;
    cleaned.push({
      symbol,
      targetContracts: qty,
      stopLossPx: row.stopLossPx ?? null,
      reason: flatten ? `maxDrawdownPct ${maxDd} breached` : (row.reason || ''),
      notional,
    });
    gross += notional;
  }
  if (!flatten && budget > 0 && gross > budget + 1e-9) {
    const scale = budget / gross;
    for (const row of cleaned) {
      row.targetContracts *= scale;
      row.notional *= scale;
      row.reason = (row.reason ? row.reason + ' · ' : '') + 'allocation/leverage cap';
    }
    gross = budget;
  }
  return {targets: cleaned, flatten, drawdownPct, grossUsd: gross, budgetUsd: budget};
}

function builtinSignals(cartridge, ctx) {
  const hud = ctx.v2 || {};
  if (cartridge.kind === 'stat-arb') {
    const pairs = hud.pairs || hud.sleeves?.C?.pairs || {};
    const zEntry = Number(cartridge.params?.zEntry ?? 2);
    const signals = [];
    const targets = [];
    for (const [a, b] of PAIRS) {
      const key = pairKey(a, b);
      const row = pairs[key] || {};
      const z = row.z;
      signals.push({pair: key, z, dir: row.dir || 0, beta: row.beta ?? null});
      if (z != null && Math.abs(z) >= zEntry) {
        const dir = z > 0 ? -1 : 1;
        targets.push({symbol: a, targetContracts: dir, reason: `${key} z=${z}`});
        targets.push({symbol: b, targetContracts: -dir, reason: `${key} z=${z}`});
      }
    }
    return {signals, targets};
  }
  if (cartridge.kind === 'trend-1d') {
    const symbols = hud.sleeves?.B?.symbols || {};
    const signals = [];
    const targets = [];
    for (const symbol of SYMBOLS) {
      const row = symbols[symbol] || {};
      signals.push({
        symbol,
        breakout: row.breakout || 'inside',
        dir: row.dir || 0,
        close: row.close ?? null,
        stopTriggerPx: row.stopTriggerPx ?? null,
      });
      if (row.dir) {
        targets.push({
          symbol,
          targetContracts: row.dir,
          stopLossPx: row.stopTriggerPx ?? null,
          reason: `1d ${row.breakout || 'trend'}`,
        });
      }
    }
    return {signals, targets};
  }
  if (cartridge.kind === 'funding-arb') {
    const positions = ctx.v1Positions || [];
    return {
      signals: positions.map((p) => ({id: p.id, route: p.route, qty: p.qty, type: p.type})),
      targets: [],
    };
  }
  return {signals: [], targets: []};
}

export class CartridgeRuntime {
  constructor({
    dataDir,
    manager,
    intervalMs = 5000,
    getMarket = () => ({}),
    getV2 = () => null,
    getV1Positions = () => [],
    getEngineMode = () => 'paper',
    getLiveClient = () => null,
    protection = null,
  } = {}) {
    if (!dataDir) throw new Error('dataDir is required');
    if (!manager) throw new Error('manager is required');
    this.dataDir = dataDir;
    this.manager = manager;
    this.intervalMs = intervalMs;
    this.getMarket = getMarket;
    this.getV2 = getV2;
    this.getV1Positions = getV1Positions;
    this.getEngineMode = getEngineMode;
    this.getLiveClient = getLiveClient;
    this.stateDir = join(dataDir, 'strategies', '.runtime');
    mkdirSync(this.stateDir, {recursive: true});
    this.books = new Map();
    this.runtime = new Map();
    this.protection = protection || new LiveProtectionSession();
    this.looping = false;
    this.stopped = true;
    this.evaluating = false;
    this.lastError = null;
    this.loadBooks();
  }

  bookPath(id) {
    return join(this.stateDir, `${id}.json`);
  }

  loadBooks() {
    for (const cart of this.manager.list()) {
      const path = this.bookPath(cart.id);
      if (existsSync(path)) {
        try {
          this.books.set(cart.id, JSON.parse(readFileSync(path, 'utf8')));
          continue;
        } catch {
          // Fall through to a fresh isolated book.
        }
      }
      this.books.set(cart.id, emptyBook(cart.allocationUsd));
    }
  }

  ensureBook(cart) {
    if (!this.books.has(cart.id)) this.books.set(cart.id, emptyBook(cart.allocationUsd));
    const book = this.books.get(cart.id);
    if (!book.startEquity) book.startEquity = Number(cart.allocationUsd) || 0;
    return book;
  }

  persistBook(id) {
    const book = this.books.get(id);
    if (book) atomicWriteJson(this.bookPath(id), book);
  }

  markBook(cart, quotes, specs) {
    const book = this.ensureBook(cart);
    let unreal = 0;
    let gross = 0;
    for (const [symbol, pos] of Object.entries(book.positions || {})) {
      if (!pos?.qty) continue;
      const px = markPrice(quotes[symbol], pos.qty > 0 ? 1 : -1) ?? pos.avg;
      const spec = specs[symbol] || {ctVal: 1, ctMult: 1};
      const mult = Number(spec.ctVal ?? 1) * Number(spec.ctMult ?? 1);
      pos.markPx = px;
      pos.unrealUsd = pos.qty * mult * (px - pos.avg);
      unreal += pos.unrealUsd;
      gross += positionNotional(pos, quotes[symbol], spec);
    }
    book.equityUsd = (Number(book.cash) || 0) + unreal;
    book.netPnlUsd = book.equityUsd - (Number(book.startEquity) || Number(cart.allocationUsd) || 0);
    book.peakEquity = Math.max(Number(book.peakEquity) || book.equityUsd, book.equityUsd);
    book.grossUsd = gross;
    book.drawdownPct = book.peakEquity > 0 ? ((book.peakEquity - book.equityUsd) / book.peakEquity) * 100 : 0;
    return book;
  }

  paperFill(cart, target, quotes, specs) {
    const book = this.ensureBook(cart);
    const symbol = target.symbol;
    const want = Number(target.targetContracts) || 0;
    const prev = book.positions[symbol] || {qty: 0, avg: 0};
    const delta = want - Number(prev.qty || 0);
    if (Math.abs(delta) < 1e-12) return null;
    const quote = quotes[symbol];
    const px = delta > 0
      ? Number(quote?.ask ?? quote?.last ?? prev.avg ?? 1)
      : Number(quote?.bid ?? quote?.last ?? prev.avg ?? 1);
    const spec = specs[symbol] || {ctVal: 1, ctMult: 1};
    const mult = Number(spec.ctVal ?? 1) * Number(spec.ctMult ?? 1);
    const nextQty = want;
    let avg = prev.avg || px;
    if (prev.qty === 0 || Math.sign(prev.qty) === Math.sign(nextQty) && Math.abs(nextQty) > Math.abs(prev.qty)) {
      const added = Math.abs(delta);
      avg = ((Math.abs(prev.qty) * (prev.avg || px)) + added * px) / Math.max(1e-12, Math.abs(nextQty) || added);
    }
    if (Math.abs(nextQty) < 1e-12) delete book.positions[symbol];
    else book.positions[symbol] = {qty: nextQty, avg, dir: nextQty > 0 ? 1 : -1};
    const fill = {
      ts: nowMs(),
      strategyId: cart.id,
      symbol,
      qty: delta,
      px,
      notional: Math.abs(delta) * mult * px,
      reason: target.reason || '',
      mode: 'paper',
    };
    book.fills.push(fill);
    if (book.fills.length > 500) book.fills = book.fills.slice(-500);
    this.persistBook(cart.id);
    return fill;
  }

  async liveFill(cart, target, quotes, specs) {
    const client = this.liveClient();
    if (!client?.ready()) return null;
    const symbol = target.symbol;
    if (this.protection.blocked(symbol) && Math.abs(Number(target.targetContracts) || 0) > 0) {
      const book = this.ensureBook(cart);
      const current = Number(book.positions[symbol]?.qty || 0);
      if (Math.abs(current) < 1e-12) {
        return {blocked: true, symbol, strategyId: cart.id};
      }
    }
    const book = this.ensureBook(cart);
    const want = Number(target.targetContracts) || 0;
    const prev = Number(book.positions[symbol]?.qty || 0);
    const delta = want - prev;
    if (Math.abs(delta) < 1e-12) return null;
    const spec = specs[symbol] || client.specFor(symbol);
    const dir = delta > 0 ? 1 : -1;
    const quote = quotes[symbol];
    const px = dir === 1 ? Number(quote?.ask ?? quote?.last ?? 1) : Number(quote?.bid ?? quote?.last ?? 1);
    const stopLossPx = target.stopLossPx ?? stopPriceFromPct({
      dir: want === 0 ? (prev > 0 ? 1 : -1) : (want > 0 ? 1 : -1),
      entryPx: px,
      stopLossPct: cart.risk?.stopLossPct ?? 2,
      spec,
    });
    const body = {
      instId: symbol,
      tdMode: 'cross',
      side: delta > 0 ? 'buy' : 'sell',
      ordType: 'market',
      sz: String(Math.abs(delta)),
      reduceOnly: want === 0 || Math.abs(want) < Math.abs(prev),
    };
    if (cart.risk?.nativeStopLoss !== false && want !== 0) {
      body.attachAlgoOrds = this.protection.attachAlgoOrdsForEntry({
        dir: want > 0 ? 1 : -1,
        stopLossPx,
        spec,
      });
    }
    const submitted = await client.submitOrder(body);
    if (cart.risk?.nativeStopLoss !== false && want !== 0 && !submitted.algoId) {
      const attached = await this.protection.attachStopLoss({
        instId: symbol,
        dir: want > 0 ? 1 : -1,
        sz: Math.abs(want),
        entryPx: px,
        stopLossPx,
        spec,
        stopLossPct: cart.risk?.stopLossPct ?? 2,
      });
      submitted.algoId = attached.algoId;
    }
    if (Math.abs(want) < 1e-12) delete book.positions[symbol];
    else book.positions[symbol] = {qty: want, avg: px, dir: want > 0 ? 1 : -1, algoId: submitted.algoId || null};
    const fill = {
      ts: nowMs(),
      strategyId: cart.id,
      symbol,
      qty: delta,
      px,
      reason: target.reason || '',
      mode: 'live',
      ordId: submitted.ordId || null,
      algoId: submitted.algoId || null,
    };
    book.fills.push(fill);
    this.persistBook(cart.id);
    if (submitted.algoId) {
      this.protection.status.algoIds[symbol] = submitted.algoId;
      this.protection.status.nativeSlActive = true;
    }
    return fill;
  }

  liveClient() {
    const raw = this.getLiveClient?.();
    if (!raw) return this.protection.client?.ready() ? this.protection.client : null;
    if (raw instanceof OkxLiveClient) return raw;
    if (raw.fetchSwapPositions) return new OkxLiveClient({transport: raw});
    return new OkxLiveClient({exchange: raw});
  }

  async evaluateCartridge(cart, ctx) {
    const book = this.markBook(cart, ctx.quotes || {}, ctx.specs || {});
    let signals = [];
    let targets = [];
    if (!cart.enabled) {
      this.runtime.set(cart.id, this.runtimeView(cart, book, {status: 'disabled', signals: []}));
      return this.runtime.get(cart.id);
    }
    try {
      if (cart.entry) {
        const evaluate = await this.manager.loadEvaluate(cart);
        const result = await evaluate({
          cartridge: cart,
          nowMs: ctx.nowMs,
          quotes: ctx.quotes || {},
          bars4h: ctx.bars4h || {},
          bars1d: ctx.bars1d || {},
          positions: Object.entries(book.positions).map(([symbol, pos]) => ({symbol, ...pos, strategyId: cart.id})),
          equityUsd: book.equityUsd,
        });
        targets = Array.isArray(result) ? result : [];
        signals = targets.map((row) => ({symbol: row.symbol, targetContracts: row.targetContracts, reason: row.reason || ''}));
      } else {
        const built = builtinSignals(cart, ctx);
        signals = built.signals;
        targets = built.targets;
      }
    } catch (e) {
      this.runtime.set(cart.id, this.runtimeView(cart, book, {
        status: 'error',
        lastError: e?.message || String(e),
        signals: [],
      }));
      return this.runtime.get(cart.id);
    }

    const capped = applyRiskCaps({
      cartridge: cart,
      targets,
      book,
      quotes: ctx.quotes || {},
      specs: ctx.specs || {},
    });

    const live = cart.mode === 'live' && this.getEngineMode() === 'live';
    const fills = [];
    // Built-in funding-arb live execution stays on the v1 engine to preserve existing positions.
    const skipBuiltinLive = cart.kind === 'funding-arb' && !cart.entry;
    if (cart.entry || cart.kind === 'custom') {
      for (const target of capped.targets) {
        const fill = live && !skipBuiltinLive
          ? await this.liveFill(cart, target, ctx.quotes || {}, ctx.specs || {})
          : this.paperFill(cart, target, ctx.quotes || {}, ctx.specs || {});
        if (fill) fills.push(fill);
      }
    } else if (live && cart.kind !== 'funding-arb') {
      for (const target of capped.targets) {
        const fill = await this.liveFill(cart, target, ctx.quotes || {}, ctx.specs || {});
        if (fill) fills.push(fill);
      }
    }

    const marked = this.markBook(cart, ctx.quotes || {}, ctx.specs || {});
    this.runtime.set(cart.id, this.runtimeView(cart, marked, {
      status: capped.flatten ? 'halted' : (live ? 'live' : 'paper'),
      signals,
      lastEvalAt: ctx.nowMs,
      lastFills: fills,
    }));
    return this.runtime.get(cart.id);
  }

  runtimeView(cart, book, extra = {}) {
    const start = Number(book.startEquity) || Number(cart.allocationUsd) || 0;
    const equity = Number(book.equityUsd) || start;
    const net = Number(book.netPnlUsd) || 0;
    const protection = this.protection.snapshot();
    return {
      status: extra.status || (cart.enabled ? cart.mode : 'disabled'),
      equityUsd: equity,
      netPnlUsd: net,
      returnPct: start ? (net / start) * 100 : 0,
      drawdownPct: Number(book.drawdownPct) || 0,
      openPositionsCount: Object.values(book.positions || {}).filter((p) => p && Math.abs(p.qty) > 0).length,
      fills: (book.fills || []).slice(-50),
      lastEvalAt: extra.lastEvalAt || null,
      lastError: extra.lastError || null,
      protection: {
        nativeSlActive: !!protection.nativeSlActive,
        lastReconcileAt: protection.lastReconcileAt,
        repairedCount: protection.repairedCount || 0,
        blockedDuplicateEntries: protection.blockedDuplicateEntries || [],
      },
      signals: extra.signals || [],
    };
  }

  decorate(cartridges = this.manager.list()) {
    return cartridges.map((cart) => {
      const book = this.ensureBook(cart);
      const runtime = this.runtime.get(cart.id) || this.runtimeView(cart, book, {
        status: cart.enabled ? 'idle' : 'disabled',
        signals: [],
      });
      return {...cart, runtime};
    });
  }

  listWithRuntime() {
    return this.decorate(this.manager.list());
  }

  hotApply(cartridge) {
    if (!cartridge) return;
    const book = this.ensureBook(cartridge);
    if (Number(cartridge.allocationUsd) !== Number(book.startEquity) && Object.keys(book.positions || {}).length === 0) {
      const next = emptyBook(cartridge.allocationUsd);
      next.fills = book.fills || [];
      this.books.set(cartridge.id, next);
      this.persistBook(cartridge.id);
    }
    const current = this.runtime.get(cartridge.id);
    if (current) {
      current.status = cartridge.enabled ? (current.status === 'disabled' ? cartridge.mode : current.status) : 'disabled';
    }
  }

  async evaluateAll(now = nowMs()) {
    const market = this.getMarket() || {};
    const ctx = {
      nowMs: now,
      quotes: market.quotes || {},
      bars4h: market.bars4h || {},
      bars1d: market.bars1d || {},
      specs: market.specs || {},
      v2: this.getV2(),
      v1Positions: this.getV1Positions() || [],
    };
    for (const cart of this.manager.list()) {
      this.ensureBook(cart);
      await this.evaluateCartridge(cart, ctx);
    }
    return this.listWithRuntime();
  }

  localLivePositions() {
    const out = {};
    for (const cart of this.manager.list()) {
      if (cart.mode !== 'live') continue;
      const book = this.books.get(cart.id);
      if (!book) continue;
      for (const [symbol, pos] of Object.entries(book.positions || {})) {
        if (!pos?.qty) continue;
        out[symbol] = {
          qty: pos.qty,
          avg: pos.avg,
          dir: pos.qty > 0 ? 1 : -1,
          sleeve: cart.id,
          strategyId: cart.id,
        };
      }
    }
    return out;
  }

  async reconcile(reason = 'manual') {
    const client = this.liveClient();
    if (client) this.protection.setClient(client);
    const liveNeeded = this.getEngineMode() === 'live' || this.manager.list().some((c) => c.mode === 'live' && c.risk?.nativeStopLoss !== false);
    if (!liveNeeded && !client?.ready()) {
      return {ok: true, skipped: true, reason};
    }
    const market = this.getMarket() || {};
    const local = {...this.localLivePositions()};
    const result = await this.protection.reconcile({
      localPositions: local,
      specs: market.specs || {},
      defaultEmergencyStopPct: 0.08,
    });
    // Adopt exchange truth into matching live cartridge books without opening duplicates.
    for (const [instId, adopted] of Object.entries(result.adoptedPositions || {})) {
      for (const cart of this.manager.list()) {
        if (cart.mode !== 'live') continue;
        const book = this.ensureBook(cart);
        if (book.positions[instId] || cart.kind !== 'funding-arb') {
          if (book.positions[instId] || Object.keys(book.positions).length === 0) {
            book.positions[instId] = {
              qty: adopted.qty,
              avg: adopted.avg,
              dir: adopted.dir,
              reconciledFromExchange: true,
            };
            this.persistBook(cart.id);
            break;
          }
        }
      }
    }
    for (const action of result.actions || []) {
      if (action.type === 'CLEAR_GHOST_LOCAL') {
        for (const book of this.books.values()) {
          if (book.positions?.[action.instId]) {
            delete book.positions[action.instId];
          }
        }
      }
    }
    this.lastReconcile = {reason, at: Date.now(), repairedCount: result.repairedCount || 0};
    return result;
  }

  async start() {
    if (!this.stopped && this.looping) return;
    this.stopped = false;
    this.loadBooks();
    try {
      await this.reconcile('boot');
    } catch (e) {
      this.lastError = e?.message || String(e);
    }
    if (!this.looping) void this.loop();
  }

  async loop() {
    this.looping = true;
    while (!this.stopped) {
      if (!this.evaluating) {
        this.evaluating = true;
        try {
          await this.evaluateAll();
          this.lastError = null;
        } catch (e) {
          this.lastError = e?.message || String(e);
        } finally {
          this.evaluating = false;
        }
      }
      const until = Date.now() + this.intervalMs;
      while (!this.stopped && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    this.looping = false;
  }

  async stop() {
    this.stopped = true;
    const until = Date.now() + 5000;
    while ((this.looping || this.evaluating) && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
}

export function v2ParamsFromCartridges(cartridges = []) {
  const stat = cartridges.find((c) => c.id === 'v2-stat-arb-6pair' || c.kind === 'stat-arb');
  const trend = cartridges.find((c) => c.id === 'v2-trend-1d' || c.kind === 'trend-1d');
  const cCfg = {};
  const bCfg = {};
  if (stat?.params) {
    if (stat.params.lookbackBars != null) cCfg.lookback_bars = Number(stat.params.lookbackBars);
    if (stat.params.zEntry != null) cCfg.z_entry = Number(stat.params.zEntry);
    if (stat.params.zExit != null) cCfg.z_exit = Number(stat.params.zExit);
    if (stat.params.zStop != null) cCfg.z_stop = Number(stat.params.zStop);
    if (stat.params.cooldownBars != null) cCfg.cooldown_bars = Number(stat.params.cooldownBars);
    if (stat.params.pairBudgetFrac != null) cCfg.pair_budget_frac = Number(stat.params.pairBudgetFrac);
  }
  if (trend?.params) {
    if (trend.params.breakoutDays != null) bCfg.entry_n = Number(trend.params.breakoutDays);
    if (trend.params.atrPeriod != null) bCfg.atr_n = Number(trend.params.atrPeriod);
    if (trend.params.atrStopMult != null) bCfg.atr_mult = Number(trend.params.atrStopMult);
    if (trend.params.targetVolPct != null) bCfg.target_port_vol = Number(trend.params.targetVolPct) / 100;
    if (trend.params.maxGrossLeverage != null) bCfg.max_gross_lev = Number(trend.params.maxGrossLeverage);
  }
  return {cCfg, bCfg, statEnabled: stat ? stat.enabled !== false : true, trendEnabled: trend ? trend.enabled !== false : true};
}
