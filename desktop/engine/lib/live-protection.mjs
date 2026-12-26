/**
 * Live OKX native stop-loss wiring around v2-okx-protection helpers.
 */

import {
  buildAlgoStopOrder,
  buildAttachAlgoOrds,
  computeSleeveCEmergencyStop,
  reconcilePositions,
} from './v2-okx-protection.mjs';
import {OkxLiveClient, symbolToInstId} from './okx-live-client.mjs';

export function emptyProtectionStatus() {
  return {
    nativeSlActive: false,
    lastReconcileAt: null,
    repairedCount: 0,
    blockedDuplicateEntries: [],
    algoIds: {},
  };
}

export function stopPriceFromPct({dir, entryPx, stopLossPct, spec}) {
  return computeSleeveCEmergencyStop({
    dir,
    entryPx,
    stopPct: Math.max(0.0001, Number(stopLossPct) / 100),
    spec,
  });
}

export class LiveProtectionSession {
  constructor({client = null, tdMode = 'cross'} = {}) {
    this.client = client instanceof OkxLiveClient ? client : new OkxLiveClient({transport: client, exchange: client?.exchange || null});
    if (client && !(client instanceof OkxLiveClient) && !client.fetchSwapPositions && client.privateGetAccountPositions) {
      this.client = new OkxLiveClient({exchange: client});
    }
    this.tdMode = tdMode;
    this.status = emptyProtectionStatus();
    this.localPositions = {};
  }

  setClient(client) {
    if (client instanceof OkxLiveClient) this.client = client;
    else if (client?.fetchSwapPositions) this.client = new OkxLiveClient({transport: client});
    else this.client = new OkxLiveClient({exchange: client});
  }

  snapshot() {
    return {
      nativeSlActive: !!this.status.nativeSlActive,
      lastReconcileAt: this.status.lastReconcileAt,
      repairedCount: this.status.repairedCount || 0,
      blockedDuplicateEntries: [...(this.status.blockedDuplicateEntries || [])],
      algoIds: {...(this.status.algoIds || {})},
    };
  }

  blocked(instId) {
    return (this.status.blockedDuplicateEntries || []).includes(instId);
  }

  rememberLocal(positions = {}) {
    this.localPositions = {...positions};
  }

  async attachStopLoss({instId, dir, sz, entryPx, stopLossPx, spec, stopLossPct = 2}) {
    if (!this.client?.ready()) throw new Error('OKX live client is not ready');
    const trigger = stopLossPx != null
      ? Number(stopLossPx)
      : stopPriceFromPct({dir, entryPx, stopLossPct, spec});
    const order = buildAlgoStopOrder({
      instId,
      side: dir === 1 ? 'sell' : 'buy',
      sz,
      slTriggerPx: trigger,
      slOrdPx: '-1',
      tdMode: this.tdMode,
      triggerPxType: 'mark',
      spec,
    });
    const submitted = await this.client.submitAlgoOrder(order.body);
    this.status.algoIds[instId] = submitted.algoId;
    this.status.nativeSlActive = true;
    return {order, algoId: submitted.algoId, slTriggerPx: order.body.slTriggerPx};
  }

  attachAlgoOrdsForEntry({dir, stopLossPx, spec}) {
    return buildAttachAlgoOrds({
      positionDir: dir,
      slTriggerPx: stopLossPx,
      slOrdPx: '-1',
      triggerPxType: 'mark',
      spec,
    });
  }

  async reconcile({localPositions = this.localPositions, specs = {}, defaultEmergencyStopPct = 0.08, ownedOnly=false} = {}) {
    if (!this.client?.ready()) {
      this.status.lastReconcileAt = Date.now();
      return {healthy: true, skipped: true, ...this.snapshot()};
    }
    const [exchangePositions, exchangeAlgoOrders] = await Promise.all([
      this.client.fetchSwapPositions(),
      this.client.fetchPendingAlgoOrders(),
    ]);
    // An account can also contain manual positions and orders. Never claim those on restart.
    if(ownedOnly){
      for(const a of exchangePositions){
        const own=localPositions[a.instId];
        if(own&&(a.posSide&&a.posSide!=='net'||!Number.isFinite(Number(a.pos))||Math.abs(Number(a.pos)-own.qty)>1e-8))
          throw Error('交易所持仓与本地归属不符，请手动核对 '+a.instId);
      }
    }
    const specMap = {...specs};
    for (const pos of exchangePositions) {
      if (pos?.instId && !specMap[pos.instId]) specMap[pos.instId] = this.client.specFor(pos.instId);
    }
    const recon = reconcilePositions({
      localPositions,
      exchangePositions:ownedOnly?exchangePositions.filter(x=>localPositions[x.instId]):exchangePositions,
      exchangeAlgoOrders:ownedOnly?exchangeAlgoOrders.filter(x=>localPositions[x.instId]):exchangeAlgoOrders,
      specs: specMap,
      defaultEmergencyStopPct,
      tdMode: this.tdMode,
    });

    let repaired = 0;
    for (const order of recon.repairAlgoOrders) {
      const submitted = await this.client.submitAlgoOrder(order.body);
      this.status.algoIds[order.body.instId] = submitted.algoId;
      repaired += 1;
    }
    for (const row of ownedOnly?[]:recon.cancelAlgoOrders) {
      if (row.algoId) await this.client.cancelAlgoOrder(row);
    }

    this.localPositions = recon.adoptedPositions;
    this.status.lastReconcileAt = Date.now();
    this.status.repairedCount = repaired;
    this.status.blockedDuplicateEntries = recon.blockedDuplicateEntries;
    this.status.nativeSlActive = Object.keys(recon.adoptedPositions).length === 0
      ? this.status.nativeSlActive
      : recon.repairAlgoOrders.length === 0 || repaired === recon.repairAlgoOrders.length;
    if (Object.keys(recon.adoptedPositions).length && recon.repairAlgoOrders.length === 0) {
      this.status.nativeSlActive = true;
    }
    return {
      ...recon,
      repairedCount: repaired,
      lastReconcileAt: this.status.lastReconcileAt,
      protection: this.snapshot(),
    };
  }
}

export function localPositionsFromLedger(positions = []) {
  const out = {};
  for (const p of positions) {
    for (const leg of p.legs || []) {
      if (leg.kind === 'spot') continue;
      const instId = symbolToInstId(leg.symbol);
      const dir = leg.side === 'buy' ? 1 : -1;
      const qty = dir * Math.abs(Number(p.qty || 0) / (Number(leg.unit) || 1));
      out[instId] = {
        qty,
        avg: Number(leg.side === 'buy' ? p.entryBuy : p.entrySell) || 0,
        dir,
        sleeve: 'V1',
      };
    }
  }
  return out;
}
