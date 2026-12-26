import {add,sub,mul,div,commonStep,floorStep,ROUND,pos} from './numbers.mjs';
import {makeLeg,sum,cycleLeg,isFresh,pairSize} from './depth.mjs';
import {matchAsset,assetName,transfer} from './identity.mjs';
export function projectFunding(b,side,cost,now,until) {
  if(b.kind!=='swap')return {cash:0,events:0};
  const f=b.funding;
  if(f?.rate==null||!Number.isFinite(f.rate)||!(f.next>now)||!pos(f.interval)||now-f.received>180000)return null;
  const events=until>=f.next?1+Math.floor((until-f.next)/f.interval):0;
  return {cash:mul(mul(cost,f.rate),events*(side==='sell'?1:-1)),events,rate:f.rate,next:f.next,interval:f.interval};
}
function record(type,legs,parts,now) {
  const cost=add(add(parts.fees,parts.slip),add(parts.rebalance||0,parts.carry||0));
  const net=sub(add(parts.gross,parts.funding||0),cost);
  return {key:type+'|'+legs.map(x=>x.id+'|'+x.side).join('>'),type,legs,...parts,net,
    bps:mul(ROUND,div(net,parts.notional)),observed:now,tradable:legs.every(x=>x.trading),
    quote:legs[0].quote,estimate:!['spot','cycle','basket'].includes(type)};
}
function pairTypes(a,b) {
  if(a.id===b.id||assetName(a)!==assetName(b)||a.quote!==b.quote)return [];
  if(a.kind==='spot'&&b.kind==='spot')return ['spot'];
  if(a.temporary||b.temporary)return [];
  if(a.kind==='future'||b.kind==='future')return ['calendar'];
  if(a.kind==='spot')return ['basis','funding'];
  if(b.kind==='spot')return ['reverse','funding'];
  return ['spread','funding'];
}
function onePair(b,s,qty,c,now,types) {
  let buy=makeLeg(b,'buy',qty,c),sell=makeLeg(s,'sell',qty,c);
  if(buy&&buy.limitCost*(1+buy.fee)>c.size+1e-10){
    const step=commonStep(b.step,s.step);
    qty=floorStep(div(c.size,mul(buy.price,1+buy.fee)),step);
    buy=makeLeg(b,'buy',qty,c);sell=makeLeg(s,'sell',qty,c);
  }
  if(!buy||!sell||buy.limitCost*(1+buy.fee)>c.size+1e-10)return [];
  const legs=[buy,sell],notional=buy.cost,entry=sub(sell.cost,buy.cost);
  const fees=sum(legs,'feeCost'),slip=sum(legs,'slippage');
  const route=assetName(b)+'/'+b.quote;
  if(types[0]==='spot') {
    const rebalance=mul(notional,c.rebalanceBps/ROUND);
    const worstNet=sub(sub(mul(sell.limitCost,1-s.fee),mul(buy.limitCost,1+b.fee)),rebalance);
    const outbound=transfer(b.identity,s.identity,qty*(1-b.fee));
    const back=transfer(s.quoteIdentity,b.quoteIdentity,sell.cost*(1-s.fee));
    const knownCosts=outbound.fee!=null&&back.fee!=null&&outbound.state==='open'&&back.state==='open';
    const paired=record('spot',legs,{route,notional,gross:entry,fees,slip,rebalance,worstNet,outbound,back},now);
    paired.afterTransfer=knownCosts?sub(sub(sub(entry,fees),slip),add(mul(outbound.fee,buy.vwap),back.fee)):null;
    return [paired];
  }
  const until=now+c.hours*3600000;
  // Delivery contracts must be unwound before expiry; this engine does not take delivery.
  if([b,s].some(x=>x.kind==='future'&&(!x.expiry||x.expiry<=until+60000)))return [];
  const f1=projectFunding(b,'buy',buy.cost,now,until),f2=projectFunding(s,'sell',sell.cost,now,until);
  if(!f1||!f2)return [];
  const funding=add(f1.cash,f2.cash),carry=mul(notional,c.carryBps/ROUND*c.hours/(365*24));
  const unwind=[makeLeg(b,'sell',qty,c,true),makeLeg(s,'buy',qty,c,true)];
  if(!unwind.every(Boolean))return [];
  const parts={route,notional,entry,fees:add(fees,sum(unwind,'feeCost')),
    slip:add(slip,sum(unwind,'slippage')),funding,fundingEvents:[f1,f2],carry,until,
    closeNow:sub(unwind[1].cost,unwind[0].cost)};
  return types.flatMap(type=>{
    if(type==='funding'&&funding<=0)return [];
    if(type==='funding'&&c.fundingPolicy){
      const apr=funding/notional*(365*24/c.hours)*100;
      if(!Number.isFinite(apr)||apr<c.fundingPolicy.minAprPct)return [];
    }
    const closeAssumed=type==='funding'?parts.closeNow:mul(notional,c.exitBps/ROUND);
    // Only enter convergence trades when convergence itself contributes positively.
    if(type!=='funding'&&entry<=closeAssumed)return [];
    const row=record(type,legs,{...parts,gross:sub(entry,closeAssumed),closeAssumed},now);
    const entryWorst=sub(mul(sell.limitCost,1-s.fee),mul(buy.limitCost,1+b.fee));
    const exitWorst=add(mul(unwind[1].limitCost,1+s.fee),mul(unwind[0].limitCost,s.fee-1));
    row.worstNet=sub(add(sub(entryWorst,type==='funding'?exitWorst:closeAssumed),funding),add(carry,sum(unwind,'slippage')));
    return [row];
  });
}
function better(x,y,c){
  if(!y)return true;
  const a=x.bps>=c.minBps,b=y.bps>=c.minBps;
  if(a!==b)return a;
  if(a)return x.net>y.net;
  return x.bps>y.bps;
}
export function evaluatePair(b,s,c,now=Date.now(),quantityLimit=Infinity){
  if(!isFresh([b,s],c,now)||b.quote!==c.quote)return [];
  const types=pairTypes(b,s).filter(t=>c.strategies.includes(t));if(!types.length)return [];
  const identity=matchAsset(b,s,c);
  if(identity.conflict)return [];
  const best=new Map();
  const policies=[];
  const regular=c.fundingPolicy?types.filter(t=>t!=='funding'):types;
  if(regular.length)policies.push([regular,c]);
  const p=c.fundingPolicy;
  if(p?.enabled&&types.includes('funding')&&p.size>0&&p.hours>0&&b.kind==='spot'&&s.kind==='swap'&&b.venue==='okx'&&s.venue==='okx')
    policies.push([['funding'],{...c,size:Math.min(c.size,p.size),hours:p.hours}]);
  for(const [allowed,cfg] of policies)for(const qty of pairSize(b,s,cfg,commonStep(b.step,s.step),quantityLimit)){
    const rows=onePair(b,s,qty,cfg,now,allowed);
    for(const row of rows)if(better(row,best.get(row.type),cfg))best.set(row.type,row);
  }
  return [...best.values()].map(r=>({...r,identity,tradable:r.tradable&&identity.ok}));
}
export function cycleRoutes(books,quote) {
  const edges=new Map(),paths=[];
  function edge(b,from,to,side){
    const k=b.venue+'|'+from;
    if(!edges.has(k))edges.set(k,[]);
    edges.get(k).push({b,from,to,side});
  }
  for(const b of books)if(b.kind==='spot'&&!b.temporary){edge(b,b.quote,b.base,'buy');edge(b,b.base,b.quote,'sell')}
  function search(v,coin,seen,path) {
    for(const e of edges.get(v+'|'+coin)||[]){
      if(e.to===quote){
        if(path.length>=2)paths.push([...path,e]);
      }else if(path.length<3&&!seen.has(e.to)){
        search(v,e.to,new Set([...seen,e.to]),[...path,e]);
      }
    }
  }
  for(const v of new Set(books.map(b=>b.venue)))search(v,quote,new Set([quote]),[]);
  return paths;
}
// Prefunded cross-venue triangles: each input must already be in the executing wallet.
// Rank redundant directed markets by first-level execution after fees before walking depth.
export function* basketRoutes(books,c) {
  const graph=new Map(),symbols=new Set(c.symbols);
  function edge(b,from,to,side,price){
    const targets=graph.get(from)||new Map(),rows=targets.get(to)||[];
    rows.push({b,side,from,to,score:price*(1-b.fee)});
    targets.set(to,rows);graph.set(from,targets);
  }
  for(const b of books){
    if(b.kind!=='spot'||b.temporary||!symbols.has(b.symbol))continue;
    edge(b,b.base,b.quote,'sell',b.bids[0][0]);
    edge(b,b.quote,b.base,'buy',1/b.asks[0][0]);
  }
  for(const targets of graph.values())for(const rows of targets.values()){
    rows.sort((a,b)=>b.score-a.score);if(rows.length>4)rows.length=4;
  }
  for(const [mid,first] of graph.get(c.quote)||[]){
    for(const [last,second] of graph.get(mid)||[]){
      if(last===c.quote||last===mid)continue;
      const third=graph.get(last)?.get(c.quote);if(!third)continue;
      for(const a of first)for(const b of second)for(const d of third){
        if(a.b.venue===b.b.venue&&a.b.venue===d.b.venue)continue;
        yield [a,b,d];
      }
    }
  }
}
function tokenOf(b,coin){
  if(coin===b.base)return b;
  if(coin===b.quote)return {base:coin,venue:b.venue,identity:b.quoteIdentity};
  return null;
}
export function evaluateCycle(path,c,now=Date.now(),basket=false){
  if(!isFresh(path.map(e=>e.b),c,now))return null;
  let identity;
  if(basket){
    if(path.length!==3||path[0].from!==c.quote||new Set(path.map(e=>e.b.venue)).size<2)return null;
    identity={ok:true,note:'三段资产已匹配，三腿须预存库存'};
    for(const [i,e] of path.entries()){
      const next=path[(i+1)%path.length],x=tokenOf(e.b,e.to),y=tokenOf(next.b,next.from);
      if(!x||!y||e.b.kind!=='spot'||e.to!==next.from||e.b.temporary)return null;
      const match=matchAsset(x,y,c);
      if(match.conflict)return null;
      if(!match.ok)identity={...match,note:e.to+' · '+match.note};
    }
  }
  let input=c.size,fee=0,slip=0;const legs=[];
  for(const e of path){
    const leg=cycleLeg(e.b,e.side,input,c);if(!leg)return null;
    legs.push(leg);
    input=leg.output;
  }
  const notional=legs[0].spent;
  // Fees have already been taken out of each next-leg input. The amounts below only decompose net.
  const factor=legs.reduce((x,l)=>x*(l.feeIn?1/(1+l.fee):1-l.fee),1);
  fee=sub(div(input,factor),input);
  slip=mul(notional,c.slipBps/ROUND*legs.length);
  const gross=add(sub(input,notional),fee);
  const rebalance=basket?mul(notional,c.rebalanceBps/ROUND):0;
  // Worst-case net if every leg executes at its limit price.
  let worstInput=legs[0].side==='buy'?mul(legs[0].limitCost,legs[0].feeIn?1+legs[0].fee:1):notional;
  let worstOut=legs[0].side==='buy'?mul(legs[0].qty,legs[0].feeIn?1:sub(1,legs[0].fee)):mul(legs[0].limitCost,legs[0].feeIn?1:sub(1,legs[0].fee));
  for(let i=1;i<legs.length;i++){
    const l=legs[i];
    const usable=l.feeIn?div(worstOut,1+l.fee):worstOut;
    worstOut=l.side==='buy'?mul(div(usable,l.price),l.feeIn?1:sub(1,l.fee)):mul(mul(usable,l.price),l.feeIn?1:sub(1,l.fee));
  }
  const worstNet=sub(sub(worstOut,worstInput),rebalance);
  const extra=basket?{rebalance,identity,worstNet}:{worstNet};
  const result=record(basket?'basket':'cycle',legs,{route:[c.quote,...legs.map(l=>l.to)].join(' → '),notional,gross,fees:fee,slip,...extra},now);
  if(identity&&!identity.ok)result.tradable=false;
  result.quote=c.quote;
  return result;
}
export function scan(books,c,now=Date.now()){
  const out=[],groups=new Map();
  for(const b of books)if(b.quote===c.quote){
    const k=assetName(b);
    if(!groups.has(k))groups.set(k,[]);
    groups.get(k).push(b);
  }
  for(const list of groups.values())for(const a of list)for(const b of list){
    if(a.id!==b.id)out.push(...evaluatePair(a,b,c,now));
  }
  if(c.strategies.includes('cycle'))for(const path of cycleRoutes(books,c.quote)){
    const row=evaluateCycle(path,c,now);if(row)out.push(row);
  }
  if(c.strategies.includes('basket'))for(const path of basketRoutes(books.filter(b=>isFresh([b],c,now)),c)){
    const row=evaluateCycle(path,c,now,true);if(row)out.push(row);
  }
  return out.sort((a,b)=>b.bps-a.bps||b.net-a.net);
}
export function exitSignal(p,map,c,now=Date.now(),force=false){
  const bs=p.legs.map(l=>map.get(l.id));
  if(!isFresh(bs,c,now))return null;
  const legs=bs.map((b,i)=>{
    const sell=p.legs[i].side==='buy';
    const qty=b.kind==='spot'&&sell&&p.baseCharge?floorStep(sub(p.qty,p.baseCharge),b.step):p.qty;
    const leg=makeLeg(b,sell?'sell':'buy',qty,c,true);
    if(leg&&qty!==p.qty)leg.exposure=p.qty;
    return leg;
  });
  if(!legs.every(Boolean))return null;
  const cost=mul(sub(legs[1].vwap,legs[0].vwap),p.qty);
  const feeCorrection=p.baseCharge?sub(mul(p.baseCharge,p.entryBuy),mul(sub(p.qty,legs[0].qty),legs[0].vwap)):0;
  const bps=mul(ROUND,div(cost,mul(p.entryBuy,p.qty)));
  let reason=force?'请求平仓':now>=p.until?'到达持仓期限':p.type!=='funding'&&bps<=p.exitBps?'价差收敛':null;
  return {reason,bps,legs,closeCost:cost,
    mtm:add(feeCorrection,sub(sub(mul(sub(p.entrySell,p.entryBuy),p.qty),cost),add(p.entryFees,sum(legs,'feeCost'))))};
}
