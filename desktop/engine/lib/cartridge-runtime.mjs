import {intent,pollOrder,fresh,validSize,roundDown} from './verified-orders.mjs';
import {sizeBuiltins} from './target-book.mjs';
/**
 * Per-cartridge evaluation, isolated accounting, risk caps, and live execution.
 */

import {existsSync, mkdirSync, readFileSync} from 'node:fs';
import {join} from 'node:path';
import {atomicWriteJson} from './cartridges.mjs';
import {
  allocatePortfolio,
  DEFAULT_ALLOCATOR_SETTINGS,
  minContractNotionalUsd,
  quotePrice,
} from './allocator.mjs';
import {LiveProtectionSession, stopPriceFromPct, localPositionsFromLedger} from './live-protection.mjs';
import {OkxLiveClient, symbolToInstId} from './okx-live-client.mjs';
import {PAIRS, SYMBOLS, pairKey} from './v2-strategies.mjs';

function nowMs() {
  return Date.now();
}

function emptyBook(allocationUsd) {
  const start = Number(allocationUsd) || 0;
  return {
    cash: start,
    startEquity: start,
    peakEquity: start,
    equityUsd: start,
    netPnlUsd: 0,
    realizedPnlUsd: 0,
    unrealUsd: 0,
    drawdownPct: 0,
    positions: {},
    fills: [],
  };
}

