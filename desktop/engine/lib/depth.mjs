import { D, add, sub, mul, div, pos, floorStep, ceilStep, ROUND } from './numbers.mjs';
export function walk(levels,qty) {
  if(!pos(qty))return null;
  let remaining=new D(qty),cost=new D(0),count=0,worst;
  for(const [price,size] of levels){
    const take=D.min(remaining,size);
    cost=cost.add(take.mul(price)); remaining=remaining.minus(take);
    count++; worst=price;
    if(remaining.isZero())return {vwap:cost.div(qty).toNumber(),cost:cost.toNumber(),count,worst};
  }
  return null;
}
export function sizeForCash(levels,budget) {
  let cash=new D(budget),size=new D(0);
  for(const [p,n] of levels){
    const amount=D.min(n,cash.div(p));
    size=size.plus(amount); cash=cash.minus(amount.times(p));
    if(cash.lte(0))break;
  }
  return size.toNumber();
}
export function usableDepth(levels,buy,limitPrice) {
  let total=0;
  for(const [p,sz] of levels){
    if(buy?p<=limitPrice+1e-12:p>=limitPrice-1e-12)total=add(total,sz);
    else break;
  }
  return total;
}
export function makeLeg(b,side,q,c,reduceOnly=false) {
  if(!pos(q)||floorStep(q,b.step)!==q||q<b.min||b.max&&q>b.max)return null;
  const buy=side==='buy',levels=buy?b.asks:b.bids,x=walk(levels,q);if(!x)return null;
  // Quote-derived limits are always on a valid tick. A buffer smaller than a tick is rounded inward.
  const bound=mul(x.worst,1+(buy?1:-1)*c.slipBps/ROUND);
  const price=buy?Math.max(x.worst,floorStep(bound,b.tick)):Math.min(x.worst,ceilStep(bound,b.tick));
  const limitCost=mul(q,price);
  if(!pos(price)||price<b.minPrice||b.maxPrice&&price>b.maxPrice||limitCost<b.minCost||b.maxCost&&limitCost>b.maxCost)return null;
  const mult=c.minDepthMultiple??1;
  const topBound=mul(levels[0][0],1+(buy?1:-1)*c.slipBps/ROUND);
  const depthRef=buy?Math.min(price,topBound):Math.max(price,topBound);
  const depthQty=usableDepth(levels,buy,depthRef);
  if(!reduceOnly&&mult>1&&depthQty+1e-12<mul(q,mult))return null;
  return {id:b.id,venue:b.venue,symbol:b.symbol,base:b.base,quote:b.quote,kind:b.kind,side,qty:q,
    amount:div(q,b.unit),unit:b.unit,step:b.step,fee:b.fee,feeSource:b.feeSource,feeSide:b.feeSide,
    feeCost:mul(x.cost,b.fee),slippage:mul(x.cost,c.slipBps/ROUND),price,limitCost,depthQty,...x,
    reduceOnly:reduceOnly&&b.kind!=='spot',trading:b.trading,at:b.at};
}
export function isFresh(books,c,now) {
  if(!books.length||books.some(b=>!b ||!Number.isFinite(b.at)||b.at>now+1000||b.ts>now+c.maxAge||now-b.at>c.maxAge))return false;
  const a=books.map(b=>b.at);
  return Math.max(...a)-Math.min(...a)<=c.maxSkew;
}
export function cycleLeg(b,side,input,c) {
  const buy=side==='buy';
  // Plan in units of the currency received. If fees come from input, reserve them before trading.
  const feeIn=b.feeSide==='give'||(buy&&b.feeSide==='quote')||(!buy&&b.feeSide==='base');
  const usable=feeIn?div(input,1+b.fee):input;
  let q=floorStep(buy?sizeForCash(b.asks,div(usable,1+c.slipBps/ROUND)):usable,b.step);
  let leg=makeLeg(b,side,q,c);
  if(!leg)return null;
  if(buy&&leg.limitCost>usable){
    q=floorStep(div(usable,leg.price),b.step);
    leg=makeLeg(b,side,q,c);
    if(!leg||leg.limitCost>usable)return null;
  }
  const spent=mul(buy?leg.cost:q,feeIn?1+b.fee:1);
  const output=mul(buy?q:leg.cost,feeIn?1:sub(1,b.fee));
  if(spent>input+1e-12||!pos(output))return null;
  return {...leg,spent,output,feeIn,from:buy?b.quote:b.base,to:buy?b.base:b.quote};
}
export const sum=(items,field)=>items.reduce((n,x)=>add(n,x[field]),0);
export function pairSize(b,s,c,step,quantityLimit=Infinity){
  const mult=Math.max(1,c.minDepthMultiple??1);
  let cap=Math.min(quantityLimit,b.max||Infinity,s.max||Infinity,
    div(b.asks.reduce((n,x)=>add(n,x[1]),0),mult),div(s.bids.reduce((n,x)=>add(n,x[1]),0),mult));
  const budget=div(c.size,mul(1+b.fee,1+c.slipBps/ROUND));
  const initial=sizeForCash(b.asks,budget);
  if(!c.autoSize && (initial>cap||b.asks.reduce((n,x)=>n+x[0]*x[1],0)+1e-10<budget))return [];
  cap=floorStep(Math.min(initial,cap),step);
  if(!pos(cap))return [];
  const sizes=new Set([cap]);
  if(c.autoSize)for(const levels of [b.asks,s.bids]){
    let total=0;
    for(const [,q] of levels){
      total=add(total,q);
      const scaled=mult>1?div(total,mult):total;
      if(scaled>=cap){
        if(mult>1){
          const n=floorStep(Math.min(scaled,cap),step);
          if(pos(n))sizes.add(n);
        }
        break;
      }
      const n=floorStep(scaled,step);
      if(pos(n))sizes.add(n);
    }
  }
  return [...sizes];
}
