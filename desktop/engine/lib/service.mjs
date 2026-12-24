import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {readFileSync,existsSync} from 'node:fs';
import {extname,join,normalize,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {Engine} from './engine.mjs';
import {config,credentials,defaults,strategies} from './config.mjs';
import {catalog,fault,library,problem} from './exchange.mjs';
import {canRemember,seal,unseal} from './vault.mjs';
import {chainQuote} from './chain.mjs';
import {parity} from './parity.mjs';
import {sample} from './sample.mjs';
import {carryBacktest} from './carry.mjs';
import {desktopStatus,loadDesktopSettings,openDataDir,saveDesktopSettings,applyProxyEnv} from './desktop.mjs';
import {createTelemetryPusher} from './telemetry.mjs';
import {buildPnlHistory} from './history.mjs';
import {loadCandles,normalizeSymbol} from './candles.mjs';
import {ensureDataDir,ensureStrategiesDir,resolveDataDir} from './paths.mjs';
import {V2PaperRuntime} from './v2-paper-runtime.mjs';
import {CartridgeManager} from './cartridges.mjs';
import {CartridgeRuntime,v2ParamsFromCartridges} from './cartridge-runtime.mjs';
import {computeAccountEquity} from './allocator.mjs';
import {LiveProtectionSession,localPositionsFromLedger} from './live-protection.mjs';
import {OkxLiveClient} from './okx-live-client.mjs';

const code=()=>randomBytes(24).toString('base64url');
const mime={
  '.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml',
  '.png':'image/png','.csv':'text/csv','.txt':'text/plain','.json':'application/json',
  '.ico':'image/x-icon','.woff2':'font/woff2',
};
const staticAlias={
  '/':'index.html',
  '/index.html':'index.html',
  '/app.js':'app.js',
  '/styles.css':'styles.css',
  '/style.css':'styles.css',
  '/mark.svg':'mark.svg',
};

function uiRoot(){
  if(process.env.ARBDESK_UI_DIR)return resolve(process.env.ARBDESK_UI_DIR);
  return fileURLToPath(new URL('../../ui/',import.meta.url));
}

function safeUiFile(root,name){
  const target=resolve(root,normalize(name).replace(/^(\.\.(\/|\\|$))+/,''));
  if(!target.startsWith(resolve(root)+sep)&&target!==resolve(root))return null;
  return target;
}

async function body(req){
  if(!String(req.headers['content-type']).startsWith('application/json'))throw problem('请求类型无效');
  let n=0;const chunks=[];
  for await(const chunk of req){n+=chunk.length;if(n>256000)throw problem('请求过大');chunks.push(chunk)}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8')||'{}')}catch{throw problem('请检查请求格式')}
}

export function asCsv(jobs){
  const header=['UTC','批次','模式','策略','动作','路径','状态','数量','计价币','入场预估','成交价差减交易费','手续费含估计','资金费已核对','模拟资金费','备注','逐平台现货及费用变化','补币通道','回流通道','下单前按转账费用试算'];
  const safe=v=>{
    let s=v==null?'':String(v);
    if(typeof v==='string'&&/^\s*[=+\-@]/.test(s))s="'"+s;
    return '"'+s.replaceAll('"','""')+'"';
  };
  return '\uFEFF'+[header,...jobs.map(j=>[new Date(j.created).toISOString(),j.id,j.mode,j.type,j.action,j.route,j.state,j.qty,j.quote,j.expected,j.net,j.feesEstimated,j.fundingActual,j.paperFunding,j.note,
    j.byVenue?JSON.stringify(j.byVenue):'',j.replenish?.outbound?.note,j.replenish?.back?.note,j.replenish?.afterTransfer])].map(row=>row.map(safe).join(',')).join('\r\n');
}

export class Desk {
  constructor(db,{make=(db,c)=>new Engine(db,c),disableAutostart=false}={}){
    this.db=db;this.make=make;this.token=code();this.keys={};this.notice='';this.disableAutostart=disableAutostart;
    this.telemetryToken=String(process.env.TELEMETRY_WRITE_TOKEN||'').trim();
    this.desktop=loadDesktopSettings(db);
    applyProxyEnv(this.desktop);
    if(process.env.TELEMETRY_URL)this.desktop.telemetryUrl=process.env.TELEMETRY_URL;
    if(process.env.TELEMETRY_WRITE_TOKEN)this.desktop.telemetryEnabled=true;
    this.pusher=createTelemetryPusher({
      getDesk:()=>this,
      getConfig:()=>({
        telemetryEnabled:!!this.desktop.telemetryEnabled,
        telemetryUrl:this.desktop.telemetryUrl,
        telemetryToken:this.telemetryToken,
      }),
      log:(level,text)=>this.engine?.log?.(level,text),
    });
    this.server=createServer((req,res)=>void this.route(req,res));
    this.server.requestTimeout=20000;this.server.headersTimeout=10000;this.server.keepAliveTimeout=2000;
    this.v2Paper=null;
    this.cartridges=null;
    this.cartridgeRuntime=null;
    this.liveProtection=new LiveProtectionSession();
    this.mockOkxTransport=null;
  }
  v2Status(){
    return this.v2Paper?this.v2Paper.status():null;
  }
  pnlPayload(tf='1h'){
    const v2=this.v2Status();
    if(this.engine?.c?.mode==='paper'&&v2?.ready&&Array.isArray(v2.equityHistory)&&v2.equityHistory.length){
      return this.v2Paper.pnl(tf);
    }
    const snap=this.engine.snapshot();
    const jobs=this.db.list('jobs',{scope:this.engine.scope,limit:-1});
    const positions=this.db.list('positions',{scope:this.engine.scope,limit:-1});
    const history=buildPnlHistory({
      jobs,positions,snap,tf,
      started:this.engine.started,quote:this.engine.c.quote,
    });
    if(this.engine?.c?.mode==='paper'){
      return {
        ...history,
        equityHistory:v2?.equityHistory||[],
        pnlCandles:v2?.pnlCandles||[],
        sleeves:v2?.sleeves||null,
        pairs:v2?.pairs||{},
        bBreakouts:v2?.bBreakouts||[],
        liveSpreadsBps:v2?.liveSpreadsBps||null,
      };
    }
    return history;
  }
  cartridgePayload(){
    if(this.cartridgeRuntime)return this.cartridgeRuntime.listWithRuntime();
    if(this.cartridges)return this.cartridges.list().map((cart)=>({...cart,runtime:null}));
    return [];
  }
  cartridgeEquityUsd(){
    let sum=0;
    for(const book of this.cartridgeRuntime?.books?.values?.()||[]){
      sum+=Number(book?.equityUsd||0);
    }
    return sum;
  }
  liveCartridgeGrossUsd(){
    let sum=0;
    for(const book of this.cartridgeRuntime?.books?.values?.()||[]){
      sum+=Number(book?.grossUsd||0);
    }
    return sum;
  }
  accountEquityUsd(){
    const snap=this.engine?.snapshot?.()||{};
    const v2=this.v2Status();
    const paperEquity=Number(v2?.blended?.equity??v2?.capital);
    return computeAccountEquity({
      mode:this.engine?.c?.mode||'paper',
      wallets:snap.wallets||[],
      quote:this.engine?.c?.quote||'USDT',
      totalExposureUsd:Number(snap.risk?.totalExposureUsd||0),
      liveGrossUsd:this.liveCartridgeGrossUsd(),
      paperEquityUsd:Number.isFinite(paperEquity)?paperEquity:null,
      cartridgeEquityUsd:this.cartridgeEquityUsd(),
      fallbackUsd:this.cartridges?.totalAllocationUsd?.({enabledOnly:true})||0,
    });
  }
  allocatorSummary(){
    if(this.cartridgeRuntime)return this.cartridgeRuntime.allocatorSummary();
    const settings=this.cartridges?.allocatorSettings?.()||{reserveBufferPct:5,idleCapitalSharing:true,drawdownThrottle:true};
    const accountEquityUsd=this.accountEquityUsd();
    const reserveBufferUsd=accountEquityUsd*(Number(settings.reserveBufferPct)||0)/100;
    const deployableEquityUsd=Math.max(0,accountEquityUsd-reserveBufferUsd);
    return {
      accountEquityUsd,
      reserveBufferUsd,
      deployableEquityUsd,
      allocatedUsd:0,
      idleUsd:deployableEquityUsd,
      reserveBufferPct:settings.reserveBufferPct,
      idleCapitalSharing:settings.idleCapitalSharing,
      drawdownThrottle:settings.drawdownThrottle,
    };
  }
  strategiesPayload(){
    const dataDir=ensureDataDir(resolveDataDir());
    const cartridges=this.cartridgePayload();
    return {
      strategiesDir:this.cartridges?.dir||ensureStrategiesDir(dataDir),
      totalAllocationUsd:cartridges.filter((c)=>c.enabled).reduce((n,c)=>n+Number(c.allocationUsd||0),0),
      allocator:this.allocatorSummary(),
      cartridges,
    };
  }
  liveOkxClient(){
    if(this.mockOkxTransport)return new OkxLiveClient({transport:this.mockOkxTransport});
    const ex=this.engine?.feed?.clients?.get('okx')||this.engine?.broker?.clients?.get('okx');
    if(ex?.apiKey)return new OkxLiveClient({exchange:ex});
    return null;
  }
  bindEngineProtection(){
    if(!this.engine)return;
    const funding=this.cartridges?.exists('v1-funding-arb')?this.cartridges.get('v1-funding-arb'):null;
    this.engine.liveProtection=this.liveProtection;
    this.engine.onProtectionReconcile=async(reason)=>this.reconcileProtection(reason);
    this.engine.exec.protection=this.liveProtection;
    this.engine.exec.cartridgeRisk=funding?.risk||{nativeStopLoss:true,stopLossPct:2};
    const client=this.liveOkxClient();
    if(client)this.liveProtection.setClient(client);
  }
  async reconcileProtection(reason='manual'){
    const client=this.liveOkxClient();
    if(client)this.liveProtection.setClient(client);
    if(this.cartridgeRuntime){
      const result=await this.cartridgeRuntime.reconcile(reason);
      return result;
    }
    if(!this.engine?.live)return {ok:true,skipped:true,reason};
    const local=localPositionsFromLedger(this.engine.db.positions(this.engine.scope));
    this.liveProtection.rememberLocal(local);
    return this.liveProtection.reconcile({localPositions:local});
  }
  async ensureCartridges(){
    const dataDir=ensureDataDir(resolveDataDir());
    ensureStrategiesDir(dataDir);
    const liveMode=this.engine?.c?.mode==='live';
    if(!this.cartridges){
      this.cartridges=new CartridgeManager({
        dataDir,
        liveMode,
        onChange:(cart)=>this.hotApplyCartridge(cart),
      });
    }else{
      this.cartridges.liveMode=liveMode;
      this.cartridges.seed(liveMode);
    }
    if(!this.cartridgeRuntime){
      this.cartridgeRuntime=new CartridgeRuntime({
        dataDir,
        manager:this.cartridges,
        protection:this.liveProtection,
        getMarket:()=>this.v2Paper?.market?.()||{quotes:{},bars4h:{},bars1d:{},specs:{}},
        getV2:()=>this.v2Status(),
        getV1Positions:()=>this.engine?.db?.positions(this.engine.scope)||[],
        getEngineMode:()=>this.engine?.c?.mode||'paper',
        getLiveClient:()=>this.liveOkxClient(),
        getAccountEquity:()=>this.accountEquityUsd(),
        getAllocatorSettings:()=>this.cartridges?.allocatorSettings?.(),
      });
      await this.cartridgeRuntime.start();
    }
    this.v2Paper?.applyCartridgeParams(v2ParamsFromCartridges(this.cartridges.list()));
    this.bindEngineProtection();
  }
  hotApplyCartridge(cart){
    this.cartridgeRuntime?.hotApply(cart);
    this.v2Paper?.applyCartridgeParams(v2ParamsFromCartridges(this.cartridges?.list()||[]));
    this.bindEngineProtection();
  }
  statePayload(){
    const snap=this.engine.snapshot();
    const v2=this.v2Status();
    snap.v2=v2;
    snap.cartridges=this.cartridgePayload();
    snap.allocator=this.allocatorSummary();
    if(this.engine?.c?.mode==='paper'&&v2?.ready&&v2.blended){
      snap.risk={
        ...snap.risk,
        dailyPnl:v2.blended.pnlUsd,
        dailyUnrealizedPnl:v2.blended.pnlUsd,
        totalExposureUsd:v2.blended.grossUsd,
      };
    }
    return snap;
  }
  async syncV2Paper(){
    if(!this.v2Paper){
      this.v2Paper=new V2PaperRuntime({dataDir:ensureDataDir(resolveDataDir())});
      await this.v2Paper.start();
    }
    this.v2Paper.setRunning(true);
    await this.ensureCartridges();
  }
  async boot(){
    const last=this.db.preference('last');
    let cfg=defaults,keys={};
    if(last&&!this.disableAutostart){
      try{
        if(last.mode==='live'){
          const vault=this.db.preference('vault');
          if(vault){keys=unseal(vault);cfg=last}
        }else cfg=last;
      }catch(e){this.notice=fault(e)}
    }
    try{await this.replace(config(cfg),credentials(cfg,keys))}
    catch(e){
      this.notice='';
      await this.replace(config({...defaults,mode:'demo'}),{});
    }
    this.pusher.start();
  }
  async replace(cfg,keys){
    if(this.engine?.busy||this.engine?.exec.busy)throw problem('当前一笔交易正在核对，请稍后切换');
    const next=this.make(this.db,cfg);
    const old=this.engine;
    if(old?.live&&cfg.mode!=='live'&&old.running&&(old.db.positions('live').length||old.exec.locked()))throw problem('实盘仍有持仓或待核记录。如要停止管理，请先暂停');
    if(old)old.running=false;
    try{await next.start(keys)}
    catch(e){await next.close();if(old&&!old.stopped){old.running=false;this.notice='更换账户未完成，当前已暂停。'}throw e}
    if(old)await old.close();
    this.engine=next;this.keys=keys;
    await this.syncV2Paper();
  }
  meta(){
    const lastLive=this.db.preference('lastLive');
    return {cfg:this.engine.c,defaults,strategies,library,venues:catalog(),notice:this.notice,canRemember,
      connected:Object.keys(this.keys),remember:!!this.db.preference('vault'),auto:!!this.db.preference('auto'),
      lastLive,liveOpen:this.db.positions('live').length,livePending:this.db.pending('live').length,
      desktop:desktopStatus(this.db,{telemetry:this.pusher.state,hasTelemetryToken:!!this.telemetryToken}),
      v2:this.v2Status(),
      cartridges:this.cartridgePayload(),
      allocator:this.allocatorSummary()};
  }
  desktopInfo(){
    return desktopStatus(this.db,{telemetry:this.pusher.state,hasTelemetryToken:!!this.telemetryToken});
  }
  async command(path,d) {
    const e=this.engine;
    if(path==='/api/start'){
      const cfg=config(d.cfg);
      const incoming={};
      const vault=cfg.mode==='live'&&d.useSaved===true?this.db.preference('vault'):null;
      const saved=vault?unseal(vault):{};
      for(const v of cfg.venues){
        const row=d.keys?.[v];
        incoming[v]=row&&Object.values(row).some(Boolean)?row:this.keys[v]||saved[v];
      }
      const keys=credentials(cfg,incoming);
      const save=cfg.mode==='live'&&d.remember===true;
      const payload=save?seal(keys):null;
      await this.replace(cfg,keys);
      this.db.tx(()=>{
        this.db.preference('last',cfg);
        if(cfg.mode==='live')this.db.preference('lastLive',cfg);
        this.db.preference('vault',payload);this.db.preference('auto',save);
      });
      this.notice='';return this.meta();
    }
    if(path==='/api/kill'||path==='/api/emergency-stop'){
      if(e.live)this.db.preference('auto',false);
      this.v2Paper?.setRunning(false);
      return await e.killSwitch();
    }
    if(path==='/api/pause'||path==='/api/resume'){
      e.setRunning(path==='/api/resume');
      this.v2Paper?.setRunning(true);
      if(e.live)this.db.preference('auto',!!this.db.preference('vault')&&e.running);
    }else if(path==='/api/close'){e.requestClose(d.id)}
    else if(path==='/api/check'){await e.exec.recheck(d.id)}
    else if(path==='/api/hand'){
      if(d.confirm!==d.id)throw problem('请确认手动接管的记录');
      e.exec.handoff(d.id);
    }else if(path==='/api/funding'){await e.syncFunding(d.id)}
    else if(path==='/api/recover'){
      const recovered=await e.recover('manual');
      const protection=recovered?.protection||await this.reconcileProtection('recover');
      return {...recovered,protection};
    }
    else if(path==='/api/forget'){
      if(e.live&&e.exec.busy)throw problem('请等待本笔成交核对完毕');
      this.db.tx(()=>{this.db.preference('vault',null);this.db.preference('auto',false)});
      if(e.live){e.setRunning(false);await this.replace(config(),{})}
      this.keys={};return this.meta();
    }else if(path==='/api/desktop/settings'){
      this.desktop=saveDesktopSettings(this.db,d);
      if(typeof d.telemetryToken==='string')this.telemetryToken=d.telemetryToken.trim();
      if(d.telemetryEnabled===true&&!this.telemetryToken)throw problem('请填写看板写入令牌');
      return this.desktopInfo();
    }else if(path==='/api/desktop/open'){
      return openDataDir(resolveDataDir(),d||{});
    }else if(path==='/api/strategies/update'){
      const id=d.id||d.cartridge?.id;
      const patch=d.patch&&typeof d.patch==='object'?d.patch:d;
      const saved=this.cartridges.update(id,patch);
      this.hotApplyCartridge(saved);
      return {ok:true,cartridge:{...saved,runtime:this.cartridgeRuntime?.runtime.get(saved.id)||null}};
    }else if(path==='/api/strategies/import'){
      const saved=this.cartridges.importCartridge(d);
      return {ok:true,cartridge:saved};
    }else if(path==='/api/strategies/clone'){
      const saved=this.cartridges.clone(d.id,{newId:d.newId,name:d.name});
      return {ok:true,cartridge:saved};
    }else if(path==='/api/strategies/delete'){
      return this.cartridges.remove(d.id);
    }else if(path==='/api/strategies/reset'){
      const saved=this.cartridges.reset(d.id);
      this.hotApplyCartridge(saved);
      return {ok:true,cartridge:saved};
    }else if(path==='/api/strategies/allocator'){
      const saved=this.cartridges.updateAllocatorSettings(d||{});
      if(this.cartridgeRuntime)this.cartridgeRuntime.lastAllocator=null;
      return {ok:true,allocator:this.allocatorSummary(),settings:saved};
    }else throw problem('请求不存在');
    return {ok:true};
  }
  serveUi(path){
    const root=uiRoot();
    const alias=staticAlias[path];
    const rel=alias||path.replace(/^\//,'');
    if(!rel||rel.includes('..'))return null;
    const file=safeUiFile(root,rel);
    if(!file||!existsSync(file))return null;
    const ext=extname(file).toLowerCase();
    const type=mime[ext];
    if(!type)return null;
    const raw=readFileSync(file);
    if(path==='/'||path==='/index.html'){
      return {status:200,type,body:raw.toString('utf8').replaceAll('__SESSION__',this.token)};
    }
    return {status:200,type,body:raw};
  }
  async route(req,res){
    const send=(status,data,type='application/json')=>{
      if(res.writableEnded)return;
      const payload=type==='application/json'?JSON.stringify(data):data;
      res.writeHead(status,{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store',
        'Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Cross-Origin-Resource-Policy':'same-origin'});
      res.end(payload);
    };
    try{
      const origin='http://127.0.0.1:'+this.server.address().port;
      if(req.headers.host!==origin.slice(7)||req.headers.origin&&req.headers.origin!==origin||req.headers['sec-fetch-site']==='cross-site')return send(403,{error:'仅允许本机同源访问'});
      const url=new URL(req.url,origin),path=url.pathname;
      if(!this.engine)return send(503,{error:'正在启动'});
      if(req.method==='GET'){
        const ui=this.serveUi(path);
        if(ui)return send(ui.status,ui.body,ui.type);
      }
      if(req.headers['x-arbdesk']!==this.token)return send(403,{error:'请刷新本机页面'});
      const e=this.engine;
      if(req.method==='GET'){
        if(path==='/api/meta')return send(200,this.meta());
        if(path==='/api/desktop')return send(200,this.desktopInfo());
        if(path==='/api/strategies')return send(200,this.strategiesPayload());
        if(path==='/api/strategies/export'){
          const id=url.searchParams.get('id');
          if(!id)throw problem('请提供策略 ID');
          return send(200,this.cartridges.exportCartridge(id));
        }
        if(path==='/api/sample')return send(200,sample());
        if(path==='/api/depth'){
          const b=e.feed.books.get(url.searchParams.get('id'));
          if(!b)throw problem('盘口已切换，等待新行情');
          return send(200,{id:b.id,venue:b.venue,symbol:b.symbol,kind:b.kind,at:b.at,ts:b.ts,source:b.source,unit:b.unit,
            step:b.step,tick:b.tick,fee:b.fee,feeSource:b.feeSource,funding:b.funding,asks:b.asks.slice(0,25),bids:b.bids.slice(0,25)});
        }
        if(path==='/api/state')return send(200,this.statePayload());
        if(path==='/api/pnl'||path==='/api/pnl-history'){
          return send(200,this.pnlPayload(url.searchParams.get('tf')||'1h'));
        }
        if(path==='/api/candles'){
          const symbol=normalizeSymbol(url.searchParams.get('symbol')||e.c.symbols?.[0]||'BTC/USDT');
          if(!symbol)throw problem('请提供交易对');
          return send(200,await loadCandles(e.feed,{
            symbol,tf:url.searchParams.get('tf')||'15m',limit:url.searchParams.get('limit')||120,
          }));
        }
        if(path==='/api/orders'){
          const id=url.searchParams.get('id'),job=id&&this.db.get('jobs',id);
          if(job&&job.scope===e.scope)return send(200,{job,tickets:this.db.tickets(id)});
        }
        if(path==='/api/csv')return send(200,asCsv(this.db.list('jobs',{scope:e.scope,limit:-1})),'text/csv');
        if(path==='/api/pairs'){
          const ex=e.feed.clients.get(url.searchParams.get('id'));
          const q=String(url.searchParams.get('q')||'').toUpperCase();
          const markets=Object.values(ex?.markets||{}).filter(m=>m.active!==false&&m.spot&&m.symbol.includes(q)).map(m=>m.symbol);
          return send(200,{markets:markets.slice(0,100),count:markets.length});
        }
        return send(404,{error:'找不到记录'});
      }
      if(req.method!=='POST'||req.headers.origin!==origin)return send(403,{error:'操作来源无效'});
      const d=await body(req);
      if(path==='/api/carry')return send(200,carryBacktest(d));
      if(path==='/api/chain')return send(200,await chainQuote(d,undefined,e.feed));
      if(path==='/api/parity')return send(200,await parity(d));
      if(path==='/api/scout')return send(200,await e.feed.discover());
      if(path==='/api/depth-check')return send(200,await e.feed.depthCheck(d.symbol));
      if(this.changing)return send(409,{error:'另一项操作正在完成，请稍后再试'});
      this.changing=true;
      try{return send(200,await this.command(path,d))}finally{this.changing=false}
    }catch(e){return send(400,{error:fault(e)})}
  }
  async listen(port) {
    await new Promise((resolve,reject)=>{
      this.server.once('error',reject);this.server.listen(port,'127.0.0.1',resolve);
    });
    await this.boot();
    return 'http://127.0.0.1:'+this.server.address().port;
  }
  async close(){
    this.pusher.stop();
    this.server.closeAllConnections();
    if(this.server.listening)await new Promise(r=>this.server.close(r));
    if(this.cartridgeRuntime){await this.cartridgeRuntime.stop();this.cartridgeRuntime=null}
    if(this.v2Paper){await this.v2Paper.stop();this.v2Paper=null}
    await this.engine?.close();this.db.close();this.keys={};this.telemetryToken='';
  }
}
