import {roundDown,fresh} from './verified-orders.mjs';
import {PAIRS,pairKey} from './v2-strategies.mjs';
const invalid=msg=>{throw Error(msg)};
export function sizeBuiltins(cart,ctx,book,allocation){
  const h=ctx.v2,now=ctx.nowMs;
  if(!h?.ready||!h.active||h.lastError||!Number.isFinite(h.updatedMs)||now-h.updatedMs>45000||
      h.updatedMs>now+5000||!h.currentBars) invalid('等待完整的最新信号');
  const paired=cart.kind==='stat-arb',basis=Number(h.capital);
  if(!(basis>0)||!(allocation>=0))invalid('缺少预算');
  const targets=new Map(),groups=[];
  const check=s=>{
    if(!fresh(ctx.quotes[s],now)||!(ctx.specs[s]?.ctVal>0))invalid('缺少有效盘口或合约规格 '+s);
  };
  const add=(s,q,sl)=>{
    check(s);
    const item=targets.get(s)??{symbol:s,targetContracts:0,stopLossPx:sl,reason:paired?'配对目标净仓':'日线趋势目标'};
    item.targetContracts+=q;targets.set(s,item);
  };
  if(paired){
    const pairs=h.sleeves?.C?.pairs;
    for(const [a,b] of PAIRS){
      const r=pairs?.[pairKey(a,b)];
      if(!r||![0,1,-1].includes(r.dir)||!Number.isFinite(r.z))invalid('配对信号缺失，保持原仓');
      if(!r.dir)continue;
      if(r.qtyA*r.dir<=0||r.qtyB*r.dir>=0||r.cooldown>0)invalid('配对两边状态不一致');
      add(a,r.qtyA*allocation/basis);add(b,r.qtyB*allocation/basis);
      groups.push([a,b]);
    }
  }else{
    const symbols=h.sleeves?.B?.symbols;
    if(!symbols||!Array.isArray(h.openPositions))invalid('趋势账本未就绪');
    for(const s of new Set([...Object.keys(symbols),...Object.keys(book.positions)])){
      const row=symbols[s];
      if(!row?.ready||![0,1,-1].includes(row.dir))invalid('缺少完整趋势状态 '+s);
      const pos=h.openPositions.find(p=>p.symbol===s&&p.sleeve==='B');
      if(row.dir!==Math.sign(pos?.qty??0))invalid('趋势方向与模拟持仓不一致');
      if(row.dir)add(s,pos.qty*allocation/basis,row.stopTriggerPx);
    }
  }
  for(const s of Object.keys(book.positions))if(!targets.has(s))add(s,0);
  const rows=[...targets.values()];
  const gross=rows.reduce((n,r)=>n+Math.abs(r.targetContracts)*ctx.quotes[r.symbol].ask*
      ctx.specs[r.symbol].ctVal*(ctx.specs[r.symbol].ctMult??1),0);
  const scale=gross?Math.min(1,allocation*cart.risk.maxLeverage/gross):1;
  for(const r of rows){
    const prev=book.positions[r.symbol]?.qty||0;
    const qty=roundDown(r.targetContracts*scale,ctx.specs[r.symbol]);
    if(r.targetContracts&& !qty && (paired||prev))invalid('整组暂缓，最小下单量不足 '+r.symbol);
    r.targetContracts=qty;
    if(paired&&groups.some(g=>g.includes(r.symbol))&&!qty)invalid('配对抵消后需人工核对');
    if(paired&&prev*qty<0)invalid('配对反向需先核对已有仓位');
  }
  return rows;
}