function applyRealizedPnl(book, prev, nextQty, px, mult) {
  const prevQty = Number(prev?.qty || 0);
  if (!prevQty) return;
  const flipped = nextQty !== 0 && Math.sign(prevQty) !== Math.sign(nextQty);
  const reduced = nextQty === 0 || flipped || Math.abs(nextQty) + 1e-12 < Math.abs(prevQty);
  if (!reduced) return;
  const closed = nextQty === 0 || flipped ? Math.abs(prevQty) : Math.abs(prevQty) - Math.abs(nextQty);
  const dir = prevQty > 0 ? 1 : -1;
  const pnl = closed * Number(mult || 1) * (Number(px) - Number(prev.avg || px)) * dir;
  book.realizedPnlUsd = (Number(book.realizedPnlUsd) || 0) + pnl;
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

export function applyRiskCaps({
  cartridge,
  targets,
  book,
  quotes = {},
  specs = {},
  allocationUsd = null,
  riskMultiplier = 1,
} = {}) {
  const allocation = Number(allocationUsd ?? cartridge.allocationUsd) || 0;
  const maxLev = Number(cartridge.risk?.maxLeverage ?? 1);
  const maxDd = Number(cartridge.risk?.maxDrawdownPct ?? 100);
  const equity = Number(book?.equityUsd ?? allocation);
  const peak = Math.max(Number(book?.peakEquity ?? equity), equity);
  const drawdownPct = Number.isFinite(Number(book?.drawdownPct))
    ? Math.max(0, Number(book.drawdownPct))
    : (peak > 0 ? ((peak - equity) / peak) * 100 : 0);
  const multiplier = Number.isFinite(Number(riskMultiplier)) ? Math.max(0, Number(riskMultiplier)) : 1;
  const flatten = drawdownPct + 1e-12 >= maxDd || multiplier <= 0;
  const budget = allocation * maxLev * (flatten ? 0 : multiplier);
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
  if (!flatten && budget <= 1e-12) {
    for (const row of cleaned) {
      row.targetContracts = 0;
      row.notional = 0;
      row.reason = (row.reason ? row.reason + ' · ' : '') + 'allocation/leverage cap';
    }
    gross = 0;
  } else if (!flatten && budget > 0 && gross > budget + 1e-9) {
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

export function applyMinNotionalGuard({
  targets = [],
  quotes = {},
  specs = {},
  riskCapUsd = 0,
} = {}) {
  const skippedMinNotional = [];
  const kept = [];
  const candidates = [];
  let gross = 0;
  for (const row of targets || []) {
    if (!row?.symbol) continue;
    const symbol = symbolToInstId(row.symbol);
    const spec = specs[symbol] || specs[row.symbol] || null;
    const quote = quotes[symbol] || quotes[row.symbol];
    const px = quotePrice(quote) || 1;
    const qty = Number(row.targetContracts) || 0;
    const mult = Number(spec?.ctVal ?? 1) * Number(spec?.ctMult ?? 1);
    const targetUsd = Math.abs(qty) * mult * px;
    const minNotionalUsd = spec ? minContractNotionalUsd(spec, px) : 0;
    const minSz = Number(spec?.minSz);
    if (Math.abs(qty) < 1e-12 || !spec || !Number.isFinite(minSz) || minSz <= 0 || minNotionalUsd <= 0) {
      kept.push({...row, symbol, targetContracts: qty, notional: targetUsd});
      gross += targetUsd;
      continue;
    }
    if (Math.abs(qty) + 1e-12 >= minSz && targetUsd + 1e-12 >= minNotionalUsd) {
      kept.push({...row, symbol, targetContracts: qty, notional: targetUsd});
      gross += targetUsd;
      continue;
    }
    candidates.push({row: {...row, symbol}, qty, targetUsd, minNotionalUsd, minSz, px, mult});
  }

  const cap = Math.max(0, Number(riskCapUsd) || 0);
  for (const item of candidates) {
    const ratio = item.minNotionalUsd > 0 ? item.targetUsd / item.minNotionalUsd : 0;
    const roundedUsd = item.minNotionalUsd;
    const canRound = ratio + 1e-12 >= 0.5 && ratio < 1 - 1e-12 && gross + roundedUsd <= cap + 1e-9;
    if (canRound) {
      const qty = Math.sign(item.qty || 1) * item.minSz;
      kept.push({
        ...item.row,
        targetContracts: qty,
        notional: roundedUsd,
        reason: (item.row.reason ? item.row.reason + ' · ' : '') + 'min-notional round-up',
      });
      gross += roundedUsd;
      continue;
    }
    skippedMinNotional.push({
      symbol: item.row.symbol,
      targetUsd: item.targetUsd,
      minNotionalUsd: item.minNotionalUsd,
    });
    kept.push({
      ...item.row,
      targetContracts: 0,
      notional: 0,
      reason: (item.row.reason ? item.row.reason + ' · ' : '') + 'skipped min notional',
    });
  }
  return {targets: kept, skippedMinNotional, grossUsd: gross};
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
      // Provisional targets indicate activity to the allocator. Execution uses the full V2 state.
      if(row.dir&&row.qtyA&&row.qtyB){
        targets.push({symbol:a,targetContracts:row.qtyA},{symbol:b,targetContracts:row.qtyB});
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
          targetContracts: hud.openPositions?.find(p=>p.symbol===symbol&&p.sleeve==='B')?.qty??0,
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
      signals: positions.map((p) => ({route: p.route, qty: p.qty, type: p.type})),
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
    preview=false,
    getV1Positions = () => [],
    fundingHistory = null,
    canExecute = () => true,
    onReview = () => {},
    getEngineMode = () => 'paper',
    getLiveClient = () => null,
    getAccountEquity = null,
    getAllocatorSettings = null,
    protection = null,
  } = {}) {
    if (!dataDir) throw new Error('dataDir is required');
    if (!manager) throw new Error('manager is required');
    this.dataDir = dataDir;
    this.manager = manager;
    this.intervalMs = intervalMs;
    this.getMarket = getMarket;
    this.getV2 = getV2;
    this.preview=preview;
    this.getV1Positions = getV1Positions;
    this.fundingHistory=fundingHistory;
    this.canExecute=()=>!this.reconciling&&canExecute();
    this.onReview=onReview;
    this.generation=0;
    this.getEngineMode = getEngineMode;
    this.getLiveClient = getLiveClient;
    this.getAccountEquity = getAccountEquity;
    this.getAllocatorSettings = getAllocatorSettings;
    this.stateDir = join(dataDir, 'strategies', '.runtime');
    mkdirSync(this.stateDir, {recursive: true});
    this.books = new Map();
    this.runtime = new Map();
    this.protection = protection || new LiveProtectionSession();
    this.looping = false;
    this.stopped = true;
    this.evaluating = false;
    this.lastError = null;
    this.lastAllocator = null;
    this.lastPrepared = new Map();
    this.allocating = false;
    this.loadBooks();
  }

  allocatorSettings() {
    if (typeof this.getAllocatorSettings === 'function') {
      return this.getAllocatorSettings() || this.manager.allocatorSettings?.() || {...DEFAULT_ALLOCATOR_SETTINGS};
    }
    return this.manager.allocatorSettings?.() || {...DEFAULT_ALLOCATOR_SETTINGS};
  }

  fallbackAccountEquity() {
    let sum = 0;
    for (const cart of this.manager.list()) {
      if (cart.enabled === false) continue;
      const book = this.books.get(cart.id);
      sum += Number(book?.equityUsd ?? cart.allocationUsd) || 0;
    }
    return sum;
  }

  accountEquityUsd() {
    if (typeof this.getAccountEquity === 'function') {
      const n = Number(this.getAccountEquity());
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return this.fallbackAccountEquity();
  }

  allocationFor(id) {
    return this.lastAllocator?.byId?.[id] || null;
  }

  allocatorSummary() {
    if (this.lastAllocator?.summary) return {...this.lastAllocator.summary};
    const computed = this.computeAllocator();
    return {...computed.summary};
  }

  computeAllocator(prepared = null) {
    const cartridges = this.manager.list();
    const books = {};
    const targetsById = {};
    const signalsById = {};
    const openPositionsById = {};
    for (const cart of cartridges) {
      const book = this.ensureBook(cart);
      books[cart.id] = book;
      const prep = prepared?.get(cart.id) || this.lastPrepared.get(cart.id) || {};
      const runtime = this.runtime.get(cart.id) || {};
      targetsById[cart.id] = prep.targets || [];
      signalsById[cart.id] = prep.signals || runtime.signals || [];
      openPositionsById[cart.id] = Object.values(book.positions || {}).filter((p) => p && Math.abs(Number(p.qty) || 0) > 0).length;
    }
    this.allocating = true;
    try {
      const result = allocatePortfolio({
        cartridges,
        books,
        targetsById,
        signalsById,
        openPositionsById,
        accountEquityUsd: this.accountEquityUsd(),
        settings: this.allocatorSettings(),
      });
      this.lastAllocator = result;
      return result;
    } finally {
      this.allocating = false;
    }
  }

  rebaseFlatBook(cart, allocationUsd) {
    const book = this.ensureBook(cart);
    // The lab measures one fixed starting balance. A risk haircut is not a withdrawal.
    if(cart.id==='v3-btc-eth'&&cart.mode==='paper')return book;
    if(this.preview&&book.fills.length)return book;
    const nextAlloc = Number(allocationUsd);
    if (!Number.isFinite(nextAlloc) || nextAlloc < 0) return book;
    if (Object.keys(book.positions || {}).length > 0) return book;
    const realized = Number(book.realizedPnlUsd) || 0;
    const nextCash = nextAlloc + realized;
    if (
      Math.abs(Number(book.startEquity) - nextAlloc) < 1e-9
      && Math.abs(Number(book.cash) - nextCash) < 1e-9
    ) return book;
    // Rebase capital only. Trade PnL stays on the book so sharing/resizing never
    // looks like a realized loss or a -100% return.
    book.startEquity = nextAlloc;
    book.cash = nextCash;
    book.equityUsd = nextCash;
    book.netPnlUsd = realized;
    book.unrealUsd = 0;
    book.peakEquity = Math.max(nextAlloc, nextCash);
    book.drawdownPct = book.peakEquity > 0 ? ((book.peakEquity - book.equityUsd) / book.peakEquity) * 100 : 0;
    if (Math.abs(realized) < 1e-12) {
      book.peakEquity = nextAlloc;
      book.drawdownPct = 0;
    }
    this.persistBook(cart.id);
    return book;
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
          throw Error('策略账本无法读取，不允许重建空仓 '+cart.id);
        }
      }
      this.books.set(cart.id, emptyBook(cart.allocationUsd));
    }
  }

  ensureBook(cart) {
    if (!this.books.has(cart.id)) this.books.set(cart.id, emptyBook(cart.allocationUsd));
    const book = this.books.get(cart.id);
    if (book.startEquity == null || !Number.isFinite(Number(book.startEquity))) {
      book.startEquity = Number(cart.allocationUsd) || 0;
    }
    if (book.realizedPnlUsd == null || !Number.isFinite(Number(book.realizedPnlUsd))) {
      book.realizedPnlUsd = 0;
    }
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
      const spec = specs[symbol] || {ctVal: pos.contractValue||1, ctMult: 1};
      const mult = Number(spec.ctVal ?? 1) * Number(spec.ctMult ?? 1);
      pos.markPx = px;
      pos.unrealUsd = pos.qty * mult * (px - pos.avg);
      unreal += pos.unrealUsd;
      gross += positionNotional(pos, quotes[symbol], spec);
    }
    const realized = Number(book.realizedPnlUsd) || 0;
    const start = Number(book.startEquity);
    const startEquity = Number.isFinite(start) ? start : (Number(cart.allocationUsd) || 0);
    book.unrealUsd = unreal;
    book.netPnlUsd = realized + unreal;
    book.equityUsd = startEquity + book.netPnlUsd;
    book.cash = startEquity + realized;
    const fills = book.fills || [];
    const flatIdle = fills.length === 0 && Object.keys(book.positions || {}).length === 0 && Math.abs(book.netPnlUsd) < 1e-12;
    if (flatIdle) {
      book.peakEquity = startEquity;
      book.drawdownPct = 0;
    } else {
      book.peakEquity = Math.max(Number(book.peakEquity) || book.equityUsd, book.equityUsd, startEquity);
      book.drawdownPct = book.peakEquity > 0 ? ((book.peakEquity - book.equityUsd) / book.peakEquity) * 100 : 0;
    }
    book.grossUsd = gross;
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
    if(prev.qty*nextQty<0)avg=px;
    applyRealizedPnl(book, prev, nextQty, px, mult);
    const feeUsd=Math.abs(delta)*mult*px*0.0007;
    book.costsIncluded=true;
    book.realizedPnlUsd-=feeUsd;
    book.feesUsd=(book.feesUsd||0)+feeUsd;
    if (Math.abs(nextQty) < 1e-12) delete book.positions[symbol];
    else book.positions[symbol] = {qty: nextQty, avg, contractValue:mult, dir: nextQty > 0 ? 1 : -1};
    const fill = {
      ts: nowMs(),
      strategyId: cart.id,
      symbol,
      qty: delta,
      px,
      notional: Math.abs(delta) * mult * px,
      reason: target.reason || '',
      feeUsd,mode: 'paper',
    };
    book.fills.push(fill);
    if (book.fills.length > 500) book.fills = book.fills.slice(-500);
    this.persistBook(cart.id);
    return fill;
  }

  async liveFill(cart, target, quotes, specs) {
    if(!this.canExecute()||cart.mode!=='live'||this.getEngineMode()!=='live')return null;
    const client = this.liveClient();
    if(!client?.ready())throw Error('未连接交易账户');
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
    if(book.pending||book.review)throw Error('有待核订单，禁止再次提交');
    const spec = specs[symbol] || client.specFor(symbol);
    if(!validSize(Math.abs(delta),spec))throw Error('合约步长或最小数量错误');
    if(prev*want<0)throw Error('请分开平仓和反向开仓');
    if(!fresh(quotes[symbol])&& !client.transport?.fixture)throw Error('无最新报价');
    if(Object.entries(this.localOwners()).some(([s,owners])=>s===symbol&&owners.some(i=>i!==cart.id)))throw Error('跨策略仓位冲突');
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
    if (cart.risk?.nativeStopLoss !== false && want !== 0 && !body.reduceOnly) {
      body.attachAlgoOrds = this.protection.attachAlgoOrdsForEntry({
        dir: want > 0 ? 1 : -1,
        stopLossPx,
        spec,
      });
    }
    if(!this.canExecute()||this.getEngineMode()!=='live')return null;
    if(this.submitting)throw Error('已有未完成的委托');
    book.pending=intent(body,book.positions[symbol],spec,target.reason);
    this.persistBook(cart.id);
    this.submitting=true;
    try{
      const accepted=await client.submitOrder(book.pending.body);
      if(accepted.ordId)book.pending.ordId=accepted.ordId;
      this.persistBook(cart.id);
      const row=await pollOrder(book,cart.id,client,()=>this.persistBook(cart.id));
      if(book.pending||book.review)throw Error('交易未全部完成 '+symbol);
      if(want!==0&&cart.risk?.nativeStopLoss!==false){
        const orders=await client.fetchPendingAlgoOrders();
        const sl=orders.find(x=>x.instId===symbol&&x.side===(want>0?'sell':'buy')&&
          ['true',true].includes(x.reduceOnly)&&x.state==='live'&&Number(x.slTriggerPx)>0&&Number(x.sz)>=Math.abs(want)-1e-9);
        if(!sl){book.review='成交后未核实保护单，请检查 '+symbol;this.persistBook(cart.id);throw Error(book.review)}
        this.protection.status.algoIds[symbol]=sl.algoId;
        this.protection.status.nativeSlActive=true;
      }
      return book.fills.find(x=>x.ordId===row.ordId);
    }catch(e){
      if(!book.pending&&!book.review)book.review='委托需人工核对 '+symbol;
      this.persistBook(cart.id);
      this.onReview(e.message);
      throw e;
    }finally{this.submitting=false}
  }

  localOwners(){
    const owners={};
    for(const c of this.manager.list()){
      if(c.mode!=='live')continue;
      for(const [s,pos] of Object.entries(this.books.get(c.id)?.positions||{}))
        if(pos.qty)(owners[s]??=[]).push(c.id);
    }
    return owners;
  }
  async checkPending(){
    for(const [id,book] of this.books){
      if(!book.pending)continue;
      const client=this.liveClient();
      if(!client?.ready())throw Error('存在未核实的订单');
      await pollOrder(book,id,client,()=>this.persistBook(id));
      if(book.pending)throw Error('订单仍在等待最终成交 '+id);
      // A recovered order must not cause an automatic second leg, re-entry or direction change.
      book.review=book.review||'重启后已更新成交，请核验仓位与保护单';
      this.persistBook(id);
    }
  }

  liveClient() {
    const raw = this.getLiveClient?.();
    if (!raw) return this.protection.client?.ready() ? this.protection.client : null;
    if (raw instanceof OkxLiveClient) return raw;
    if (raw.fetchSwapPositions) return new OkxLiveClient({transport: raw});
    return new OkxLiveClient({exchange: raw});
  }

  async prepareCartridge(cart, ctx) {
    const book = this.markBook(cart, ctx.quotes || {}, ctx.specs || {});
    if (!cart.enabled) {
      const prepared = {cart, book, signals: [], targets: [], error: null, disabled: true};
      this.lastPrepared.set(cart.id, prepared);
      return prepared;
    }
    try {
      let signals = [];
      let targets = [];
      if (cart.entry) {
        const evaluate = await this.manager.loadEvaluate(cart);
        const lastAlloc = this.runtime.get(cart.id)?.effectiveAllocationUsd;
        const sizingCart = {
          ...cart,
          allocationUsd: Number.isFinite(Number(lastAlloc)) ? Number(lastAlloc) : cart.allocationUsd,
          effectiveAllocationUsd: Number.isFinite(Number(lastAlloc)) ? Number(lastAlloc) : cart.allocationUsd,
        };
        const result = await evaluate({
          cartridge: sizingCart,
          nowMs: ctx.nowMs,
          quotes: ctx.quotes || {},
          bars4h: ctx.bars4h || {},
          bars1d: ctx.bars1d || {},
          positions: Object.entries(book.positions).map(([symbol, pos]) => ({symbol, ...pos, strategyId: cart.id})),
          equityUsd: book.equityUsd,
          costsIncluded:this.preview||!!book.costsIncluded,
          fills:structuredClone(book.fills),specs:ctx.specs,localRisk:ctx.localRisk,
        });
        targets = Array.isArray(result) ? result : [];
        signals = targets.map((row) => ({symbol: row.symbol, targetContracts: row.targetContracts, reason: row.reason || ''}));
      } else {
        const built = builtinSignals(cart, ctx);
        signals = built.signals;
        targets = built.targets;
      }
      const prepared = {cart, book, signals, targets, error: null, disabled: false};
      this.lastPrepared.set(cart.id, prepared);
      return prepared;
    } catch (e) {
      const prepared = {cart, book, signals: [], targets: [], error: e?.message || String(e), disabled: false};
      this.lastPrepared.set(cart.id, prepared);
      return prepared;
    }
  }

  async executeCartridge(prepared, allocation, ctx) {
    const cart = prepared.cart;
    const book = prepared.book;
    if (prepared.disabled) {
      this.runtime.set(cart.id, this.runtimeView(cart, book, {
        status: 'disabled',
        signals: [],
        allocation,
      }));
      return this.runtime.get(cart.id);
    }
    if (prepared.error) {
      this.runtime.set(cart.id, this.runtimeView(cart, book, {
        status: 'error',
        lastError: prepared.error,
        signals: [],
        allocation,
      }));
      return this.runtime.get(cart.id);
    }

    const own = Number(allocation?.ownAllocationUsd ?? allocation?.normalizedAllocationUsd ?? cart.allocationUsd);
    const effective = Number(allocation?.effectiveAllocationUsd ?? cart.allocationUsd) || 0;
    this.rebaseFlatBook(cart, Number.isFinite(own) ? own : effective);
    const liveBook = this.markBook(cart, ctx.quotes || {}, ctx.specs || {});
    if(cart.mode==='live'&&book.fills.some(f=>f.mode==='paper'))throw Error('模拟账本不能用于实盘，请单独建立策略');
    const live=cart.mode==='live'&&this.getEngineMode()==='live';
    if(ctx.generation!=null&&ctx.generation!==this.generation)return;
    if(!this.canExecute()||cart.mode==='live'&&!live){
      this.runtime.set(cart.id,this.runtimeView(cart,book,{status:'paused',allocation,signals:prepared.signals}));
      return;
    }
    const builtin=!cart.entry&&['trend-1d','stat-arb'].includes(cart.kind);
    if((live||this.preview)&&builtin&&liveBook.drawdownPct<cart.risk.maxDrawdownPct)prepared.targets=sizeBuiltins(cart,ctx,liveBook,effective);
    const capped = applyRiskCaps({
      cartridge: cart,
      targets: prepared.targets,
      book: liveBook,
      quotes: ctx.quotes || {},
      specs: ctx.specs || {},
      allocationUsd: effective,
    });
    if(capped.flatten){
      capped.targets=Object.keys(book.positions).map(symbol=>({symbol,targetContracts:0,reason:'达到回撤上限'}));
    }
    const guarded = capped.flatten
      ? {targets: capped.targets, skippedMinNotional: []}
      : applyMinNotionalGuard({
        targets: capped.targets,
        quotes: ctx.quotes || {},
        specs: ctx.specs || {},
        riskCapUsd: capped.budgetUsd,
      });

    const fills=[];
    if(live&&cart.kind!=='funding-arb'){
      if([...this.books.values()].some(b=>b.review||b.pending||b.batch))throw Error('存在未核实的成交或订单组');
      const client=this.liveClient();
      const changes=[];
      for(const t of guarded.targets){
        const s=t.symbol,prev=Number(book.positions[s]?.qty||0),spec=ctx.specs[s];
        const qty=roundDown(t.targetContracts,spec);
        if(qty===0&&t.targetContracts!==0)throw Error('目标数量不足');
        if(prev*qty<0&&cart.kind==='stat-arb')throw Error('配对需先清仓');
        t.targetContracts=prev*qty<0?0:qty;
        const change=Math.abs(t.targetContracts-prev);
        if(change<1e-10)continue;
        if(!validSize(change,spec)||(!client?.transport?.fixture&&!fresh(ctx.quotes[s])))throw Error('盘口或下单量无效 '+s);
        if((this.localOwners()[s]||[]).some(id=>id!==cart.id))throw Error('同合约归属冲突 '+s);
        if(!prev&&this.protection.blocked(s))throw Error('已有同合约仓位 '+s);
        changes.push(t);
      }
      if(guarded.skippedMinNotional.length)throw Error('低于下单量，整组未提交');
      if(!changes.length)return this.recordIdle(cart,book,prepared,allocation);
      if(!client?.ready())throw Error('缺少交易连接');
      if(client.exchange){
        const open=await client.exchange.privateGetTradeOrdersPending({instType:'SWAP'});
        if(String(open?.code)!=='0'||!Array.isArray(open.data)||open.data.length>=100||
           open.data.some(row=>changes.some(t=>t.symbol===row.instId)))throw Error('未完成挂单检查，请核对');
      }
      // Confirm the exchange quantity before sending any member of a batch.
      const exchange=await client.fetchSwapPositions();
      if(!Array.isArray(exchange))throw Error('交易所持仓未核对');
      for(const t of changes){
        const held=exchange.filter(x=>x.instId===t.symbol&&Number(x.pos)!==0);
        const actual=Number(held[0]?.pos??0),local=Number(book.positions[t.symbol]?.qty||0);
        if(held.length>1||!Number.isFinite(actual)||held.some(x=>x.posSide&&x.posSide!=='net')||
           Math.abs(actual-local)>1e-8)throw Error('持仓归属或数量不一致 '+t.symbol);
      }
      if(!this.canExecute()||ctx.generation!=null&&ctx.generation!==this.generation)return;
      if(changes.length>1){
        book.batch={symbols:changes.map(t=>t.symbol),at:Date.now()};
        this.persistBook(cart.id);
      }
      try{
        for(const t of changes){
          if(!this.canExecute()||ctx.generation!=null&&ctx.generation!==this.generation)throw Error('已暂停，请核对未完成的订单组');
          const fill=await this.liveFill(cart,t,ctx.quotes,ctx.specs);
          if(!fill||fill.blocked)throw Error('委托被阻止，请核对订单组');
          fills.push(fill);
        }
        delete book.batch;this.persistBook(cart.id);
      }catch(e){
        if(book.batch)book.review='订单组未完成，核对两边仓位 '+book.batch.symbols.join(',');
        this.persistBook(cart.id);this.onReview(e.message);throw e;
      }
    }else if(!live&&(cart.entry||cart.kind==='custom'||this.preview&&builtin)){
      if(this.preview&&guarded.targets.some(t=>!fresh(ctx.quotes[t.symbol],ctx.nowMs)))throw Error('等待有效盘口');
      if(this.preview&&builtin&&book.fundingWarning&&!capped.flatten)throw Error(book.fundingWarning);
      for(const t of guarded.targets){
        if(!ctx.quotes?.[t.symbol]||!ctx.specs?.[t.symbol])continue;
        const old=Number(book.positions[t.symbol]?.qty||0);
        if(book.fundingWarning&&Math.abs(t.targetContracts)>Math.abs(old))continue;
        if(cart.id==='v3-btc-eth'){
          const expected=t.symbol==='BTC-USDT-SWAP'?0.01:t.symbol==='ETH-USDT-SWAP'?0.1:0;
          const spec=ctx.specs[t.symbol];
          if(!expected||spec.ctVal*(spec.ctMult??1)!==expected||Number(spec.minSz)!==0.01||Number(spec.lotSz)!==0.01)
            throw Error('合约规格已变动，请更新策略');
          t.targetContracts=roundDown(t.targetContracts,spec);
        }
        if(ctx.quotes[t.symbol].ts!=null&&!fresh(ctx.quotes[t.symbol],ctx.nowMs))continue;
        if(!this.canExecute()||ctx.generation!=null&&ctx.generation!==this.generation)break;
        if(this.preview)t.targetContracts=roundDown(t.targetContracts,ctx.specs[t.symbol]);
        const fill=this.paperFill(cart,t,ctx.quotes,ctx.specs);
        if(fill)fills.push(fill);
      }
    }

    const marked = this.markBook(cart, ctx.quotes || {}, ctx.specs || {});
    if(cart.id==='v3-btc-eth'&&!live){
      book.maxDd=Math.max(book.maxDd||0,book.drawdownPct||0);
      const series=book.series??=[];
      if(!series.length||ctx.nowMs-series.at(-1).tsMs>=60000||fills.length){
        series.push({tsMs:ctx.nowMs,time:Math.floor(ctx.nowMs/1000),equity:book.equityUsd,pnlUsd:book.netPnlUsd,
          unrealized:book.unrealUsd,realized:book.realizedPnlUsd,fees:book.feesUsd||0,funding:book.fundingUsd||0});
        if(series.length>3000)series.splice(0,series.length-3000);
        this.persistBook(cart.id);
      }
    }
    this.runtime.set(cart.id, this.runtimeView(cart, marked, {
      status: capped.flatten ? 'halted' : (live ? 'live' : 'paper'),
      signals: prepared.signals,
      lastEvalAt: ctx.nowMs,
      lastFills: fills,
      allocation,
      skippedMinNotional: guarded.skippedMinNotional,
    }));
    return this.runtime.get(cart.id);
  }

  recordIdle(cart,book,prepared,allocation){
    const view=this.runtimeView(cart,book,{status:'live',signals:prepared.signals,allocation,lastEvalAt:Date.now()});
    this.runtime.set(cart.id,view);return view;
  }

  async evaluateCartridge(cart, ctx) {
    const preparedMap = new Map();
    for (const row of this.manager.list()) {
      preparedMap.set(row.id, row.id === cart.id ? await this.prepareCartridge(row, ctx) : (this.lastPrepared.get(row.id) || {
        cart: row,
        book: this.ensureBook(row),
        signals: this.runtime.get(row.id)?.signals || [],
        targets: [],
        error: null,
        disabled: row.enabled === false,
      }));
    }
    const allocated = this.computeAllocator(preparedMap);
    return this.executeCartridge(preparedMap.get(cart.id), allocated.byId[cart.id], ctx);
  }

  runtimeView(cart, book, extra = {}) {
    const startRaw = Number(book.startEquity);
    const start = Number.isFinite(startRaw) ? startRaw : (Number(cart.allocationUsd) || 0);
    const equity = Number.isFinite(Number(book.equityUsd)) ? Number(book.equityUsd) : start;
    const net = Number(book.netPnlUsd) || 0;
    const protection = this.protection.snapshot();
    const allocation = extra.allocation || this.allocationFor(cart.id) || {};
    const mode = cart.allocationMode === 'percent' ? 'percent' : 'fixed';
    return {
      status: extra.status || (cart.enabled ? cart.mode : 'disabled'),
      equityUsd: equity,
      netPnlUsd: net,
      returnPct: start ? (net / start) * 100 : 0,
      drawdownPct: Number(book.drawdownPct) || 0,
      openPositionsCount: Object.values(book.positions || {}).filter((p) => p && Math.abs(p.qty) > 0).length,
      positions: Object.entries(book.positions || {})
        .filter(([, pos]) => pos && Math.abs(Number(pos.qty) || 0) > 0)
        .map(([symbol, pos]) => ({symbol, ...pos, strategyId: cart.id})),
      grossUsd: Number(book.grossUsd) || 0,
      fills: (book.fills || []).slice(-50),
      lastEvalAt: extra.lastEvalAt || null,
      lastError: extra.lastError||book.review||book.fundingWarning||null,
      pendingOrder: book.pending?.body?.clOrdId??null,
      feesUsd: book.feesUsd||0,
      fundingUsd: book.fundingUsd||0,
      protection: {
        nativeSlActive: !!protection.nativeSlActive,
        lastReconcileAt: protection.lastReconcileAt,
        repairedCount: protection.repairedCount || 0,
        blockedDuplicateEntries: protection.blockedDuplicateEntries || [],
      },
      signals: extra.signals || [],
      effectiveAllocationUsd: Number(allocation.effectiveAllocationUsd ?? cart.allocationUsd) || 0,
      allocationSource: allocation.allocationSource || mode,
      riskMultiplier: Number.isFinite(Number(allocation.riskMultiplier)) ? Number(allocation.riskMultiplier) : 1,
      skippedMinNotional: extra.skippedMinNotional || allocation.skippedMinNotional || [],
    };
  }

  decorate(cartridges = this.manager.list()) {
    return cartridges.map((cart) => {
      const book = this.ensureBook(cart);
      if (!this.lastAllocator && !this.allocating) this.computeAllocator();
      const runtime = this.runtime.get(cart.id) || this.runtimeView(cart, book, {
        status: cart.enabled ? 'idle' : 'disabled',
        signals: [],
        allocation: this.allocationFor(cart.id),
      });
      return {...cart, runtime};
    });
  }

  listWithRuntime() {
    return this.decorate(this.manager.list());
  }

  hotApply(cartridge) {
    this.generation++;
    if (!cartridge) return;
    const book = this.ensureBook(cartridge);
    const configured = cartridge.allocationMode === 'percent'
      ? Number(this.runtime.get(cartridge.id)?.effectiveAllocationUsd ?? cartridge.allocationUsd)
      : Number(cartridge.allocationUsd);
    if (Number(configured) !== Number(book.startEquity) && Object.keys(book.positions || {}).length === 0) {
      this.rebaseFlatBook(cartridge, configured);
    }
    this.lastAllocator = null;
    const current = this.runtime.get(cartridge.id);
    if (current) {
      current.status = cartridge.enabled ? (current.status === 'disabled' ? cartridge.mode : current.status) : 'disabled';
    }
  }

  async accruePaper(cart,ctx){
    if(!this.fundingHistory||cart.mode!=='paper'||(!cart.entry&&!this.preview)||cart.kind==='funding-arb')return;
    const book=this.ensureBook(cart),hour=3600000;
    const end=Math.floor((ctx.nowMs-60000)/hour)*hour;
    if((book.fundingThrough||0)>=end)return;
    const symbols=new Set(Object.keys(book.positions));
    for(const f of book.fills)if(f.ts>(book.fundingThrough??0)&&f.mode==='paper')symbols.add(f.symbol);
    if(!symbols.size){book.fundingThrough=end;return}
    const lines=[];
    for(const symbol of symbols){
      const pos=book.positions[symbol]||{qty:0};
      const q=ctx.quotes[symbol],spec=ctx.specs[symbol];
      if(!fresh(q,ctx.nowMs)||!(spec?.ctVal>0))throw Error('等待新盘口后计算模拟资金费');
      const history=await this.fundingHistory(symbol);
      const fills=book.fills.filter(f=>f.symbol===symbol);
      if(!fills.length||!Object.keys(history).length)throw Error('缺少资金费或持仓历史');
      const earliest=Number(fills[0].ts);
      const start=Math.max(book.fundingThrough??earliest,earliest);
      if(cart.id==='v3-btc-eth'||this.preview&&['BTC-USDT-SWAP','ETH-USDT-SWAP'].includes(symbol)){
        for(let ft=Math.floor(start/(8*hour))*8*hour+8*hour;ft<=end;ft+=8*hour)
          if(!Object.hasOwn(history,ft))throw Error('等待交易所公布模拟结算记录');
      }
      if(start<Math.min(...Object.keys(history).map(Number))-8*hour)throw Error('模拟资金费超出可核对历史');
      for(const [t,r] of Object.entries(history)){
        const ft=Number(t);
        if(ft<=start||ft>end)continue;
        const atSettlement=Number(pos.qty)-fills.filter(f=>f.ts>=ft).reduce((n,f)=>n+f.qty,0);
        const px=ctx.bars4h?.[symbol]?.find(row=>row[0]===ft)?.[1]??(q.ask+q.bid)/2;
        const usd=-atSettlement*spec.ctVal*(spec.ctMult??1)*px*Number(r);
        if(!Number.isFinite(usd))throw Error('资金费记录异常');
        if(atSettlement)lines.push({symbol,ft,rate:Number(r),px,atSettlement,usd});
      }
    }
    const sum=lines.reduce((n,r)=>n+r.usd,0);
    book.fundingUsd=(book.fundingUsd||0)+sum;
    book.realizedPnlUsd+=sum;
    book.fundingLog=[...(book.fundingLog||[]),...lines].slice(-500);
    book.fundingThrough=end;this.persistBook(cart.id);
  }

  async flattenPaper(id){
    const cart=this.manager.get(id),b=this.books.get(id);
    if(!this.preview||this.getEngineMode()!=='paper'||cart.mode!=='paper'||this.evaluating)throw Error('请等待本轮模拟完成');
    const {quotes,specs}=this.getMarket(),symbols=Object.keys(b.positions);
    if(symbols.some(s=>!specs[s]||!fresh(quotes[s])))throw Error('缺少新鲜盘口，未平仓');
    this.generation++;
    for(const symbol of symbols)this.paperFill(cart,{symbol,targetContracts:0,reason:'用户模拟平仓'},quotes,specs);
    this.markBook(cart,quotes,specs);this.persistBook(id);
    this.manager.update(id,{enabled:false});
  }
  async evaluateAll(now = nowMs()) {
    const market = this.getMarket() || {};
    const ctx = {
      generation:this.generation,
      nowMs: now,
      localRisk:market.risk||{},
      quotes: market.quotes || {},
      bars4h: market.bars4h || {},
      bars1d: market.bars1d || {},
      specs: market.specs || {},
      v2: this.getV2(),
      v1Positions: this.getV1Positions() || [],
    };
    const prepared = new Map();
    for (const cart of this.manager.list()) {
      this.ensureBook(cart);
      if(cart.enabled&&this.canExecute()){
        try{await this.accruePaper(cart,ctx);this.ensureBook(cart).fundingWarning=null}
        catch(e){this.ensureBook(cart).fundingWarning=e.message}
      }
      prepared.set(cart.id, await this.prepareCartridge(cart, ctx));
    }
    const allocated = this.computeAllocator(prepared);
    for (const cart of this.manager.list()) {
      const item=prepared.get(cart.id);
      if(!item||JSON.stringify(cart)!==JSON.stringify(item.cart))continue;
      try{await this.executeCartridge(item,allocated.byId[cart.id],ctx)}
      catch(e){
        const book=this.ensureBook(cart);
        this.runtime.set(cart.id,this.runtimeView(cart,book,{status:'error',lastError:e.message,signals:item.signals}));
        if(book.pending||book.batch||book.review)this.onReview(e.message);
      }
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
    if(this.getEngineMode()!=='live')return {ok:true,skipped:true,reason};
    if(this.reconciling||this.submitting)throw Error('策略正在执行或对账，请稍后重试');
    this.generation++;this.reconciling=true;
    try{return await this.performReconcile(reason)}finally{this.reconciling=false}
  }
  async performReconcile(reason){
    this.lastReconcile={ok:false,reason};
    const client=this.liveClient();
    if(!client?.ready())throw Error('账户未就绪');
    this.protection.setClient(client);
    await this.checkPending();
    const liveNeeded = this.getEngineMode() === 'live' || this.manager.list().some((c) => c.mode === 'live' && c.risk?.nativeStopLoss !== false);
    if (!liveNeeded && !client?.ready()) {
      return {ok: true, skipped: true, reason};
    }
    const market = this.getMarket() || {};
    const local = {...this.localLivePositions()};
    for(const row of this.getV1Positions()||[]){
      for(const [s,p] of Object.entries(localPositionsFromLedger([row]))){
        if(local[s]||!Number.isFinite(p.qty)||!p.qty)throw Error('现货对冲仓位归属冲突 '+s);
        local[s]=p;
      }
    }
    if(Object.values(this.localOwners()).some(ids=>ids.length>1))throw Error('持仓归属冲突');
    const result = await this.protection.reconcile({
      localPositions: local,ownedOnly:true,
      specs: market.specs || {},
      defaultEmergencyStopPct: 0.08,
    });
    // Do not assign an unknown exchange position to the first empty strategy.
    const owners=this.localOwners();
    for(const a of result.actions||[]){
      if(!['CLEAR_GHOST_LOCAL','SYNC_QTY_MISMATCH'].includes(a.type))continue;
      if(local[a.instId]?.sleeve==='V1')throw Error('现货对冲仓位待核对 '+a.instId);
      for(const id of owners[a.instId]||[]){
        const b=this.books.get(id);
        b.review='持仓差异待核对 '+a.instId;
        this.persistBook(id);
      }
    }
    if([...this.books.values()].some(b=>b.review||b.pending||b.batch)){
      this.onReview('存在未完成订单或持仓差异，请人工核对');
      throw Error('持仓待核对');
    }
    if(Object.values(owners).some(ids=>ids.length>1))throw Error('多张磁带持有相同合约，禁止自动分配');
    this.lastReconcile = {ok:true,reason, at: Date.now(), repairedCount: result.repairedCount || 0};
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
    this.generation++;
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
