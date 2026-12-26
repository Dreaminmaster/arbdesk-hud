// Live SWAP orders: persist intent before sending, apply exchange cumulative fills exactly once.
import {randomUUID} from 'node:crypto';
const eps=1e-9;
export function fresh(q,now=Date.now()){
  return q?.bid>0 && q.ask>=q.bid && Number.isFinite(q.ask) && Number.isFinite(q.ts)
    && q.ts<=now+5000 && now-q.ts<=45000;
}
export function intent(body,previous,spec,reason){
  const clOrdId='AD'+randomUUID().replaceAll('-','').slice(0,30);
  return {body:{...body,clOrdId},previous:{qty:previous?.qty||0,avg:previous?.avg||0},
    mult:Number(spec.ctVal)*Number(spec.ctMult??1),reason,created:Date.now(),qty:0,fee:0,realized:0};
}
export function settle(book,id,row){
  const p=book.pending;
  if(!p||!row)throw Error('订单未核实');
  const {instId,side,sz,clOrdId}=p.body;
  if(row.instId!==instId||row.side!==side||!row.ordId||
      (p.ordId&&row.ordId!==p.ordId)||row.clOrdId!==clOrdId||
      (row.sz!=null&&Math.abs(Number(row.sz)-Number(sz))>eps))throw Error('订单标识不匹配');
  const qty=Number(row.accFillSz),avg=Number(row.avgPx),fee=Number(row.fee);
  if(row.accFillSz==null||row.accFillSz===''||!Number.isFinite(qty)||qty<p.qty-eps||qty>Number(sz)+eps||
      (qty>0&&(!(avg>0)||!Number.isFinite(avg)||row.feeCcy!=='USDT'||row.fee==null||row.fee===''||!Number.isFinite(fee))))
    throw Error('缺少有效的累计成交、均价或 USDT 手续费');
  if(!['live','partially_filled','canceled','mmp_canceled','filled'].includes(row.state))throw Error('未知订单状态');
  if(row.state==='filled'&&Math.abs(qty-Number(sz))>eps)throw Error('完成数量不一致');
  p.ordId=row.ordId;
  if(qty>0){
    const old=p.previous,delta=side==='buy'?qty:-qty,next=old.qty+delta;
    const closing=old.qty*delta<0;
    const pnl=closing?Math.sign(old.qty)*Math.min(Math.abs(old.qty),qty)*(avg-old.avg)*p.mult:0;
    const costBasis=closing?old.avg:(Math.abs(old.qty)*old.avg+qty*avg)/Math.abs(next);
    if(Math.abs(next)<eps)delete book.positions[instId];
    else book.positions[instId]={qty:next,dir:Math.sign(next),avg:costBasis};
    book.realizedPnlUsd+=pnl-p.realized+fee-p.fee;
    book.feesUsd=(book.feesUsd||0)-(fee-p.fee);
    Object.assign(p,{qty,realized:pnl,fee});
    const record={ts:Number(row.uTime)||Date.now(),strategyId:id,symbol:instId,qty:delta,px:avg,
      feeUsd:-fee,notional:qty*avg*p.mult,mode:'live',reason:p.reason,ordId:p.ordId,clOrdId,state:row.state};
    const i=book.fills.findIndex(r=>r.clOrdId===clOrdId);
    if(i===-1)book.fills.push(record);else book.fills[i]=record;
  }
  if(['canceled','mmp_canceled','filled'].includes(row.state)){
    if(row.state!=='filled')book.review='订单取消或部分成交，请核对 '+instId+' '+p.ordId;
    delete book.pending;
  }
}
export async function pollOrder(book,id,client,save){
  const p=book.pending;
  if(!p)return;
  const q={instId:p.body.instId,clOrdId:p.body.clOrdId};
  const raw=client.transport?.fetchOrder?await client.transport.fetchOrder(q):
    await client.exchange?.privateGetTradeOrder(q);
  if(raw?.code!=null&&String(raw.code)!=='0')throw Error('委托查询失败，请核对交易所');
  const row=raw?.data?.[0]??raw;
  settle(book,id,row);save();
  return row;
}
export function validSize(value,spec){
  const lot=Number(spec?.lotSz),min=Number(spec?.minSz);
  return Number.isFinite(value)&&value>0&&lot>0&&min>0&&value>=min-eps&&
    Math.abs(value/lot-Math.round(value/lot))<1e-7&&spec.ctVal>0&&(spec.ctMult??1)>0;
}
export function roundDown(qty,spec){
  const lot=Number(spec?.lotSz);
  if(!(lot>0)||!(Number(spec.minSz)>0)||!Number.isFinite(qty))throw Error('缺少正确合约规格或数量');
  const n=Number((Math.floor(Math.abs(qty)/lot+1e-9)*lot).toFixed(12));
  return n>=Number(spec.minSz)-eps?Math.sign(qty)*n:0;
}
