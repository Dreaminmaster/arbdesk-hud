// Predict next-day absolute close-to-close log return in percent, never direction.
// Every training target is observable at its forecast origin.
const avg=x=>x.reduce((a,b)=>a+b,0)/x.length;
export function forecast(moves,k){
  if(k<44||k>moves.length)throw Error('not enough observations');
  function features(i){return [1,5,20].map(n=>avg(moves.slice(i-n,i)))}
  const current=features(k),neighbors=[];
  for(let i=20;i<k;i++){
    const distance=features(i).reduce((s,x,j)=>s+(x-current[j])**2,0);
    neighbors.push({distance,y:moves[i]});
  }
  neighbors.sort((a,b)=>a.distance-b.distance);
  return {knn:avg(neighbors.slice(0,10).map(x=>x.y)),base:current[2]};
}
export function localRisk(bars){
  if(!Array.isArray(bars)||bars.length<75||bars.some((r,i)=>!Number.isFinite(r[4])||r[4]<=0||
      !Number.isFinite(r[0])||(i&&r[0]-bars[i-1][0]!==86400000)))return null;
  const moves=bars.slice(1).map((r,i)=>100*Math.abs(Math.log(r[4]/bars[i][4])));
  let model=0,naive=0;
  for(let i=moves.length-30;i<moves.length;i++){
    const {knn,base}=forecast(moves,i);
    model+=Math.abs(moves[i]-knn);naive+=Math.abs(moves[i]-base);
  }
  return {...forecast(moves,moves.length),mae:model/30,baseMae:naive/30,show:model<naive*.95};
}
export function explain(market,s,budget,risk){
  const a=market.bars1d[s],q=market.quotes[s],spec=market.specs[s],c=a.at(-1)[4],w=a.slice(-21,-1);
  const signal=c>Math.max(...w.map(r=>r[2]))?'向上突破':c<Math.min(...w.map(r=>r[3]))?'向下突破':'无突破';
  const x=a.slice(-21).map(r=>r[4]),m=x.slice(1).map((v,i)=>Math.log(v/x[i])),mean=avg(m);
  const vol=Math.max(.25,Math.sqrt(m.reduce((z,v)=>z+(v-mean)**2,0)/19*365));
  const amount=Math.max(0,budget)*Math.min(.35,.125/Math.sqrt(6)/vol);
  const min=q.ask*spec.ctVal*(spec.ctMult??1)*spec.minSz;
  const info=!risk?'日线不足':!risk.show?'模型未达误差门槛':
    '次日绝对波动估计 '+risk.knn.toFixed(2)+'%'+(risk.knn>1.5*risk.base?' · 波动偏高':'');
  const score=risk?' · 近30天平均绝对误差 '+risk.mae.toFixed(2)+' / 基准 '+risk.baseMae.toFixed(2)+' 个百分点':'';
  return s.slice(0,3)+' · '+signal+' · 新仓预算 '+amount.toFixed(2)+' / 最小一笔 '+min.toFixed(2)+' USDT'+
    (amount<min?' · 预算不足':'')+' ｜ '+info+score;
}
