import {randomUUID} from 'node:crypto';
import {add,sub,mul,div,floorStep,pos} from './numbers.mjs';
import {cycleLeg,isFresh,makeLeg} from './depth.mjs';
import {conversionOutput} from './orders.mjs';
import {fault,problem} from './exchange.mjs';
import {evaluatePair,evaluateCycle,exitSignal} from './strategy.mjs';

const epsilon=(a,b)=>Math.max(1e-14,Math.max(a,b)*1e-10);
const equal=(a,b)=>Math.abs(a-b)<=epsilon(a,b);
const signed=t=>(t.leg.side==='sell'?1:-1)*t.receipt.cost-t.receipt.feeQuote;
function exposure(t){
  const {leg:l,receipt:r}=t;
  return l.exposure?mul(l.exposure,div(r.qty,l.qty)):r.qty;
}
function balances(tickets) {
  const result={};
  const push=(k,x)=>result[k]=add(result[k]||0,x);
  for(const {leg:l,receipt:r} of tickets)if(r){
    if(l.kind==='spot'){
      push(l.base,l.side==='buy'?r.qty:-r.qty);
      push(l.quote,l.side==='buy'?-r.cost:r.cost);
    }
    if(r.fees.length)for(const f of r.fees)push(f.currency,-f.cost);
    else if(r.estimated)push(l.quote,-r.feeQuote);
  }
  return result;
}
function byVenue(tickets){
  return Object.fromEntries([...new Set(tickets.map(t=>t.leg.venue))].map(v=>[v,balances(tickets.filter(t=>t.leg.venue===v))]));
}
export class Executor{
  constructor({ledger,broker,scope,cfg,books,active=()=>true}){
    this.db=ledger;this.broker=broker;this.scope=scope;this.c=cfg;this.books=books;this.active=active;
    this.busy=false;
    this.protection=null;
    this.cartridgeRisk=null;
  }
  locked(){return this.db.pending(this.scope).length>0}
  create(row,close=null) {
    const job={id:randomUUID(),scope:this.scope,mode:this.c.mode,state:'running',created:Date.now(),
      action:close?'close':['cycle','basket','spot'].includes(row.type)?row.type:'open',
      key:row.key,type:row.type,route:row.route,quote:row.quote,legs:row.legs,
      expected:row.net,expectedBps:row.bps,expectedFunding:row.funding||0,until:row.until,exitBps:this.c.exitBps,
      ...(row.type==='spot'?{replenish:{outbound:row.outbound,back:row.back,rebalance:row.rebalance,afterTransfer:row.afterTransfer}}:{}),
      positionId:close?.id||null,reason:row.reason,accounts:Object.fromEntries(row.legs.map(l=>[l.venue,this.broker.account(l.venue)]))};
    return this.db.tx(()=>{
      if(this.locked())throw problem('存在待核订单，请先查单');
      return this.db.save('jobs',job,true);
    });
  }
  finish(job,state,extra={}) {
    return this.db.save('jobs',{...job,...extra,state,ended:Date.now()});
  }
  review(job,note){return this.finish(job,'review',{note})}
  hedgeCfg(attempt){
    const maxSlip=this.c.hedgeSlipBps??25;
    const slip=Math.min(maxSlip,Math.max(this.c.slipBps||0,1)+(attempt+1)*5);
    return {...this.c,slipBps:slip,minDepthMultiple:1};
  }
  fit(row,now=Date.now()){
    if(!this.c.autoSize)return row;
    const cycle=row.type==='cycle',ratio=this.broker.affordableRatio(row.legs,cycle);
    if(!(ratio>0&&ratio<1))return row;
    const books=this.books(),selected=row.legs.map(l=>books.get(l.id));
    if(!isFresh(selected,this.c,now))return row;
    let fit;
    if(cycle||row.type==='basket'){
      const path=row.legs.map((l,i)=>({b:selected[i],side:l.side,from:l.from,to:l.to}));
      const limit=mul(cycle?this.broker.requirements(row.legs,true)[0].amount:row.notional,ratio);
      fit=evaluateCycle(path,{...this.c,size:limit},now,!cycle);
    }else{
      const limit=mul(row.legs[0].qty,ratio);
      fit=evaluatePair(selected[0],selected[1],this.c,now,limit).find(x=>x.type===row.type);
    }
    return fit&&!this.broker.shortfall(fit.legs,cycle)?{...fit,scaled:true}:row;
  }
  refresh(row,position) {
    const now=Date.now(),books=this.books(),selected=row.legs.map(l=>books.get(l.id));
    if(!isFresh(selected,this.c,now))throw problem('校验账户后盘口已过期，等待新报价');
    let current;
    if(position){
      const exitCfg=row.reason==='紧急停止'?{...this.c,slipBps:Math.max(this.c.slipBps,this.c.hedgeSlipBps??25),minDepthMultiple:1}:this.c;
      const exit=exitSignal(position,books,exitCfg,now,row.reason==='请求平仓'||row.reason==='紧急停止');
      if(!exit?.reason)throw problem('平仓条件已变化，等待下一轮');
      current={...row,...exit};
    }else{
      if(row.type==='cycle'||row.type==='basket'){
        const path=row.legs.map((l,i)=>({b:selected[i],side:l.side,from:l.from,to:l.to}));
        current=evaluateCycle(path,this.c,now,row.type==='basket');
      }else current=evaluatePair(selected[0],selected[1],this.c,now).find(x=>x.type===row.type);
      if(current)current=this.fit(current,now);
      if(!current||current.bps<this.c.minBps)throw problem('校验账户后净边际已低于门槛，未提交');
      if(!this.broker.paper&&current.worstNet!=null&&current.worstNet<=0)throw problem('校验账户后限价最差净额非正，未提交');
      if(current.identity&&!current.identity.ok)throw problem(current.identity.note);
    }
    const err=this.broker.shortfall(current.legs,current.type==='cycle');
    if(err)throw problem(err);
    if(!this.broker.paper)for(const l of current.legs)this.broker.validate(l);
    return current;
  }
  async run(row,close=null,{bypassActive=false}={}){
    if(!close&&row.identity&&!row.identity.ok)throw problem(row.identity.note);
    if(this.busy||this.locked())throw problem('订单处理中或需要核对回执');
    if(!bypassActive&&!this.active())throw problem('运行已暂停');
    this.busy=true;
    let job;
    try{
      if(close){
        if(this.db.get('positions',close.id)?.state!=='open')throw problem('该仓位已被处理');
        for(const [v,k] of Object.entries(close.accounts))if(this.broker.account(v)!==k)throw problem('请用开仓时的 API 连接 '+v);
      }
      await this.broker.preflight(row.legs,{cycle:row.type==='cycle',closing:!!close});
      if(!bypassActive&&!this.active())throw problem('运行已暂停');
      row=this.refresh(row,close);
      job=this.create(row,close);
      this.broker.reserve(job.id,job.legs,job.action==='cycle');
      if(job.action==='cycle')return await this.runCycle(job);
      const results=await Promise.allSettled(job.legs.map((l,i)=>this.broker.place(job,l,i,'trade',this.books().get(l.id),this.c)));
      if(results.some(r=>r.status!=='fulfilled'))return this.review(job,'订单提交中断，请核对所有腿');
      return await this.settle(job,true);
    }catch(e){
      if(job)return this.review(job,fault(e));
      throw e;
    }finally{
      if(job)this.broker.release(job.id);
      this.busy=false;
    }
  }
  async unwindCycle(job,failedIndex,leftoverCoin,leftoverQty){
    const maxRetries=this.c.hedgeRetries??2;
    if(!this.c.trim||!this.c.hedgeMultiLeg||maxRetries<=0||!pos(leftoverQty))return false;
    let coin=leftoverCoin,qty=leftoverQty,idx=this.db.tickets(job.id).length;
    for(let step=failedIndex-1;step>=0;step--){
      const prev=job.legs[step];
      if(prev.to!==coin)return false;
      const revSide=prev.side==='buy'?'sell':'buy';
      let remaining=qty;
      for(let attempt=0;attempt<maxRetries&&pos(remaining);attempt++){
        const b=this.books().get(prev.id);
        if(!isFresh([b],this.c,Date.now()))return false;
        const revLeg=cycleLeg(b,revSide,remaining,this.hedgeCfg(attempt));
        if(!revLeg)break;
        const t=await this.broker.place(job,revLeg,idx++,'trim',b,this.c);
        if(t.state!=='final')return false;
        if(t.receipt.qty>0){
          qty=conversionOutput(t.receipt,revLeg);
          remaining=sub(remaining,revSide==='sell'?t.receipt.qty:t.receipt.cost);
          if(remaining<=Math.max(1e-12,b.step)){coin=prev.from;break;}
        }
      }
      if(coin!==prev.from)return false;
    }
    return coin===job.quote;
  }
  async runCycle(job){
    let available=0;
    for(const [i,plan] of job.legs.entries()){
      const b=this.books().get(plan.id);
      if(!isFresh([b],this.c,Date.now())){
        if(i>0&&await this.unwindCycle(job,i,plan.from,available))return this.settle(job,false);
        return this.review(job,'后续盘口过期，检查中间币余额');
      }
      const l=i===0?plan:cycleLeg(b,plan.side,available,this.c);
      if(!l){
        if(i>0&&await this.unwindCycle(job,i,plan.from,available))return this.settle(job,false);
        return this.review(job,'剩余金额不满足下一笔最低数量，检查中间币余额');
      }
      const t=await this.broker.place(job,l,i,'trade',b,this.c);
      if(t.state!=='final')return this.review(job,'串行换汇有未确认回执，未提交下一笔');
      if(!t.receipt.qty){
        if(i===0)return this.finish(job,'empty',{note:t.receipt.reason||'首笔未成交'});
        if(await this.unwindCycle(job,i,plan.from,available))return this.settle(job,false);
        return this.review(job,'中间一笔未成交，请核对剩余币种');
      }
      available=conversionOutput(t.receipt,l);
    }
    return this.settle(job,false);
  }
  async unwindBasket(job,ts){
    const maxRetries=this.c.hedgeRetries??2;
    if(!this.c.trim||!this.c.hedgeMultiLeg||maxRetries<=0)return false;
    let idx=ts.length,allUnwound=true;
    for(const t of ts.filter(x=>x.role==='trade'&&x.receipt.qty>0)){
      let remaining=t.receipt.qty;
      for(let attempt=0;attempt<maxRetries&&pos(remaining);attempt++){
        const b=this.books().get(t.leg.id);
        if(!isFresh([b],this.c,Date.now())){allUnwound=false;break;}
        const qtyAdj=floorStep(remaining,b.step);
        if(!pos(qtyAdj))break;
        const rev=makeLeg(b,t.leg.side==='buy'?'sell':'buy',qtyAdj,this.hedgeCfg(attempt),true);
        if(!rev){allUnwound=false;break;}
        const res=await this.broker.place(job,{...rev,offset:t.index},idx++,'trim',b,this.c);
        if(res.state!=='final')return false;
        remaining=sub(remaining,res.receipt.qty);
        if(remaining<=Math.max(1e-12,b.step))break;
      }
      if(remaining>Math.max(1e-12,t.leg.step))allUnwound=false;
    }
    return allUnwound;
  }
  async settle(job,allowTrim){
    const ts=this.db.tickets(job.id);
    if(ts.some(t=>t.state!=='final'))return this.review(job,'订单状态未知，先查单，禁止重复提交');
    const tradeTickets=ts.filter(t=>t.role!=='trim');
    const trimTickets=ts.filter(t=>t.role==='trim');
    if(tradeTickets.length<job.legs.length&&job.action!=='cycle')return this.review(job,'批次未全部完成，需核对交易所记录');
    if(ts.some(t=>t.account!==job.accounts[t.leg.venue]))return this.review(job,'账户识别不一致');
    const feesEstimated=ts.some(t=>t.receipt.estimated),delta=balances(ts);
    job={...job,byVenue:byVenue(ts)};
    if(job.action==='basket'){
      if(tradeTickets.length!==3||tradeTickets.some((t,i)=>t.index!==i))return this.review(job,'跨所三角回执序号不符');
      if(tradeTickets.every(t=>!t.receipt.qty))return this.finish(job,'empty',{note:'三笔均未成交',delta});
      if(tradeTickets.some(t=>!equal(t.receipt.qty,t.leg.qty))){
        if(allowTrim&&!trimTickets.length&&this.c.trim&&this.c.hedgeMultiLeg&&(this.c.hedgeRetries??0)>0){
          const ok=await this.unwindBasket(job,ts);
          const after=this.db.tickets(job.id);
          if(after.some(t=>t.state!=='final'))return this.review(job,'跨所三角纠偏回执未知，先查单');
          const afterDelta=balances(after);
          const afterJob={...job,byVenue:byVenue(after)};
          if(ok)return this.finish(afterJob,'trimmed',{net:afterDelta[job.quote]||0,feesEstimated:after.some(t=>t.receipt.estimated),delta:afterDelta,note:'跨所三角部分成交，已反向纠偏'});
          return this.finish(afterJob,'review',{delta:afterDelta,feesEstimated:after.some(t=>t.receipt.estimated),note:'跨所三角部分成交且纠偏未完全平齐，请核对各平台余额'});
        }
        return this.finish(job,'review',{delta,feesEstimated,note:'跨所三角未全部成交，检查各平台实际余额，未自动补单'});
      }
      return this.finish(job,'done',{net:delta[job.quote]||0,feesEstimated,delta,note:'起始币变化，各平台零头与补仓费另计'});
    }
    if(job.action==='cycle'){
      if(trimTickets.length){
        return this.finish(job,'trimmed',{net:delta[job.quote]||0,feesEstimated,delta,note:'换汇中途未成，已反向退回计价币'});
      }
      if(tradeTickets.length<job.legs.length||tradeTickets.some(t=>!t.receipt.qty))return this.review(job,'存在未成交的换汇腿，核对中间币');
      const partial=tradeTickets.slice(1).some(t=>!equal(t.receipt.qty,t.leg.qty));
      return this.finish(job,partial?'review':'done',{net:delta[job.quote]||0,feesEstimated,delta,note:partial?'中途部分成交，检查余额':'计价币变化，零头另列'});
    }
    const [a,b]=tradeTickets;
    if(a.index!==0||b.index!==1)return this.review(job,'订单序号异常');
    let q=[exposure(a),exposure(b)];
    for(const trim of trimTickets){
      if(trim.leg.closeFill)q[trim.leg.offset]=add(q[trim.leg.offset],exposure(trim));
      else q[trim.leg.offset]=sub(q[trim.leg.offset],exposure(trim));
    }
    const maxRetries=this.c.hedgeRetries??1;
    if(!equal(q[0],q[1])){
      if(allowTrim&&this.c.trim&&trimTickets.length<maxRetries&&(job.action!=='close'||this.c.hedgeMultiLeg)){
        const isClose=job.action==='close';
        const offset=isClose?(q[0]<q[1]?0:1):(q[0]>q[1]?0:1);
        const original=tradeTickets[offset].leg,book=this.books().get(original.id);
        const amount=Math.abs(sub(q[0],q[1]));
        if(isFresh([book],this.c,Date.now())){
          const amountAdj=floorStep(amount,book.step);
          const side=isClose?original.side:(original.side==='buy'?'sell':'buy');
          const l=makeLeg(book,side,amountAdj,this.hedgeCfg(trimTickets.length),true);
          if(l&&equal(amount,amountAdj)){
            await this.broker.place(job,{...l,offset,closeFill:isClose},ts.length,'trim',book,this.c);
            return this.settle(job,true);
          }
        }
      }
      return this.review(job,'两腿实际数量不一致 · '+q.join(' / ')+' '+a.leg.base+(trimTickets.length?' (已尝试 '+trimTickets.length+' 次纠偏)':''));
    }
    const qty=Math.min(...q);
    let fees=ts.reduce((n,t)=>add(n,t.receipt.feeQuote),0);
    const netFlow=ts.reduce((n,t)=>add(n,signed(t)),0);
    if(!qty){
      return this.finish(job,trimTickets.length?'trimmed':'empty',{net:netFlow,delta,feesEstimated,note:trimTickets.length?'已反向处理单边成交':tradeTickets.map(t=>t.receipt.reason).filter(Boolean).join(' / ')||'未成交'});
    }
    const note=trimTickets.length?'已反向处理多成交部分':equal(qty,a.leg.exposure||a.leg.qty)?'全部成交':'等量部分成交';
    if(job.action==='spot')return this.finish(job,'done',{qty,net:netFlow,feesEstimated,delta,note});
    if(job.action==='open'){
      const entryBuy=a.receipt.avg,entrySell=b.receipt.avg;
      // Include any one-off loss or gain on the corrective fill in the entry economics.
      fees=sub(mul(sub(entrySell,entryBuy),qty),netFlow);
      const p={id:job.id,parent:job.id,scope:this.scope,key:job.key,state:'open',type:job.type,route:job.route,
        quote:job.quote,opened:job.created,until:job.until,exitBps:job.exitBps,entryBuy,entrySell,entryFees:fees,
        feesEstimated,qty,legs:job.legs,accounts:job.accounts,expectedFunding:job.expectedFunding,
        baseCharge:a.leg.kind==='spot'?Math.max(0,a.receipt.baseFee||(!a.receipt.fees.length?mul(qty,a.leg.fee):0)):0};
      const opened=this.db.tx(()=>{
        this.db.save('positions',p,true);
        return this.finish(job,'opened',{qty,feesEstimated,delta,note});
      });
      if(!this.broker.paper&&this.protection&&this.cartridgeRisk?.nativeStopLoss!==false){
        try{await this.attachNativeStops(p)}catch(e){this.db.log(this.scope,'warn','交易所止损未挂上 · '+fault(e))}
      }
      return opened;
    }
    const p=this.db.get('positions',job.positionId);
    if(!p||p.state!=='open'||qty>p.qty+1e-12)return this.review(job,'持仓记录与平仓数量不符');
    const ratio=div(qty,p.qty);
    const correction=p.baseCharge?sub(mul(mul(p.baseCharge,ratio),p.entryBuy),mul(sub(qty,a.receipt.qty),a.receipt.avg)):0;
    const pnl=add(correction,sub(add(mul(sub(p.entrySell,p.entryBuy),qty),mul(sub(a.receipt.avg,b.receipt.avg),qty)),add(fees,mul(p.entryFees,ratio))));
    const left=equal(qty,p.qty)?0:sub(p.qty,qty);
    return this.db.tx(()=>{
      this.db.save('positions',{...p,qty:left,entryFees:mul(p.entryFees,1-ratio),baseCharge:mul(p.baseCharge||0,1-ratio),paperFunding:mul(p.paperFunding||0,1-ratio),state:left?'open':'closed',lastClose:job.id});
      const paperFunding=this.broker.paper&&p.legs.some(l=>l.kind==='swap')?mul(p.paperFunding||0,ratio):null;
      return this.finish(job,'closed',{qty,net:pnl,paperFunding,missedRates:p.missedRates,feesEstimated:feesEstimated||p.feesEstimated,delta,note:note+' · 资金费单列'});
    });
  }
  async attachNativeStops(position){
    if(!this.protection||this.broker.paper)return [];
    const attached=[];
    const stopLossPct=Number(this.cartridgeRisk?.stopLossPct??2);
    for(const leg of position.legs||[]){
      if(leg.kind==='spot'||leg.venue!=='okx')continue;
      const dir=leg.side==='buy'?1:-1;
      const entryPx=dir===1?position.entryBuy:position.entrySell;
      const instId=String(leg.symbol||'').includes('-')?leg.symbol:String(leg.symbol||'').replace('/','-')+'-SWAP';
      const client=this.protection.client;
      const spec=client?.specFor?.(instId)||{instId,ctVal:leg.unit||1,ctMult:1,lotSz:0.01,minSz:0.01,tickSz:leg.tick||0.1};
      const sz=Math.abs(Number(position.qty||0)/(Number(leg.unit)||1));
      const result=await this.protection.attachStopLoss({
        instId,dir,sz,entryPx,spec,stopLossPct,
      });
      attached.push(result);
    }
    return attached;
  }
  async recheck(id){
    const job=this.db.get('jobs',id);
    if(this.busy||!job||job.scope!==this.scope||!['review','running'].includes(job.state))throw problem('这笔任务当前无需复核');
    if(job.action==='reconcile')throw problem('启动对账差异需人工核对后点接管');
    this.busy=true;
    try{
      for(const t of this.db.tickets(id))if(t.state!=='final')await this.broker.check(t);
      return await this.settle(job,false);
    }finally{this.busy=false}
  }
  handoff(id){
    const job=this.db.get('jobs',id);
    if(this.busy||!job||job.scope!==this.scope||!['review','running'].includes(job.state))throw problem('无法接管该记录');
    return this.db.tx(()=>{
      const p=job.positionId?this.db.get('positions',job.positionId):null;
      if(p?.state==='open')this.db.save('positions',{...p,state:'manual'});
      return this.finish(job,'manual',{note:'用户已接管，系统未代为补单或平仓'});
    });
  }
}
