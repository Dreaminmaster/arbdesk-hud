/**
 * OKX live transport for cartridge execution and native stop-loss protection.
 * Production uses the authenticated ccxt OKX client; tests inject a mock.
 */

import {problem} from './exchange.mjs';

function asArray(data) {
  if (!data) return [];
  if (Array.isArray(data)) return data;
  if (Array.isArray(data.data)) return data.data;
  return [];
}

export function specFromMarket(market) {
  if (!market) return null;
  const info = market.info || {};
  return {
    instId: market.id || info.instId,
    ctVal: Number(info.ctVal ?? market.contractSize ?? 1),
    ctMult: Number(info.ctMult ?? 1),
    lotSz: Number(info.lotSz ?? market.precision?.amount ?? 1),
    minSz: Number(info.minSz ?? market.limits?.amount?.min ?? info.lotSz ?? 1),
    tickSz: Number(info.tickSz ?? market.precision?.price ?? 0.1),
    state: info.state || (market.active === false ? 'suspend' : 'live'),
  };
}

export function symbolToInstId(symbol) {
  const raw = String(symbol || '').trim();
  if (!raw) return '';
  if (raw.includes('-')) return raw.toUpperCase();
  const [base, quote] = raw.toUpperCase().split('/');
  if (!base || !quote) return raw.toUpperCase();
  return `${base}-${quote}-SWAP`;
}

export class OkxLiveClient {
  constructor({exchange = null, transport = null} = {}) {
    this.exchange = exchange;
    this.transport = transport;
  }

  ready() {
    return !!(this.transport || this.exchange);
  }

  async fetchSwapPositions() {
    if (this.transport?.fetchSwapPositions) return this.transport.fetchSwapPositions();
    if (!this.exchange) return [];
    const raw = await this.exchange.privateGetAccountPositions({instType: 'SWAP'});
    if(String(raw?.code)!=='0'||!Array.isArray(raw.data))throw problem('交易所未返回有效持仓快照');
    return asArray(raw).map((row) => ({
      instId: row.instId,
      pos: row.pos,
      avgPx: row.avgPx,
      markPx: row.markPx,
      posSide: row.posSide,
      mgnMode: row.mgnMode,
    }));
  }

  async fetchPendingAlgoOrders() {
    if (this.transport?.fetchPendingAlgoOrders) return this.transport.fetchPendingAlgoOrders();
    if (!this.exchange) return [];
    const raw = await this.exchange.privateGetTradeOrdersAlgoPending({
      ordType: 'conditional',
      instType: 'SWAP',
    });
    if(String(raw?.code)!=='0'||!Array.isArray(raw.data)||raw.data.length>=100)throw problem('止损单快照不完整');
    return asArray(raw).map((row) => ({
      instId: row.instId,
      algoId: row.algoId,
      side: row.side,
      sz: row.sz,
      slTriggerPx: row.slTriggerPx,
      reduceOnly: row.reduceOnly,
      state: row.state || 'live',
      ordType: row.ordType,
    }));
  }

  async submitAlgoOrder(body) {
    if (this.transport?.submitAlgoOrder) return this.transport.submitAlgoOrder(body);
    if (!this.exchange) throw problem('OKX 客户端未就绪，无法提交交易所止损');
    const raw = await this.exchange.privatePostTradeOrderAlgo(body);
    const row = asArray(raw)[0] || raw?.data?.[0] || raw;
    if (row?.sCode && String(row.sCode) !== '0') {
      throw problem('OKX 止损委托失败: ' + (row.sMsg || row.sCode));
    }
    return {algoId: row?.algoId || row?.algoClOrdId || null, raw: row};
  }

  async cancelAlgoOrder({instId, algoId}) {
    if (this.transport?.cancelAlgoOrder) return this.transport.cancelAlgoOrder({instId, algoId});
    if (!this.exchange) throw problem('OKX 客户端未就绪，无法撤销止损');
    const raw = await this.exchange.privatePostTradeCancelAlgos([{instId, algoId}]);
    return asArray(raw)[0] || raw;
  }

