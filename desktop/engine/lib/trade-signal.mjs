const DAY=86400000;
// Input: normalized quotes, confirmed UTC bars, contract specs, account positions and fills. No I/O.
function valid(rows,day){
 return Array.isArray(rows)&&rows.length>=22&&rows.at(-1)[0]===day&&rows.slice(-22).every(([t,o,h,l,c],i)=>
  t===day-(21-i)*DAY&&[o,h,l,c].every(Number.isFinite)&&l>0&&h>=Math.max(o,c)&&l<=Math.min(o,c));
}
function direction(a,n){
 const c=a.at(-1)[4],w=a.slice(-n-1,-1);
 return c>Math.max(...w.map(r=>r[2]))?1:c<Math.min(...w.map(r=>r[3]))?-1:0;
}
function vol(a){
 const x=a.slice(-21).map(r=>r[4]),y=x.slice(1).map((c,i)=>Math.log(c/x[i])),m=y.reduce((a,b)=>a+b,0)/20;
 return Math.max(0.25,Math.sqrt(y.reduce((s,v)=>s+(v-m)**2,0)/19*365));
}
function exitSignal(a,dir,entry,params){
 const prior=a.slice(-(params.exitDays??10)-1,-1),close=a.at(-1)[4],last=a.slice(-15);
 const atr=last.slice(1).reduce((z,r,i)=>z+Math.max(r[2]-r[3],Math.abs(r[2]-last[i][4]),Math.abs(r[3]-last[i][4])),0)/14;
 const extreme=Math.max(...a.filter(r=>r[0]>=entry).map(r=>r[4]*dir));
 const channel=Math.min(...prior.map(r=>dir===1?r[3]:-r[2]));
 return close*dir<Math.max(extreme-(params.atrMult??3)*atr,channel);
}
// After a stop or skipped position, wait until the shadow trend has ended.
function waiting(a,prior,params){
 if(!prior||prior.qty===0||prior.reason!=='价格止损')return false;
 const original=-Math.sign(prior.qty);
 for(let k=22;k<=a.length;k++)if(a[k-1][0]>prior.ts&&exitSignal(a.slice(0,k),original,prior.ts,params))return false;
 return true;
}
export function decide(ctx,fills,USE_MODEL=false){
 const symbols=ctx.symbols;
 const cart=ctx.cartridge,now=ctx.nowMs,day=Math.floor(now/DAY)*DAY;
 if(!cart||!Array.isArray(symbols)||!symbols.length)throw Error('策略配置无效');
 if(!Number.isFinite(now)||!Array.isArray(ctx.positions))throw Error('缺失时间或持仓');
 const positions=new Map(ctx.positions.map(p=>[p.symbol,p]));
 if(positions.size!==ctx.positions.length||ctx.positions.some(p=>!symbols.includes(p.symbol)||!Number.isFinite(p.qty)||!(p.avg>0)))throw Error('持仓异常');
 const rows=[],fresh=s=>{const q=ctx.quotes[s];return q&&q.bid>0&&q.ask>=q.bid&&Number.isFinite(q.ask)&&Number.isFinite(q.ts)&&now-q.ts<=45000&&q.ts<=now+5000};

 const budget=Math.min(54,+cart.allocationUsd,+ctx.equityUsd);
 const report=(symbol,reason)=>ctx.report?.(symbol,reason);
 const ready=symbols.every(s=>fresh(s)&&valid(ctx.bars1d[s],day));
 for(const s of symbols){
  if(!fresh(s))continue;
  const q=ctx.quotes[s],a=ctx.bars1d[s],p=positions.get(s),list=fills.filter(f=>f.symbol===s),last=list.at(-1);
  const target=(qty,reason)=>rows.push({symbol:s,targetContracts:qty,reason});
  if(p){
   const dir=Math.sign(p.qty),mark=dir>0?q.bid:q.ask;
   if(dir*(mark/p.avg-1)<=-cart.risk.stopLossPct/100+1e-12){target(0,'价格止损');continue}
   if(!Number.isFinite(budget)||budget<=0){target(0,'预算不足');continue}
   if(!valid(a,day))continue;
   const entry=last?Math.floor(last.ts/DAY)*DAY:0;
   if(!last||day-entry>=99*DAY){target(0,'持仓历史不足，退出');continue}
   if(entry<a[0][0])continue;
   if(day>entry&&exitSignal(a,dir,entry,cart.params)){target(0,'通道或 ATR 退出');continue}
   target(p.qty,'维持持仓');continue;
  }
  if(!ready||!(budget>0)||!Number.isFinite(budget)){report(s,'等待有效行情或预算');continue}
  const n=cart.params.breakoutDays??20;
  if(a.length<=Math.max(n,cart.params.exitDays??10))continue;
  const dir=direction(a,n);
  const mid=(q.bid+q.ask)/2;

  const spec=ctx.specs[s];
  if(!spec||spec.state!=='live'||!spec.ctValCcy)continue;
  const mult=spec.ctVal*spec.ctMult,lot=spec.lotSz;
  if(!(mult>0&&lot>0&&spec.minSz>0))continue;
  const risk=ctx.localRisk?.[s];
  const cut=USE_MODEL&&risk?.show&&risk.knn>1.5*risk.base;
  const weight=Math.min(0.35,cart.params.targetVolPct/100/Math.sqrt(6)/vol(a));
  const qty=Math.floor(budget*weight*(cut ? 0.5 : 1)/(q.ask*mult*lot)+1e-10)*lot;
  const minimum=Math.max(spec.minCost||0,spec.minSz*mult*q.ask);
  const amount=budget*weight*(cut?0.5:1);
  const blocked=last?.ts>=day?'当天已有成交':waiting(a,last,cart.params)?'止损后等待原趋势结束':
    !dir?'日线未突破':now-day>=3600000?'已过 UTC 首小时':
    (q.ask-q.bid)/mid>0.0005?'买卖价差超过 0.05%':
    Math.abs(mid/a.at(-1)[4]-1)>0.01?'距收盘价超过 1%':
    qty<spec.minSz||qty*mult*q.bid<(spec.minCost||0)?'低于最小下单量':null;
  const reason=blocked||(dir>0?'向上突破':'向下突破');
  report(s,reason+' · '+(cut?'AI 减半后':'')+'预算 '+amount.toFixed(2)+' U / 最低 '+minimum.toFixed(2)+' U');
  if(!blocked)target(dir*Number(qty.toFixed(10)),cut?'模型提示高波动，减半新仓':dir===1?n+' 日向上突破':n+' 日向下突破');
 }
 return rows;
}
