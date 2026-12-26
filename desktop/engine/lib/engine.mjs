import {randomUUID} from 'node:crypto';
import {Broker,tag,walletKey} from './orders.mjs';
import {Executor} from './executor.mjs';
import {Feed} from './feed.mjs';
import {fault,problem} from './exchange.mjs';
import {scan,exitSignal} from './strategy.mjs';
import {isFresh} from './depth.mjs';
import {finite,add,mul} from './numbers.mjs';

export class Engine{
  constructor(db,c,{factory,feedType=Feed}={}){
    this.db=db;this.c=c;this.live=c.mode==='live';
    this.scope=this.live?'live':c.mode+'-'+randomUUID();
    this.broker=new Broker({ledger:db,clients:new Map(),scope:this.scope,paper:!this.live});
    this.feed=new feedType(c,{factory,broker:this.broker,positions:db.positions(this.scope),event:(k,t)=>this.log(k,t)});
    this.exec=new Executor({ledger:db,broker:this.broker,scope:this.scope,cfg:c,books:()=>this.feed.books,
      active:()=>this.running&&!this.stopped});
    this.running=true;this.stopped=false;this.busy=false;this.ready=false;this.cool=new Map();this.retry=new Map();
    this.events=new Map();this.rows=[];this.exits=[];this.history=[];this.closeList=new Set();this.started=Date.now();this.scans=0;
    this.breaker=null;this.reconciliation=null;this.recovering=false;this.link='up';this.staleSince=0;
    this.feed.onRecover=()=>{if(!this.recovering)void this.recover('feed')};
    this.onProtectionReconcile=null;
    this.liveProtection=null;
    this.risk={totalExposureUsd:0,venueExposureUsd:{},dailyRealizedPnl:0,dailyUnrealizedPnl:0,dailyPnl:0,
      breaker:null,latency:this.broker.latencyStats(),rateLimits:{},reconciliation:null};
    for(const j of db.list('jobs',{scope:this.scope,limit:500}))if(j.key&&j.ended)this.cool.set(j.key,Math.max(this.cool.get(j.key)||0,j.ended));
  }
  log(level,text){
    if(this.stopped)return;
    const now=Date.now();
    if(now-(this.events.get(text)||0)<30000)return;
    this.events.set(text,now);this.db.log(this.scope,level,text);
  }
  tripBreaker(reason,now=Date.now()){
    this.running=false;
    this.breaker={reason,at:now};
    this.db.log(this.scope,'warn','风控熔断 · '+reason);
  }
  async start(keys={},tick=true){
    if(this.live){
      for(const p of this.db.positions(this.scope))for(const [v,k] of Object.entries(p.accounts)){
        if(!keys[v]||tag(v,keys[v].apiKey)!==k)throw problem('请保留持仓所属的 '+v+' 账户和原 API');
      }
    }
    this.log('info',({demo:'合成行情 · 模拟撮合',paper:'公开行情 · 模拟撮合',live:'真实账户 · 自动交易'})[this.c.mode]+' 启动');
    this.opening=this.feed.start(keys).then(async()=>{
      if(this.stopped)return;
      if(!this.preview&&!this.labOnly&&this.c.mode!=='demo'){
        const until=Date.now()+10000;
        while(!this.stopped&&!this.feed.books.size&&Date.now()<until)await new Promise(r=>setTimeout(r,120));
        if(!this.feed.books.size)throw problem('行情未就绪');
      }
      await this.reconcileLive('boot');
      if(this.onProtectionReconcile){
        try{await this.onProtectionReconcile('boot')}catch(e){this.log('warn',fault(e))}
      }
      if(!this.stopped)this.ready=true;
    });
    if(tick){
      const step=async()=>{
        if(this.stopped)return;
        try{await this.step()}catch(e){this.log('warn',fault(e))}
        if(!this.stopped)this.timer=setTimeout(step,this.c.mode==='demo'?550:260);
      };
      void step();
    }
    await this.opening;
    return this;
  }
  setRunning(on){
    this.running=on;
    if(on){this.breaker=null;this.broker.clearRateLimits()}
    this.log('info',on?'已恢复自动执行':'已暂停新委托，行情继续，交易所已有仓位保留');
  }
  async close(){
    this.running=false;this.stopped=true;clearTimeout(this.timer);
    while(this.busy||this.exec.busy||this.recovering)await new Promise(r=>setTimeout(r,50));
    await this.feed.close();
  }
  async reconcileLive(reason='recover'){
    if(!this.live)return this.reconciliation;
    for(const job of this.db.pending(this.scope)){
      if(job.action==='reconcile'||this.exec.busy)continue;
      try{await this.exec.recheck(job.id)}catch(e){this.log('warn',fault(e))}
    }
    const rec=await this.broker.reconcile(this.c.venues,this.db.positions(this.scope));
    this.reconciliation=rec;
    if(!rec.ok){
      const summary=rec.mismatches.map(m=>m.note).slice(0,3).join('；');
      const existing=this.db.pending(this.scope).find(j=>j.action==='reconcile');
      if(!existing){
        this.db.save('jobs',{
          id:randomUUID(),scope:this.scope,mode:this.c.mode,state:'review',action:'reconcile',
          type:'reconcile',route:'对账',quote:this.c.quote,legs:[],created:Date.now(),ended:Date.now(),
          mismatches:rec.mismatches,note:reason+' · '+rec.mismatches.length+' · '+summary
        },true);
      }else this.db.save('jobs',{...existing,mismatches:rec.mismatches,note:reason+' · '+rec.mismatches.length+' · '+summary});
    }else{
      for(const job of this.db.pending(this.scope).filter(j=>j.action==='reconcile')){
        this.db.save('jobs',{...job,state:'done',ended:Date.now(),note:reason+' · 对账一致'});
      }
    }
    return rec;
  }
  async recover(reason='recover'){
    if(this.stopped||this.recovering)return {ok:false,busy:true};
    this.recovering=true;this.link='recovering';
    try{
      if(this.c.mode!=='demo')await this.feed.reconnectAll();
      await this.reconcileLive(reason);
      let protection=null;
      if(this.onProtectionReconcile){
        try{protection=await this.onProtectionReconcile(reason)}catch(e){this.log('warn',fault(e))}
      }
      this.link='up';this.staleSince=0;
      return {ok:true,reconciliation:this.reconciliation,protection,reason};
    }catch(e){
      this.link='down';this.log('warn',fault(e));
      return {ok:false,error:fault(e)};
    }finally{this.recovering=false}
  }
  async emergencyStop(){return this.killSwitch()}
  async killSwitch(){
    this.tripBreaker('紧急停止 (Kill Switch)');
    const deadline=Date.now()+5000;
    while(this.exec.busy&&Date.now()<deadline)await new Promise(r=>setTimeout(r,50));
    const cancelRes=await this.broker.cancelAll(this.c.venues);
    const flattened=[],flagged=[];
    const openPositions=this.db.positions(this.scope);
    for(const p of openPositions){
      const aggressiveCfg={...this.c,slipBps:Math.max(this.c.slipBps,this.c.hedgeSlipBps??25),minDepthMultiple:1};
      const sig=exitSignal(p,this.feed.books,aggressiveCfg,Date.now(),true);
      let closed=false;
      if(sig&&!this.exec.locked()&&!this.unavailable(sig.legs,true)){
        try{
          const res=await this.exec.run({...p,...sig,reason:'紧急停止'},p,{bypassActive:true});
          if(res.state==='closed'){flattened.push(p.id);closed=true}
        }catch(e){
          cancelRes.errors['flatten '+p.id]=fault(e);
        }
      }
      if(!closed){
        flagged.push(p.id);
        const alreadyPending=this.db.pending(this.scope).some(j=>j.positionId===p.id);
        if(!alreadyPending){
          this.db.save('jobs',{
            id:randomUUID(),scope:this.scope,mode:this.c.mode,state:'review',action:'close',
            type:p.type,route:p.route,quote:p.quote,legs:p.legs,positionId:p.id,
            created:Date.now(),ended:Date.now(),note:'紧急停止未能自动平仓，请人工核对并处理'
          },true);
        }
      }
    }
    this.db.log(this.scope,'warn','紧急停止完成 · 撤单 '+cancelRes.canceled.length+' · 平仓 '+flattened.length+' · 待核 '+flagged.length);
    return {ok:true,canceled:cancelRes.canceled,flattened,flagged,errors:cancelRes.errors};
  }
  computeRisk(positions,exits,now=Date.now()){
    let totalExposureUsd=0;
    const venueExposureUsd={};
    for(const p of positions){
      const notional=mul(p.qty,p.entryBuy);
      totalExposureUsd=add(totalExposureUsd,notional);
      for(const v of new Set(p.legs.map(l=>l.venue))){
        venueExposureUsd[v]=add(venueExposureUsd[v]||0,notional);
      }
    }
    const dayStart=new Date(now).setHours(0,0,0,0);
    let dailyRealizedPnl=0;
    for(const j of this.db.list('jobs',{scope:this.scope,limit:1000})){
      if(j.ended>=dayStart&&finite(j.net)&&['done','closed','trimmed'].includes(j.state)){
        dailyRealizedPnl=add(dailyRealizedPnl,+j.net);
      }
    }
    let dailyUnrealizedPnl=0;
    for(const e of exits){
      if(finite(e.signal?.mtm))dailyUnrealizedPnl=add(dailyUnrealizedPnl,+e.signal.mtm);
    }
    const dailyPnl=add(dailyRealizedPnl,dailyUnrealizedPnl);
    return {
      totalExposureUsd,venueExposureUsd,dailyRealizedPnl,dailyUnrealizedPnl,dailyPnl,
      breaker:this.breaker,latency:this.broker.latencyStats(),
      rateLimits:this.broker.rateLimitSnapshot(now),reconciliation:this.reconciliation
    };
  }
  unavailable(legs,closing=false) {
    if(this.live)for(const l of legs){
      if(!l.trading)return '仅扫描 · '+l.venue;
      const node=this.feed.nodes.get(l.venue);
      if(!node?.account)return l.venue+' 账户未就绪';
    }
    return '';
  }
  reason(r,active,now,locked,risk=this.risk){
    if(this.breaker)return '风控熔断 · '+this.breaker.reason;
    if(!this.running)return '已暂停';
    if(locked)return '有待核订单';
    if(!this.ready)return '正在连接';
    if(r.identity&&!r.identity.ok)return r.identity.note;
    const bad=this.unavailable(r.legs);if(bad)return bad;
    for(const l of r.legs){
      const rl=this.broker.venueBlocked(l.venue,now);
      if(rl)return rl;
    }
    if(this.live&&r.worstNet!=null&&r.worstNet<=0)return '限价最差净额非正';
    if(r.legs.some(l=>active.has(l.id)))return '已有持仓';
    if(now<(this.retry.get(r.key)||0))return '等待下次检查';
    if(now-(this.cool.get(r.key)||0)<this.c.cooldown*1000)return '同路径间隔';
    if(r.bps<this.c.minBps)return '低于阈值';
    if(this.c.maxTotalExposureUsd>0&&add(risk.totalExposureUsd,r.notional)>this.c.maxTotalExposureUsd+1e-9)return '超过总敞口上限';
    for(const v of new Set(r.legs.map(l=>l.venue))){
      if(this.c.maxVenueExposureUsd>0&&add(risk.venueExposureUsd[v]||0,r.notional)>this.c.maxVenueExposureUsd+1e-9)return v+' 超过单平台敞口上限';
    }
    if(this.c.maxTradeLossUsd>0&&r.worstNet!=null&&r.worstNet<-this.c.maxTradeLossUsd)return '预计最大亏损超限';
    return this.broker.shortfall(r.legs,r.type==='cycle');
  }
  accruePaper(positions,now) {
    if(this.live)return;
    for(const p of positions) {
      const schedule=p.paperRates||{};let changed=false;
      for(const l of p.legs.filter(x=>x.kind==='swap')){
        const b=this.feed.books.get(l.id),rate=b?.funding,prior=schedule[l.id];
        if(prior&&prior.next<=now){
          if(prior.next>=p.opened&&now-prior.next<180000&&prior.next-prior.received<180000&&isFresh([b],this.c,now)){
            const mark=(b.bids[0][0]+b.asks[0][0])/2;
            const cash=mark*p.qty*prior.rate*(l.side==='sell'?1:-1);
            const wallet=this.broker.wallets.get(walletKey(l.venue,l.kind));
            if(wallet)wallet[l.quote]=add(wallet[l.quote]||0,cash);
            p.paperFunding=add(p.paperFunding||0,cash);
            p.paperEvents=(p.paperEvents||0)+1;
          }else p.missedRates=(p.missedRates||0)+1;
          delete schedule[l.id];changed=true;
        }
        if(rate?.next>now&&rate.rate!=null&&(!schedule[l.id]||rate.received-schedule[l.id].received>=30000||schedule[l.id].next!==rate.next)){
          schedule[l.id]={next:rate.next,rate:rate.rate,received:rate.received};changed=true;
        }
      }
      if(changed){p.paperRates=schedule;this.db.save('positions',p)}
    }
  }
  async step(now=Date.now()) {
    if(this.stopped||this.busy||this.exec.busy)return;
    this.busy=true;
    try{
      const c=this.c,books=[...this.feed.books.values()];
      if(!books.length)return;
      this.broker.seed(books,c);
      const positions=this.db.positions(this.scope),locked=this.exec.locked();
      this.accruePaper(positions,now);
      const active=new Set(positions.flatMap(p=>p.legs.map(l=>l.id)));
      this.exits=positions.map(p=>{
        const signal=exitSignal(p,this.feed.books,c,now,this.closeList.has(p.id));
        return {...p,signal};
      });
      this.risk=this.computeRisk(positions,this.exits,now);
      if(this.running&&c.maxDailyLossUsd>0&&this.risk.dailyPnl<=-c.maxDailyLossUsd){
        this.tripBreaker('日内亏损 '+this.risk.dailyPnl.toFixed(2)+' 达到上限 -'+c.maxDailyLossUsd,now);
        this.risk.breaker=this.breaker;
      }
      if(this.running&&this.live&&c.maxOrderLatencyMs>0&&this.risk.latency.count>0&&
        (this.risk.latency.latest>c.maxOrderLatencyMs*2||(this.risk.latency.count>=3&&this.risk.latency.p95>c.maxOrderLatencyMs))){
        this.tripBreaker('委托延迟过高 (latest='+this.risk.latency.latest+'ms, p95='+this.risk.latency.p95+'ms)',now);
        this.risk.breaker=this.breaker;
      }
      if(this.running&&this.live&&c.venues.length&&c.venues.every(v=>this.broker.rateLimits.get(v)?.paused)){
        this.tripBreaker('所有交易平台均触发限频熔断',now);
        this.risk.breaker=this.breaker;
      }
      const t=performance.now();
      this.rows=scan(books,c,now).map(r=>this.exec.fit(r,now)).sort((a,b)=>b.bps-a.bps||b.net-a.net);
      for(const row of this.rows)row.blocked=this.reason(row,active,now,locked,this.risk);
      this.scans++;this.lastScan=now;this.elapsed=Math.round(performance.now()-t);
      if(now-(this.history.at(-1)?.ts||0)>1900&&this.rows.length){
        const top=type=>this.rows.find(r=>type(r))?.bps??null;
        this.history.push({ts:now,spot:top(r=>!r.estimate),carry:top(r=>r.estimate)});
        if(this.history.length>180)this.history.shift();
      }
      const fresh=books.filter(b=>now-b.at<=c.maxAge);
      if(c.mode!=='demo'&&!fresh.length){
        this.link='down';
        if(!this.staleSince)this.staleSince=now;
        if(!this.preview&&now-this.staleSince>4000)void this.recover('stale');
        return;
      }
      this.staleSince=0;if(this.link!=='recovering')this.link=this.feed.link||'up';
      if(this.labOnly||!this.running||locked||!this.ready||this.recovering)return;
      const exit=this.exits.find(p=>p.signal?.reason&&now>=(this.retry.get(p.id)||0)&&!this.unavailable(p.signal.legs,true));
      let row=exit?{...exit,...exit.signal}:this.rows.find(r=>!r.blocked);
      if(!row)return;
      if(!isFresh(row.legs,c,Date.now()))return;
      try{
        const result=await this.exec.run(row,exit);
        this.cool.set(row.key,Date.now());
        if(exit&&result.state==='closed')this.closeList.delete(exit.id);
        this.log(result.state==='review'?'warn':'trade',row.route+' · '+(result.note||result.state));
        if(c.maxTradeLossUsd>0&&finite(result.net)&&result.net<=-c.maxTradeLossUsd){
          this.tripBreaker('单笔亏损 '+result.net.toFixed(2)+' 超过上限 -'+c.maxTradeLossUsd);
        }
        if(result.state==='closed'&&this.live&&exit.legs.some(l=>l.kind==='swap'))await this.syncFunding(result.id);
      }catch(e){
        this.retry.set(exit?.id||row.key,Date.now()+Math.max(3000,c.refresh));
        this.log('warn',row.route+' · '+fault(e));
      }
    }finally{this.busy=false}
  }
  requestClose(id) {
    const p=this.db.get('positions',id);
    if(!this.running||!p||p.scope!==this.scope||p.state!=='open')throw problem('请在运行中选择当前仓位');
    this.closeList.add(id);this.log('info',p.route+' 已请求平仓，等待两边有效深度');
  }
  async syncFunding(id){
    const job=this.db.get('jobs',id),p=job&&this.db.get('positions',job.positionId);
    if(!this.live||!p||job.scope!==this.scope||job.state!=='closed')throw problem('仅能核对当前账户已平仓的资金费');
    if(p.state!=='closed'||Math.abs(p.legs[0].qty-job.qty)>1e-12)return;
    const evidence=[];let total=0;
    for(const l of p.legs.filter(x=>x.kind==='swap')){
      const ex=this.broker.clients.get(l.venue);
      if(!ex?.has.fetchFundingHistory||p.accounts[l.venue]!==this.broker.account(l.venue))return;
      try{
        const all=await ex.fetchFundingHistory(l.symbol,p.opened,100);
        const rows=all.filter(h=>h.symbol===l.symbol&&h.timestamp>=p.opened&&h.timestamp<=job.ended);
        if(!rows.length||all.length>=100||rows.some(h=>h.code!==l.quote||!finite(h.amount)))return;
        for(const h of rows){
          total=add(total,+h.amount);
          evidence.push({venue:l.venue,at:h.timestamp,amount:+h.amount,code:h.code});
        }
      }catch(e){this.log('warn',l.venue+' 暂未获取资金费账单 · '+fault(e));return}
    }
    if(evidence.length)this.db.save('jobs',{...job,fundingActual:total,fundingRows:evidence});
  }
  snapshot() {
    const now=Date.now(),jobs=this.db.list('jobs',{scope:this.scope,limit:40});
    const state={mode:this.c.mode,started:this.started,ready:this.ready,running:this.running,busy:this.exec.busy,
      nodes:this.feed.snapshot(),scans:this.scans,lastScan:this.lastScan,elapsed:this.elapsed,history:this.history,
      rows:this.rows.slice(0,350),routeCount:this.rows.length,above:this.rows.filter(r=>r.bps>=this.c.minBps).length,
      pending:this.db.pending(this.scope),positions:this.exits,closeList:[...this.closeList],jobs,
      events:this.db.list('events',{scope:this.scope,limit:35}),
      wallets:[],books:[],now,extra:this.feed.extra,sweep:this.feed.sweepReport,
      risk:this.computeRisk(this.db.positions(this.scope),this.exits,now),
      link:this.link,recovering:this.recovering};
    for(const b of this.feed.books.values()){
      state.books.push({id:b.id,venue:b.venue,symbol:b.symbol,kind:b.kind,ask:b.asks[0],bid:b.bids[0],at:b.at,ts:b.ts,
        unit:b.unit,source:b.source,fee:b.fee,feeSource:b.feeSource,step:b.step,minCost:b.minCost,min:b.min,funding:b.funding,
        trading:b.trading,stale:!isFresh([b],this.c,now)});
    }
    const tokens=new Set([...this.c.symbols,...this.feed.extra||[]].flatMap(s=>s.split('/')));
    for(const b of this.feed.books.values())tokens.add(b.base);
    for(const [key,coins] of this.broker.wallets)state.wallets.push({key,at:this.broker.stamps.get(key)||now,
      free:Object.fromEntries([...tokens].map(k=>[k,coins[k]??0]))});
    return state;
  }
}