  async submitOrder(body) {
    if (this.transport?.submitOrder) return this.transport.submitOrder(body);
    if (!this.exchange) throw problem('OKX 客户端未就绪，无法下单');
    const raw = await this.exchange.privatePostTradeOrder(body);
    const row = asArray(raw)[0] || raw?.data?.[0] || raw;
    if (row?.sCode && String(row.sCode) !== '0') {
      throw problem('OKX 下单失败: ' + (row.sMsg || row.sCode));
    }
    return {
      ordId: row?.ordId || null,
      clOrdId: row?.clOrdId || body.clOrdId || null,
      algoId: row?.algoId || body.attachAlgoOrds?.[0]?.attachAlgoClOrdId || null,
      raw: row,
    };
  }

  specFor(instId) {
    if (this.transport?.specFor) return this.transport.specFor(instId);
    const markets = this.exchange?.markets || {};
    for (const market of Object.values(markets)) {
      if (market?.id === instId) return specFromMarket(market);
    }
    return {instId, ctVal: 1, ctMult: 1, lotSz: 0.01, minSz: 0.01, tickSz: 0.1};
  }
}

export function createMockOkxTransport(seed = {}) {
  const state = {
    positions: [...(seed.positions || [])],
    algoOrders: [...(seed.algoOrders || [])],
    specs: {...(seed.specs || {})},
    submittedAlgo: [],
    submittedOrders: [],
    cancelled: [],
    nextAlgo: 1,
    nextOrd: 1,
  };
  return {
    state,fixture:true,
    async fetchOrder({clOrdId}){
      const x=state.submittedOrders.find(r=>r.clOrdId===clOrdId);
      return x?{...x,state:'filled',accFillSz:x.sz,avgPx:String(seed.fillPx||x.px||x.attachAlgoOrds?.[0]?.slTriggerPx||1),fee:'0',feeCcy:'USDT'}:null;
    },
    async fetchSwapPositions() {
      return state.positions.map((row) => ({...row}));
    },
    async fetchPendingAlgoOrders() {
      return state.algoOrders.filter((row) => !row.state || row.state === 'live' || row.state === 'effective').map((row) => ({...row}));
    },
    async submitAlgoOrder(body) {
      const algoId = body.algoClOrdId || `algo-${state.nextAlgo++}`;
      const row = {
        instId: body.instId,
        algoId,
        side: body.side,
        sz: body.sz,
        slTriggerPx: body.slTriggerPx,
        reduceOnly: body.reduceOnly === true || body.reduceOnly === 'true',
        state: 'live',
        ordType: body.ordType,
        body,
      };
      state.algoOrders.push(row);
      state.submittedAlgo.push({...body, algoId});
      return {algoId, raw: row};
    },
    async cancelAlgoOrder({instId, algoId}) {
      state.cancelled.push({instId, algoId});
      state.algoOrders = state.algoOrders.filter((row) => row.algoId !== algoId);
      return {algoId, instId, sCode: '0'};
    },
    async submitOrder(body) {
      const ordId = `ord-${state.nextOrd++}`;
      state.submittedOrders.push({...body, ordId});
      const sz = Number(body.sz || 0);
      const signed = body.side === 'sell' ? -sz : sz;
      const existing = state.positions.find((p) => p.instId === body.instId);
      if (existing) existing.pos = String(Number(existing.pos || 0) + signed);
      else {
        state.positions.push({
          instId: body.instId,
          pos: String(signed),
          avgPx: body.px || body.attachAlgoOrds?.[0]?.slTriggerPx || '1',
          markPx: body.px || '1',
        });
      }
      let algoId = null;
      if (Array.isArray(body.attachAlgoOrds) && body.attachAlgoOrds[0]) {
        const attach = body.attachAlgoOrds[0];
        const sl = await this.submitAlgoOrder({
          instId: body.instId,
          tdMode: body.tdMode || 'cross',
          side: body.side === 'buy' ? 'sell' : 'buy',
          ordType: 'conditional',
          sz: body.sz,
          reduceOnly: true,
          slTriggerPx: attach.slTriggerPx,
          slOrdPx: attach.slOrdPx || '-1',
          slTriggerPxType: attach.slTriggerPxType || 'mark',
        });
        algoId = sl.algoId;
      }
      return {ordId, algoId, raw: {ordId}};
    },
    specFor(instId) {
      return state.specs[instId] || {instId, ctVal: 1, ctMult: 1, lotSz: 0.01, minSz: 0.01, tickSz: 0.1};
    },
  };
}
