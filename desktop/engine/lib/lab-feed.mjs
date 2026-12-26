import {localRisk} from './local-risk.mjs';
import {fresh} from './verified-orders.mjs';
const syms=['BTC-USDT-SWAP','ETH-USDT-SWAP'];
const day=86400000;
// No brokerage or V1 market subscriptions. The only prices come from public OKX endpoints.
export class LabFeed {
  books=new Map();nodes=new Map();clients=new Map();extra=[];
  snapshot(){return []}
  async start(){}
  async reconnectAll(){}
  async close(){}
}
export class LabMarket {
  constructor({client}){this.client=client;this.cache=null}
  applyStrategyParams(){}
  marketSnapshot(){return this.cache||{bars4h:{},bars1d:{},quotes:{},specs:{}}}
  async step(){
    const lastDay=Math.floor(Date.now()/day)*day;
    let {specs,bars1d,risk}=this.marketSnapshot();
    if(syms.some(s=>bars1d[s]?.at(-1)?.[0]!==lastDay)){
      specs=await this.client.getInstruments(syms);
      bars1d={};
      await Promise.all(syms.map(async s=>{
        const rows=await this.client.get('/api/v5/market/candles',{instId:s,bar:'1Dutc',limit:'100'});
        const a=rows.filter(r=>String(r[8])==='1').map(r=>[+r[0]+day,...r.slice(1,5).map(Number)]).sort((x,y)=>x[0]-y[0]);
        if(a.length<22||a.at(-1)[0]!==lastDay||a.some((r,i)=>i&&r[0]-a[i-1][0]!==day))
          throw Error('等待完整日线 '+s);
        if(a.some(r=>!r.every(Number.isFinite)||r[3]<=0||r[2]<Math.max(r[1],r[4])||r[3]>Math.min(r[1],r[4])))throw Error('无效日线 '+s);
        bars1d[s]=a;
      }));
      risk=Object.fromEntries(syms.map(s=>[s,localRisk(bars1d[s])]));
    }
    const quotes=await this.client.getTickers(syms),now=Date.now();
    for(const s of syms)if(specs[s]?.state!=='live'||!fresh(quotes[s],now))throw Error('报价过期或品种暂停 '+s);
    this.cache={risk,specs,quotes,bars1d,bars4h:{}};
    return {mode:'paper',capital:54,updatedMs:now,updatedUtc:new Date(now).toISOString(),currentBars:true,
      equityHistory:[],openPositions:[],sleeves:{},blended:{equity:54,pnlUsd:0}};
  }
}
