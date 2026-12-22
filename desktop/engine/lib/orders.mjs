import {randomBytes,createHash,randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import ccxt from 'ccxt';
import {fault,problem,profiles} from './exchange.mjs';
import {add,sub,div,mul,finite,pos,floorStep,ROUND} from './numbers.mjs';
import {walk} from './depth.mjs';

export function tag(id,key){return createHash('sha256').update(id+'\0'+key).digest('hex').slice(0,24)}
export function orderId(id){return ['coinbase','coinbaseexchange','kucoinfutures'].includes(id)?randomUUID():'ad'+randomBytes(id==='kraken'?8:12).toString('hex')}
export function isRateLimitError(e){
  if(!e)return false;
  if(e instanceof ccxt.RateLimitExceeded||e instanceof ccxt.DDoSProtection)return true;
  return /\b(418|429)\b|rate\s*limit|too\s*many\s*requests/i.test(String(e?.message||''));
}
export function paramsFor(l,cid){
  const params={timeInForce:'IOC',clientOrderId:cid};
  if(l.venue==='coinbase')return {timeInForce:'IOC',client_order_id:cid};
  if(l.venue==='bitstamp')return {ioc_order:true,clientOrderId:cid};
  if(l.venue==='phemex')params.timeInForce='ImmediateOrCancel';
  if(l.venue==='okx')params.tdMode=l.kind==='spot'?'cash':'cross';
  if(l.venue==='bybit'&&l.kind!=='spot')params.positionIdx=0;
  if(l.venue==='bitget'&&l.kind!=='spot')params.marginMode='cross';
  if(l.reduceOnly&&l.kind!=='spot')params.reduceOnly=true;
  return params;
}
export function terminal(o){
  return ['canceled','cancelled','closed','expired','rejected'].includes(o?.status)&&finite(o.filled)&&+o.filled>=0;
}
export async function fetchByClient(ex,l,cid,since) {
  if(l.venue==='upbit'){
    const raw=await ex.privateGetOrder({identifier:cid});
    return ex.parseOrder(raw,ex.market(l.symbol));
  }
  if(l.venue==='coinbase'){
    const orders=await ex.fetchOrders(l.symbol,since-60000,100);
    const found=orders.find(r=>r.clientOrderId===cid);
    if(!found)throw problem('Coinbase 订单记录中仍未找到匹配编号');
    return found;
  }
  if(l.venue==='bybit'){
    const m=ex.market(l.symbol);
    const res=await ex.privateGetV5OrderRealtime({category:l.kind==='spot'?'spot':'linear',symbol:m.id,orderLinkId:cid});
    const match=res.result?.list?.find(x=>x.orderLinkId===cid);
    if(!match)throw problem('Bybit 未找到客户订单编号，仍需核对');
    return ex.parseOrder(match,m);
  }
  if(l.venue==='kraken'){
    const rows=await ex.fetchClosedOrders(l.symbol,since-60000);
    const match=rows.find(o=>o.clientOrderId===cid);
    if(!match)throw problem('Kraken 未找到匹配的已结订单');
    return match;
  }
  return ex.fetchOrder(cid,l.symbol,{clientOrderId:cid});
}
export function feesOf(o,l,qty,avg) {
  const entries=(o.fees?.length?o.fees:o.fee?[o.fee]:[]).filter(x=>finite(x?.cost)&&x.currency);
  const fees=entries.map(x=>({cost:+x.cost,currency:x.currency}));
  let feeQuote=0,baseFee=0,estimated=false;
  for(const x of fees){
    if(x.currency===l.quote)feeQuote=add(feeQuote,x.cost);
    else if(x.currency===l.base){baseFee=add(baseFee,x.cost);feeQuote=add(feeQuote,mul(x.cost,avg))}
    else estimated=true;
  }
  if(qty>0&&(!fees.length||estimated)){
    feeQuote=mul(mul(qty,avg),l.fee);estimated=true;
  }
  return {feeQuote,baseFee,estimated,fees};
}
export function receipt(o,l) {
  if(!terminal(o))return null;
  const qty=mul(+o.filled,l.unit);
  const avg=pos(+o.average)?+o.average:qty&&pos(+o.cost)?div(+o.cost,qty):0;
  if(qty>l.qty+Math.max(1e-13,l.step*1e-7)||qty>0&&!pos(avg))return null;
  const fee=feesOf(o,l,qty,avg),cost=mul(qty,avg);
  return {orderId:o.id?String(o.id):null,status:o.status,qty,avg,cost,...fee};
}
export function conversionOutput(r,l) {
  const buy=l.side==='buy',coin=buy?l.base:l.quote,gross=buy?r.qty:r.cost;
  const paid=r.fees.filter(f=>f.currency===coin).reduce((a,b)=>add(a,b.cost),0);
  if(!r.fees.length)return mul(gross,1-l.fee);
  return sub(gross,paid);
}
export function accountKind(id,kind){
  return ['okx','bybit'].includes(id)?'unified':kind==='spot'?'spot':'swap';
}
export const walletKey=(v,k)=>v+'|'+accountKind(v,k);
function balanceParams(id,kind){
  if(kind==='unified')return {};
  if(id==='binance'&&kind==='swap')return {type:'future'};
  if(id==='gate'&&kind==='swap')return {type:'swap',settle:'usdt'};
  return {type:kind};
}
const knownRejection=e=>!/duplicate|already exists|unknown status|execution status unknown/i.test(e?.message||'')&&
  ![ccxt.DuplicateOrderId,ccxt.OrderNotFound].some(Type=>Type&&e instanceof Type)&&
  [ccxt.InvalidOrder,ccxt.InsufficientFunds,ccxt.AuthenticationError,ccxt.PermissionDenied,
  ccxt.InvalidNonce,ccxt.BadSymbol,ccxt.ArgumentsRequired,ccxt.NotSupported].some(Type=>Type&&e instanceof Type);

export class Broker{
  constructor({clients,ledger,scope,paper=false,sleep=wait,balanceTtlMs=2000}){
    this.clients=clients;this.db=ledger;this.scope=scope;this.paper=paper;this.sleep=sleep;
    this.balanceTtlMs=balanceTtlMs;
    this.wallets=new Map();this.stamps=new Map();this.positions=new Map();
    this.reservations=new Map();this.activeReservations=new Map();
    this.rateLimits=new Map();this.latencies=[];
  }
  account(id) {return this.paper?'paper':tag(id,this.clients.get(id)?.apiKey||'')}
  recordRateLimit(venue,e,now=Date.now()){
    const prev=this.rateLimits.get(venue);
    const stale=!prev||now-prev.lastHit>300000;
    const hits=stale?1:prev.hits+1;
    const isBan=/\b418\b/.test(String(e?.message||''));
    const backoff=Math.min(300000,5000*2**Math.min(6,hits-1));
    const entry={venue,hits,lastHit:now,blockedUntil:now+backoff,paused:isBan||hits>=3,lastError:fault(e)};
    this.rateLimits.set(venue,entry);
    return entry;
  }
  venueBlocked(venue,now=Date.now()){
    const entry=this.rateLimits.get(venue);
    if(!entry)return '';
    if(entry.paused)return venue+' 限频熔断，请检查后恢复';
    if(now<entry.blockedUntil)return venue+' 限频退避中';
    return '';
  }
  clearRateLimits(venue=null){
    if(venue)this.rateLimits.delete(venue);
    else this.rateLimits.clear();
  }
  rateLimitSnapshot(now=Date.now()){
    const out={};
    for(const [v,entry] of this.rateLimits){
      out[v]={hits:entry.hits,paused:entry.paused,blockedMs:Math.max(0,entry.blockedUntil-now),lastError:entry.lastError};
    }
    return out;
  }
  recordLatency(venue,ms,role='trade'){
    const val=Math.max(0,Math.round(ms));
    this.latencies.push({at:Date.now(),venue,ms:val,role});
    if(this.latencies.length>200)this.latencies.shift();
    return val;
  }
  latencyStats(){
    if(!this.latencies.length)return {count:0,latest:null,p50:null,p95:null,max:null};
    const sorted=this.latencies.map(x=>x.ms).sort((a,b)=>a-b);
    const pick=p=>sorted[Math.min(sorted.length-1,Math.floor((sorted.length-1)*p))];
    return {count:sorted.length,latest:this.latencies.at(-1).ms,p50:pick(0.5),p95:pick(0.95),max:sorted.at(-1)};
  }
  async balances(id,kind,force=false){
    const key=walletKey(id,kind),type=accountKind(id,kind);
    if(this.paper||(!force&&this.stamps.has(key)&&Date.now()-this.stamps.get(key)<this.balanceTtlMs))return this.wallets.get(key)||{};
    const ex=this.clients.get(id);
    try{
      const b=await ex.fetchBalance(balanceParams(id,type)),available={};
      for(const [k,n] of Object.entries(b.free||{}))if(finite(n))available[k]=+n;
      this.wallets.set(key,available);this.stamps.set(key,Date.now());return available;
    }catch(e){
      if(isRateLimitError(e))this.recordRateLimit(id,e);
      throw e;
    }
  }
  seed(books,settings) {
    if(!this.paper)return;
    for(const b of books){
      const key=walletKey(b.venue,b.kind);
      if(!this.wallets.has(key))this.wallets.set(key,{});
      const w=this.wallets.get(key);
      if(b.quote===settings.quote){
        w[b.quote]??=settings.size*20;
        if(b.kind==='spot')w[b.base]??=settings.size*10/b.asks[0][0];
      }
    }
  }
  available(key,coin){
    const wallet=this.wallets.get(key);
    if(!wallet)return null;
    const raw=wallet[coin]||0;
    const reserved=this.reservations.get(key+'|'+coin)||0;
    return Math.max(0,sub(raw,reserved));
  }
  reserve(id,legs,cycle=false){
    if(this.activeReservations.has(id))return;
    const err=this.shortfall(legs,cycle);
    if(err)throw problem(err);
    const reqs=this.requirements(legs,cycle);
    const entries=[];
    for(const r of reqs){
      const idx=r.key+'|'+r.coin;
      this.reservations.set(idx,add(this.reservations.get(idx)||0,r.amount));
      entries.push({idx,amount:r.amount});
    }
    this.activeReservations.set(id,entries);
  }
  release(id){
    const entries=this.activeReservations.get(id);
    if(!entries)return;
    for(const {idx,amount} of entries){
      const next=sub(this.reservations.get(idx)||0,amount);
      if(next<=1e-12)this.reservations.delete(idx);
      else this.reservations.set(idx,next);
    }
    this.activeReservations.delete(id);
  }
  async verifyPosition(l,closing) {
    if(l.kind==='spot'||this.paper)return;
    const ex=this.clients.get(l.venue);
    try{
      const rows=await ex.fetchPositions([l.symbol]);
      const nonzero=rows.filter(p=>p.symbol===l.symbol&&finite(p.contracts)&&Math.abs(+p.contracts)>0);
      if(!closing&&nonzero.length)throw problem(l.venue+' 已有 '+l.symbol+' 仓位，不能与本次头寸分开');
      if(closing){
        const want=l.side==='sell'?'long':'short';
        const found=nonzero.find(x=>x.side===want);
        if(!found||mul(Math.abs(found.contracts),l.unit)+1e-12<l.qty)throw problem(l.venue+' 待平仓位与账户不符');
      }
    }catch(e){
      if(isRateLimitError(e))this.recordRateLimit(l.venue,e);
      throw e;
    }
  }
  // Aggregate reservations on unified accounts. A fill on the other leg cannot fund this leg.
  requirements(legs,cycle=false){
    const req=new Map();
    for(const l of cycle?legs.slice(0,1):legs){
      if(l.reduceOnly)continue;
      const sellBase=l.kind==='spot'&&l.side==='sell';
      const coin=sellBase?l.base:l.quote,key=walletKey(l.venue,l.kind);
      const feeIn=l.feeSide==='give'||l.feeSide===(sellBase?'base':'quote');
      const amount=sellBase?mul(l.qty,feeIn?1+l.fee:1):mul(l.limitCost,1+(cycle&&!feeIn?0:l.fee));
      const index=key+'|'+coin;
      req.set(index,{key,coin,venue:l.venue,kind:l.kind,amount:add(req.get(index)?.amount||0,amount)});
    }
    return [...req.values()];
  }
  shortfall(legs,cycle=false) {
    for(const r of this.requirements(legs,cycle)){
      const free=this.available(r.key,r.coin);if(free==null)return r.venue+' 余额未读取';
      if(free+1e-12<r.amount)return r.venue+' 缺 '+Number(sub(r.amount,free).toPrecision(7))+' '+r.coin;
    }
    return '';
  }
  affordableRatio(legs,cycle=false) {
    let ratio=1;
    for(const r of this.requirements(legs,cycle)){
      const free=this.available(r.key,r.coin);
      if(!pos(free))return 0;
      if(r.amount>free)ratio=Math.min(ratio,div(free,r.amount));
    }
    return ratio;
  }
  async preflight(legs,{cycle=false,closing=false}={}){
    for(const l of legs){
      const rl=this.venueBlocked(l.venue);
      if(rl)throw problem(rl);
    }
    const wallets=new Map();
    for(const r of this.requirements(legs,cycle))wallets.set(r.key,r);
    await Promise.all([...wallets.values()].map(r=>this.balances(r.venue,r.kind,!this.paper)));
    const err=this.shortfall(legs,cycle);if(err)throw problem(err);
    await Promise.all(legs.map(l=>this.verifyPosition(l,closing)));
    if(!this.paper)for(const l of legs)this.validate(l);
  }
  validate(l){
    const ex=this.clients.get(l.venue);
    if(!ex||!profiles[l.venue]?.trade.includes(l.kind)||!l.trading)throw problem(l.venue+' · '+l.symbol+' 仅扫描');
    if(+ex.amountToPrecision(l.symbol,l.amount)!==l.amount||+ex.priceToPrecision(l.symbol,l.price)!==l.price)
      throw problem(l.venue+' 数量或价格精度已变化');
  }
  async reconcile(venues,ledgerPositions=[]){
    const mismatches=[],errors={};
    if(this.paper)return {ok:true,at:Date.now(),mismatches,errors};
    const expected=new Map();
    for(const p of ledgerPositions){
      for(const l of p.legs){
        if(l.kind==='spot')continue;
        const k=l.venue+'|'+l.symbol;
        const wantSide=l.side==='buy'?'long':'short';
        expected.set(k,{venue:l.venue,symbol:l.symbol,side:wantSide,qty:p.qty,unit:l.unit,positionId:p.id});
      }
    }
    for(const id of venues){
      const ex=this.clients.get(id);
      if(!ex)continue;
      if(ex.has?.fetchOpenOrders){
        try{
          const open=await ex.fetchOpenOrders();
          for(const o of open||[]){
            mismatches.push({venue:id,kind:'open_order',symbol:o.symbol,orderId:o.id,side:o.side,amount:o.amount,note:'交易所存在未结挂单 '+o.symbol+' #'+o.id});
          }
        }catch(e){
          if(isRateLimitError(e))this.recordRateLimit(id,e);
          if(!(e instanceof ccxt.NotSupported))errors[id+' openOrders']=fault(e);
        }
      }
      if(ex.has?.fetchPositions){
        try{
          const rows=await ex.fetchPositions();
          const seen=new Set();
          for(const row of rows||[]){
            if(!finite(row.contracts)||Math.abs(+row.contracts)<=0)continue;
            const k=id+'|'+row.symbol;
            seen.add(k);
            const exp=expected.get(k);
            const m=ex.markets?.[row.symbol];
            const unit=pos(m?.contractSize)?m.contractSize:exp?.unit||1;
            const qty=mul(Math.abs(+row.contracts),unit);
            if(!exp){
              mismatches.push({venue:id,kind:'unexpected_position',symbol:row.symbol,side:row.side,qty,note:'交易所存在账本未记录仓位 '+row.symbol+' '+row.side+' '+qty});
            }else if(exp.side!==row.side||Math.abs(qty-exp.qty)>Math.max(1e-8,exp.qty*1e-4)){
              mismatches.push({venue:id,kind:'position_mismatch',symbol:row.symbol,expected:exp,actual:{side:row.side,qty},note:'交易所仓位与账本不一致 '+row.symbol+' (账本 '+exp.side+' '+exp.qty+', 实际 '+row.side+' '+qty+')'});
            }
          }
          for(const [k,exp] of expected){
            if(exp.venue===id&&!seen.has(k)){
              mismatches.push({venue:id,kind:'missing_position',symbol:exp.symbol,expected:exp,note:'账本有未平仓位但交易所无持仓 '+exp.symbol});
            }
          }
        }catch(e){
          if(isRateLimitError(e))this.recordRateLimit(id,e);
          if(!(e instanceof ccxt.NotSupported))errors[id+' positions']=fault(e);
        }
      }
    }
    return {ok:mismatches.length===0,at:Date.now(),mismatches,errors};
  }
  async cancelAll(venues){
    const canceled=[],errors={};
    if(this.paper)return {canceled,errors};
    for(const id of venues){
      const ex=this.clients.get(id);
      if(!ex)continue;
      try{
        if(ex.has?.cancelAllOrders){
          await ex.cancelAllOrders();
          canceled.push({venue:id,all:true});
        }else if(ex.has?.fetchOpenOrders){
          const open=await ex.fetchOpenOrders();
          for(const o of open||[]){
            try{await ex.cancelOrder(o.id,o.symbol);canceled.push({venue:id,id:o.id,symbol:o.symbol})}
            catch(e){errors[id+' '+o.id]=fault(e)}
          }
        }
      }catch(e){
        if(isRateLimitError(e))this.recordRateLimit(id,e);
        errors[id]=fault(e);
      }
    }
    return {canceled,errors};
  }
  simulate(l,id,book=null,cfg=null){
    const w=this.wallets.get(walletKey(l.venue,l.kind));
    let fillQty=l.qty,fillAvg=l.vwap,status='closed';
    if(cfg?.realisticPaper&&book){
      const buy=l.side==='buy';
      const rawLevels=buy?book.asks:book.bids;
      // Realistic liquidity: 70% of top-of-book available due to queue/race, 100% of deeper levels within limit price.
      const eligible=[];
      let capQty=0;
      for(let i=0;i<rawLevels.length;i++){
        const [p,sz]=rawLevels[i];
        if(buy?p<=l.price+1e-12:p>=l.price-1e-12){
          const avail=i===0?mul(sz,0.7):sz;
          eligible.push([p,avail]);
          capQty=add(capQty,avail);
        }else break;
      }
      const targetQty=floorStep(Math.min(l.qty,capQty),l.step);
      if(!pos(targetQty)){
        return {id:'sim-'+id,status:'canceled',filled:0,average:0,fee:null};
      }
      const walked=walk(eligible,targetQty);
      if(!walked){
        return {id:'sim-'+id,status:'canceled',filled:0,average:0,fee:null};
      }
      fillQty=targetQty;
      const impactBps=Math.max(cfg.slipBps||0,2);
      const rawAvg=mul(walked.vwap,1+(buy?1:-1)*impactBps/ROUND);
      fillAvg=buy?Math.min(l.price,rawAvg):Math.max(l.price,rawAvg);
      if(fillQty+1e-12<l.qty)status='canceled';
    }
    const fillCost=mul(fillQty,fillAvg);
    const inBase=l.feeSide==='base'||l.feeSide==='get'&&l.side==='buy'||l.feeSide==='give'&&l.side==='sell';
    const coin=l.kind==='spot'&&inBase?l.base:l.quote;
    const fee={currency:coin,cost:mul(coin===l.base?fillQty:fillCost,l.fee)};
    if(l.kind==='spot'){
      w[l.base]=add(w[l.base]||0,l.side==='buy'?fillQty:-fillQty);
      w[l.quote]=add(w[l.quote]||0,l.side==='sell'?fillCost:-fillCost);
    } else {
      if(l.reduceOnly){
        const old=this.positions.get(l.id);
        if(old){
          w[l.quote]=add(w[l.quote],mul(fillQty,(fillAvg-old.entry)*(old.side==='buy'?1:-1)+old.entry));
          old.qty=sub(old.qty,fillQty);
          if(old.qty<=0)this.positions.delete(l.id);
        }
      }else{
        w[l.quote]=sub(w[l.quote],fillCost);
        this.positions.set(l.id,{qty:fillQty,entry:fillAvg,side:l.side});
      }
    }
    w[coin]=sub(w[coin]||0,fee.cost);
    return {id:'sim-'+id,status,filled:div(fillQty,l.unit),average:fillAvg,fee};
  }
  async find(ticket){
    const l=ticket.leg,ex=this.clients.get(l.venue),cid=ticket.id;
    if(!ex||this.account(l.venue)!==ticket.account)throw problem('请使用提交订单时的 API 重新连接');
    const params=l.venue==='bybit'?{acknowledged:true}:{};
    try{
      const o=ticket.remote?await ex.fetchOrder(ticket.remote,l.symbol,params):await fetchByClient(ex,l,cid,ticket.created);
      if(ticket.remote&&o.id&&String(o.id)!==ticket.remote)throw problem('平台订单编号不匹配');
      if(o.clientOrderId&&o.clientOrderId!==cid&&o.clientOrderId!=='t-'+cid)throw problem('客户订单编号不匹配');
      if(!ticket.remote&&!o.clientOrderId)throw problem('平台未确认客户订单编号');
      return o;
    }catch(e){
      if(isRateLimitError(e))this.recordRateLimit(l.venue,e);
      throw e;
    }
  }
  saveResult(t,r) {
    const row={...t,state:'final',remote:r.orderId||t.remote,receipt:r,error:null};
    this.db.save('tickets',row);return row;
  }
  async check(t){
    if(t.state==='final'||this.paper)return t;
    try{
      const o=await this.find(t),r=receipt(o,t.leg);
      if(r)return this.saveResult(t,r);
      t.error='订单未终结或缺少成交数据';
    }catch(e){t.error=fault(e)}
    return this.db.save('tickets',{...t,state:'unknown'});
  }
  async place(job,leg,index,role='trade',book=null,cfg=null){
    if(!this.paper)this.validate(leg);
    const id=orderId(leg.venue);
    let t={id,parent:job.id,scope:this.scope,index,leg,role,account:this.account(leg.venue),state:'sent',created:Date.now()};
    this.db.save('tickets',t,true); // Durable intent precedes the only submission.
    const ex=this.clients.get(leg.venue);
    this.stamps.delete(walletKey(leg.venue,leg.kind));
    let o;
    const t0=performance.now();
    try{
      if(this.paper){
        if(cfg?.realisticPaper)await this.sleep(Math.min(200,Math.max(20,cfg.paperLatencyMs??60)));
        o=this.simulate(leg,id,book,cfg);
      }else{
        o=await ex.createOrder(leg.symbol,'limit',leg.side,leg.amount,leg.price,paramsFor(leg,id));
      }
      t.latencyMs=this.recordLatency(leg.venue,performance.now()-t0,role);
    }catch(e){
      t.latencyMs=this.recordLatency(leg.venue,performance.now()-t0,role);
      if(isRateLimitError(e))this.recordRateLimit(leg.venue,e);
      if(knownRejection(e))return this.saveResult(t,{status:'rejected',qty:0,cost:0,avg:0,feeQuote:0,baseFee:0,fees:[],estimated:false,reason:fault(e)});
      t.error=fault(e);
    }
    if(o?.id){t.remote=String(o.id);this.db.save('tickets',t)}
    let r=receipt(o,leg);
    if(r)return this.saveResult(t,r);
    if(this.paper)throw problem('模拟撮合失败');
    // Reads may be repeated. Order submission is never retried.
    for(const ms of [120,450,1100]){
      await this.sleep(ms);
      try{o=await this.find(t);r=receipt(o,leg);if(r)return this.saveResult(t,r)}
      catch(e){t.error=fault(e)}
    }
    if(t.remote&&o?.status==='open'){
      try{await ex.cancelOrder(t.remote,leg.symbol)}catch(e){if(isRateLimitError(e))this.recordRateLimit(leg.venue,e);t.error=fault(e)}
      return this.check(t);
    }
    return this.db.save('tickets',{...t,state:'unknown',error:t.error||'成交状态未知'});
  }
}
