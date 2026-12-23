import {client,book,normalizeBook,rateInfo,fault,dispose,profiles,problem} from './exchange.mjs';
import {derivatives} from './config.mjs';
import {uid,finite} from './numbers.mjs';
import {demoBooks} from './demo.mjs';
import {accountKind,walletKey,isRateLimitError} from './orders.mjs';
import {scout,liquidPairs,scoutFlags} from './scout.mjs';
import {evaluatePair} from './strategy.mjs';
import {isFresh} from './depth.mjs';
import {canonical,loadAssetDirectory} from './identity.mjs';

export function instruments(ex,c,required=[]){
  const raw=Object.values(ex.markets).filter(m=>m.active!==false);
  const wanted=new Set(c.symbols);
  const include=new Set(required.filter(x=>ex.markets[x]));
  const dates=new Map();
  for(const m of raw) {
    const token=m.base+'/'+m.quote;if(!wanted.has(token)&&!wanted.has(canonical(ex.id,m.base)+'/'+m.quote))continue;
    if(m.spot)include.add(m.symbol);
    else if(derivatives(c)&&m.quote===c.quote&&m.linear&&m.settle===c.quote){
      if(c.mode==='live'&&!profiles[ex.id]?.trade?.includes(m.type))continue;
      if(m.swap)include.add(m.symbol);
      if(m.future&&c.strategies.includes('calendar')&&m.expiry>Date.now()+c.hours*3600000+60000){
        const arr=dates.get(token)||[];arr.push(m);dates.set(token,arr);
      }
    }
  }
  for(const arr of dates.values())for(const m of arr.sort((a,b)=>a.expiry-b.expiry).slice(0,2))include.add(m.symbol);
  return [...include];
}
export class Feed {
  constructor(cfg,{event=()=>{},broker,positions=[],factory=client}={}){
    this.c=cfg;this.clients=new Map();this.streams=new Map();this.books=new Map();this.rates=new Map();this.fees=new Map();
    this.nodes=new Map();this.broker=broker;this.event=event;this.positions=positions;this.factory=factory;
    this.stopped=false;this.timers=new Set();this.seq=0;
    this.extra=[];this.survey=null;this.subscribed=new Set();this.sweepReport=null;this.round=0;
    this.keys={};this.fails=new Map();this.reconnecting=new Set();this.onRecover=null;this.link='up';
    for(const id of cfg.venues)this.nodes.set(id,{id,status:'loading',wanted:0,errors:{},updates:0});
  }
  backoff(id){
    const n=this.fails.get(id)||0;
    this.fails.set(id,n+1);
    return Math.min(60000,1000*2**Math.min(6,n));
  }
  markUp(id){
    const was=this.fails.get(id)||0;
    this.fails.set(id,0);
    const node=this.nodes.get(id);if(node)node.status=this.c.mode==='demo'?'demo':'connected';
    this.link='up';
    if(was>0&&this.onRecover)void this.onRecover(id);
  }
  isNet(e){
    const text=String(e?.code||'')+' '+String(e?.cause?.code||'')+' '+String(e?.message||e||'');
    return /ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|network|fetch failed|socket|disconnected|closed/i.test(text);
  }
  async reconnect(id){
    if(this.stopped||this.c.mode==='demo'||this.reconnecting.has(id))return;
    this.reconnecting.add(id);this.link='down';
    const node=this.nodes.get(id);if(node)node.status='reconnecting';
    try{
      const stream=this.streams.get(id);if(stream){this.streams.delete(id);await dispose(stream)}
      const ex=this.clients.get(id);if(ex){this.clients.delete(id);await dispose(ex)}
      await this.connect(id,this.keys[id]);
      this.markUp(id);
    }catch(e){
      if(node){node.status='error';node.errors.connection=fault(e)}
      this.later(this.backoff(id),()=>this.reconnect(id));
    }finally{this.reconnecting.delete(id)}
  }
  async reconnectAll(){
    if(this.c.mode==='demo')return;
    await Promise.allSettled(this.c.venues.map(id=>this.reconnect(id)));
  }
  later(ms,fn){
    if(this.stopped)return;
    const timer=setTimeout(()=>{this.timers.delete(timer);if(!this.stopped)void fn()},ms);
    this.timers.add(timer);
  }
  async start(keys={}) {
    this.keys=keys||{};
    if(this.c.mode==='demo'){
      const tick=()=>{
        if(this.stopped)return;
        const list=demoBooks(this.c,Date.now(),this.seq++);
        for(const b of list)this.books.set(b.id,b);
        for(const node of this.nodes.values()){
          node.status='demo';node.wanted=list.filter(b=>b.venue===node.id).length;node.updates++;node.last=Date.now();
        }
        this.later(1500,tick);
      };
      tick();return;
    }
    await Promise.allSettled(this.c.venues.map(id=>this.connect(id,keys[id])));
    if(!this.stopped&&this.c.mode!=='demo'&&![...this.nodes.values()].some(n=>n.status==='connected')){
      throw problem('行情未连接');
    }
    if(!this.stopped&&this.c.discover>0&&this.clients.size>=2){
      try{
        const data=await this.discover();
        this.extra=liquidPairs(data,this.c);
        for(const [id,ex] of this.clients){
          const node=this.nodes.get(id);
          if(node.status!=='connected'||this.stopped)continue;
          const ws=this.streams.get(id);
          if(ws)Object.assign(ws,{assetContracts:ex.assetContracts,assetLanes:ex.assetLanes,assetAt:ex.assetAt});
          for(const symbol of instruments(ex,{...this.c,symbols:this.extra,strategies:['spot']})){
            if(!ex.markets?.[symbol]?.spot||ex.market(symbol).active===false||this.books.has(uid(id,symbol)))continue;
            node.wanted++;this.subscribed.add(uid(id,symbol));
            if(this.c.mode==='live')await this.readFee(id,symbol,ex,node);
            if(this.stopped)return;
            if(ws)void this.watch(ws,symbol,node);
            if(this.c.transport!=='ws')void this.pollBook(ex,symbol,node);
          }
        }
        this.event('info','共同盘口 '+data.ranked.length+' 对 · 追加 '+this.extra.length+' 个高成交额现货');
      }catch(e){this.event('warn',fault(e))}
    }
    if(!this.stopped&&this.c.sweep&&this.clients.size>=2&&this.c.strategies.includes('spot'))void this.rotate();
  }
  canFund(a,b){
    if(this.c.mode!=='live')return true;
    return this.nodes.get(a.id)?.account&&this.nodes.get(b.id)?.account&&
      (this.broker.wallets.get(walletKey(a.id,'spot'))?.[this.c.quote]||0)>0&&
      (this.broker.wallets.get(walletKey(b.id,'spot'))?.[b.base]||0)>0;
  }
  async readFee(id,symbol,ex,node){
    const auth=this.broker?.clients.get(id),kind=ex.market(symbol).spot?'spot':'contract';
    if(!this.c.autoFees||!auth?.has.fetchTradingFee||!node.account||
      finite(this.c.fees[id]?.[kind])||this.fees.has(uid(id,symbol)))return;
    try{
      const fee=await auth.fetchTradingFee(symbol);
      if(finite(fee.taker)&&fee.taker>=0&&fee.taker<1&&fee.percentage!==false){
        this.fees.set(uid(id,symbol),+fee.taker);delete node.errors['fee '+symbol];
      }else node.errors['fee '+symbol]='账户费率缺失，使用市场费率';
    }catch(e){
      if(isRateLimitError(e))this.broker?.recordRateLimit(id,e);
      node.errors['fee '+symbol]=fault(e)+'，使用市场费率';
    }
  }
  async rotate(){
    const c=this.c;
    if(this.stopped)return;
    try{
      const report=await this.discover();
      if(this.stopped)return;
      const ranked=report.funded||report.ranked;
      const candidates=ranked.filter(r=>r.match.ok&&r.bps>=c.minBps&&
        !(this.subscribed.has(uid(r.from,r.fromSymbol))&&this.subscribed.has(uid(r.to,r.toSymbol))));
      const n=Math.min(candidates.length,c.sweep),start=(this.round++*n)%(candidates.length||1);
      const selected=Array.from({length:n},(_,i)=>candidates[(i+start)%candidates.length]);
      const result={at:report.at,total:report.ranked.length,eligible:candidates.length,probed:0,valid:0,errors:{...report.errors},symbols:[]};
      this.sweepReport=result;
      for(const [k,b] of this.books)if(b.temporary&&Date.now()-b.at>c.maxAge)this.books.delete(k);
      for(const row of selected){
        if(this.stopped)return;
        result.probed++;
        try{
          const venues=[[row.from,row.fromSymbol],[row.to,row.toSymbol]];
          if(c.mode==='live')await Promise.all(venues.map(([id,s])=>this.readFee(id,s,this.clients.get(id),this.nodes.get(id))));
          if(this.stopped)return;
          const pair=await Promise.all(venues.map(([id,s])=>book(this.clients.get(id),s,c)));
          if(this.stopped)return;
          if(!isFresh(pair,c,Date.now()))continue;
          for(const b of pair){
            if(!this.subscribed.has(b.id))b.temporary=true;
            this.accept(b,this.nodes.get(b.venue));
          }
          result.valid++;result.symbols.push(row.symbol);
        }catch(e){result.errors[row.symbol]=fault(e)}
      }
    }catch(e){this.event('warn','全市场循环复核 · '+fault(e))}
    this.later(20000,()=>this.rotate());
  }
  async discover(){
    if(this.survey&&Date.now()-this.survey.at<15000)return this.survey;
    const filter=this.c.mode==='live'&&this.c.sweep?(a,b)=>this.canFund(a,b):null;
    if(!this.discovering)this.discovering=scout(this.clients,this.c,this.fees,filter).then(s=>{
      for(const r of s.ranked)r.flags=scoutFlags(r);
      this.survey=s;return s;
    }).finally(()=>{this.discovering=null});
    return this.discovering;
  }
  async depthCheck(symbol){
    const row=this.survey?.ranked.find(r=>r.symbol===symbol);
    if(!row)throw problem('请先运行全市场初筛');
    const books=await Promise.all([row.from,row.to].map(async id=>{
      const ex=this.clients.get(id);
      const b=await book(ex,id===row.from?row.fromSymbol:row.toSymbol,this.c);
      if(this.fees.has(b.id)){b.fee=this.fees.get(b.id);b.feeSource='账户';b.trading=b.routable}
      return b;
    }));
    const at=Date.now(),valid=isFresh(books,this.c,at);
    const signal=valid?evaluatePair(...books,{...this.c,strategies:['spot']},at)[0]:null;
    return {at,signal:signal||null,flags:row.flags,reason:signal?'':valid?'深度、数量精度或最小额不足':'盘口过期或两边时差过大'};
  }
  async connect(id,keys){
    const node=this.nodes.get(id),c=this.c,live=c.mode==='live';
    try{
      const ex=this.factory(id,{spotOnly:!derivatives(c)&&!this.positions.length});
      this.clients.set(id,ex);
      await ex.loadMarkets();
      if(this.stopped)return;
      if(c.discover||c.strategies.some(k=>['spot','basket'].includes(k))&&['gate','bitget'].includes(id)){
        try{await loadAssetDirectory(ex)}catch(e){node.errors.directory=fault(e)}
      }
      const saved=this.positions.flatMap(p=>p.legs.filter(l=>l.venue===id).map(l=>l.symbol));
      const symbols=instruments(ex,c,saved);
      node.wanted=symbols.length;node.markets=ex.symbols.length;
      for(const s of symbols)this.subscribed.add(uid(id,s));
      if(!symbols.length)throw problem('没有匹配的市场，请调整交易对');
      if(live){
        const auth=this.factory(id,{keys});
        auth.setMarketsFromExchange(ex);
        this.broker.clients.set(id,auth);
        const kinds=new Set(symbols.map(s=>accountKind(id,ex.market(s).type)));
        node.account=false;
        try{
          await Promise.all([...kinds].map(k=>this.broker.balances(id,k,true)));
          node.account=true;
        }catch(e){node.errors.account=fault(e)}
        await Promise.all(symbols.map(symbol=>this.readFee(id,symbol,ex,node)));
      }
      if(this.stopped)return;
      let ws;
      if(c.transport!=='rest'){
        const stream=this.factory(id,{stream:true});
        if(stream.has.watchOrderBook){
          stream.setMarketsFromExchange(ex);
          Object.assign(stream,{assetContracts:ex.assetContracts,assetLanes:ex.assetLanes,assetAt:ex.assetAt});
          // When markets are shared, this socket never makes the HTTP call that loads the proxy agents.
          if(stream.wssProxy||stream.wsProxy)await stream.loadProxyModules();
          this.streams.set(id,stream);ws=stream;
        }else if(c.transport==='ws')throw problem('平台不支持深度推送，改用自动或 REST');
      }
      node.status='connected';this.fails.set(id,0);
      if(ex.assetAt)this.later(305000,()=>this.refreshAssets(ex,ws,node));
      for(const symbol of symbols){
        if(ex.market(symbol).swap&&ex.has.fetchFundingRate)void this.pollRate(ex,symbol,node);
        if(ws)void this.watch(ws,symbol,node);
        if(c.transport!=='ws')void this.pollBook(ex,symbol,node);
      }
      if(live&&node.account)this.later(20000,()=>this.pollBalances(id,symbols,node));
    }catch(e){
      if(isRateLimitError(e))this.broker?.recordRateLimit(id,e);
      node.status='error';node.errors.connection=fault(e);
      this.link='down';
      this.event('warn',id+' · '+fault(e));
      if(this.isNet(e)||node.status==='error')this.later(this.backoff(id),()=>this.reconnect(id));
    }
  }
  async refreshAssets(ex,ws,node) {
    try{
      await loadAssetDirectory(ex);
      if(ws)Object.assign(ws,{assetContracts:ex.assetContracts,assetLanes:ex.assetLanes,assetAt:ex.assetAt});
      delete node.errors.directory;
    }catch(e){node.errors.directory=fault(e)}
    this.later(305000,()=>this.refreshAssets(ex,ws,node));
  }
  async pollBalances(id,symbols,node){
    try{
      const ex=this.clients.get(id);
      const kinds=new Set(symbols.map(s=>accountKind(id,ex.market(s).type)));
      for(const k of kinds)await this.broker.balances(id,k,true);
      node.account=true;delete node.errors.account;
    }catch(e){
      if(isRateLimitError(e))this.broker?.recordRateLimit(id,e);
      node.errors.account=fault(e);node.account=false;
    }
    this.later(20000,()=>this.pollBalances(id,symbols,node));
  }
  accept(b,node){
    if(this.stopped)return;
    const previous=this.books.get(b.id);
    if(previous&&previous.at>b.at)return;
    if(this.fees.has(b.id)){b.fee=this.fees.get(b.id);b.feeSource='账户';b.trading=b.routable}
    if(this.rates.has(b.id))b.funding=this.rates.get(b.id);
    this.books.set(b.id,b);node.updates++;node.last=b.received;
    delete node.errors['book '+b.symbol];
  }
  async watch(ex,symbol,node,fails=0){
    while(!this.stopped){
      try{
        const raw=await ex.watchOrderBook(symbol);
        if(this.stopped)return;
        const b=normalizeBook(ex,symbol,raw,this.c,Date.now(),'WS');
        this.accept(b,node);fails=0;this.markUp(ex.id);delete node.errors['WS '+symbol];
      }catch(e){
        if(this.stopped)return;
        if(isRateLimitError(e))this.broker?.recordRateLimit(ex.id,e);
        node.errors['WS '+symbol]=fault(e);
        if(++fails>=3&&this.c.transport==='auto')return;
        if(/403|451/.test(fault(e)))return;
        const wait=this.isNet(e)?this.backoff(ex.id):Math.min(60000,3000*2**Math.min(4,fails));
        if(this.isNet(e)&&fails>=2){this.later(wait,()=>this.reconnect(ex.id));return}
        this.later(wait,()=>this.watch(ex,symbol,node,fails));
        return;
      }
    }
  }
  async pollBook(ex,symbol,node){
    const id=uid(ex.id,symbol),old=this.books.get(id);
    const fresh=old?.source==='WS'&&Date.now()-old.at<this.c.maxAge/2;
    let delay=this.c.refresh;
    try{
      if(!fresh){this.accept(await book(ex,symbol,this.c),node);this.markUp(ex.id)}
    }catch(e){
      if(isRateLimitError(e))this.broker?.recordRateLimit(ex.id,e);
      node.errors['book '+symbol]=fault(e);
      if(/403|451/.test(fault(e)))return;
      delay=this.isNet(e)?this.backoff(ex.id):Math.max(delay,12000);
      if(this.isNet(e)&&(this.fails.get(ex.id)||0)>=3){this.later(delay,()=>this.reconnect(ex.id));return}
    }
    this.later(delay,()=>this.pollBook(ex,symbol,node));
  }
  async pollRate(ex,symbol,node){
    const key=uid(ex.id,symbol);let delay=60000;
    try{
      const raw=await ex.fetchFundingRate(symbol),rate=rateInfo(raw);
      if(!rate.interval&&ex.market(symbol).info?.fundingInterval){
        const n=+ex.market(symbol).info.fundingInterval;
        if(n>0&&n<=1440&&ex.id==='bybit')rate.interval=n*60000;
      }
      if(!rate.interval&&ex.has.fetchFundingInterval){
        try{const info=await ex.fetchFundingInterval(symbol);rate.interval=rateInfo({...raw,interval:info.interval}).interval}catch{}
      }
      if(rate.next)delay=Math.min(delay,Math.max(4000,rate.next-Date.now()+1500));
      this.rates.set(key,rate);
      const b=this.books.get(key);if(b)b.funding=rate;
      if(!rate.interval||!rate.next)node.errors['rate '+symbol]='结算间隔或下次时间缺失，跳过相关预测';
      else delete node.errors['rate '+symbol];
    }catch(e){
      if(isRateLimitError(e))this.broker?.recordRateLimit(ex.id,e);
      node.errors['rate '+symbol]=fault(e);if(/403|451/.test(fault(e)))return;
    }
    this.later(delay,()=>this.pollRate(ex,symbol,node));
  }
  snapshot(){
    const now=Date.now();
    return [...this.nodes.values()].map(n=>{
      const bs=[...this.books.values()].filter(b=>b.venue===n.id),fresh=bs.filter(b=>now-b.at<=this.c.maxAge);
      return {...n,wanted:n.wanted+bs.filter(b=>b.temporary).length,available:bs.length,fresh:fresh.length,ws:fresh.filter(b=>b.source==='WS').length};
    });
  }
  async close(){
    this.stopped=true;
    for(const t of this.timers)clearTimeout(t);
    this.timers.clear();
    await Promise.allSettled([...this.clients.values(),...this.streams.values(),...this.broker?.clients.values()||[]].map(dispose));
  }
}
