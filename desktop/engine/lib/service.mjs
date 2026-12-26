import {initPreview,backupSettings,PreviewFeed,mergeMarket,notes,portfolio,paperCsv} from './preview.mjs';
import {labUi} from './lab-ui.mjs';
import {explain} from './local-risk.mjs';
import {LabFeed,LabMarket} from './lab-feed.mjs';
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
import {V2PaperRuntime,v2PnlPayload} from './v2-paper-runtime.mjs';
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
    this.preview=process.env.ARBDESK_PREVIEW==='1';
    this.lab=!this.preview&&process.env.ARBDESK_PAPER_LAB==='1';
    this.switching=false;
  }
  market(){
    const base=this.v2Paper?.market()||{};
    return this.fast?mergeMarket(base,this.fast.market()):base;
  }
  previewStatus(){
    const raw=this.fast?.status()||{};
    const p=portfolio(this.cartridgeRuntime?.books||new Map(),this.market());
    const series=this.previewSeries||[];
    const now=Date.now();
    if(raw.ready&&!raw.lastError&&(!series.length||now-series.at(-1).tsMs>=60000||p.trades!==series.at(-1).trades)){
      const {fees,realized,unrealized,funding,trades}=p;
      const time=Math.floor(now/1000);
      if(series.at(-1)?.time===time)series.pop();
      series.push({time,tsMs:now,fees,realized,unrealized,funding,trades,equity:p.blended.equity,pnlUsd:p.blended.pnlUsd});
      this.previewSeries=series.slice(-4000);
      this.db.preference('previewSeries',this.previewSeries);
    }
    return {...raw,...p,capital:54,mode:'paper',equityHistory:this.previewSeries||[]};
  }
  v2Status(){
    if(this.preview)return this.previewStatus();
    const raw=this.v2Paper?.status()||null;
    const b=this.lab&&this.cartridgeRuntime?.books.get('v3-btc-eth');
    if(!raw||!b)return raw;
    const openPositions=Object.entries(b.positions).map(([symbol,p])=>({symbol,sleeve:'V3',side:p.qty>0?'long':'short',
      contractValue:symbol==='BTC-USDT-SWAP'?.01:.1,qty:p.qty,avgPx:p.avg,markPx:p.markPx,unrealPnlUsd:p.unrealUsd,stopTriggerPx:p.avg*(p.qty>0?0.95:1.05)}));
    return {...raw,mode:'paper',capital:b.startEquity,equityHistory:b.series||[],pnlCandles:[],openPositions,
      pairs:{},sleeves:{},bBreakouts:[],blended:{equity:b.equityUsd,pnlUsd:b.netPnlUsd,
      pnlPct:b.startEquity?b.netPnlUsd/b.startEquity*100:0,grossUsd:b.grossUsd||0,maxDrawdownPct:Math.max(b.drawdownPct||0,b.maxDd||0)}};

  }
  pnlPayload(tf='1h'){
    const v2=this.v2Status();
    if(this.preview){
      const payload=v2PnlPayload(v2,tf);
      for(const k of ['fees','funding','realized','unrealized','trades'])payload.summary[k]=v2[k];
      const points=new Map(v2.equityHistory.map(r=>[r.time,r]));
      for(const row of payload.series){
        const r=points.get(row.time)||v2.equityHistory[0];
        if(r)for(const k of ['fees','funding','realized','unrealized'])row[k]=r[k];
      }
      return payload;
    }
    if(this.lab&&v2){
      const b=this.cartridgeRuntime?.books.get('v3-btc-eth'),payload=v2PnlPayload(v2,tf);
      if(b){
        Object.assign(payload.summary,{realized:b.realizedPnlUsd,unrealized:b.unrealUsd,fees:b.feesUsd||0,funding:b.fundingUsd||0,trades:b.fills.length});
        const byTs=new Map((b.series||[]).map(r=>[r.time,r]));
        for(const pt of payload.series){const x=byTs.get(pt.time);if(x)Object.assign(pt,{realized:x.realized,unrealized:x.unrealized,funding:x.funding,fees:x.fees})}
      }
      return payload;
    }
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
    if(this.preview)return Math.max(0,Math.min(54,54+[...(this.cartridgeRuntime?.books?.values()||[])].reduce((v,b)=>v+(b.netPnlUsd||0),0)));
    if(this.lab)return 54;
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
    if(funding){
      this.engine.c.fundingPolicy={
        enabled:!!funding.enabled&&(!this.engine.live||funding.mode==='live'),
        hours:Number(funding.params.holdHours),minAprPct:Number(funding.params.minAprPct),
        size:Math.min(Number(funding.params.maxExposureUsd),Number(funding.allocationUsd))
      };
    }
    if(this.preview&&process.env.ARBDESK_OFFLINE_CHECK!=='1')this.engine.feed.enable?.();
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
    if(this.lab){
      this.cartridges.updateAllocatorSettings({reserveBufferPct:0,idleCapitalSharing:false,drawdownThrottle:true});
      for(const c of this.cartridges.list())if(c.id!=='v3-btc-eth'&&c.enabled)this.cartridges.update(c.id,{enabled:false,mode:'paper'});
    }
    if(this.preview&&this.cartridges.list().some(c=>c.mode!=='paper'))throw problem('发现非模拟配置，请还原预览目录');
    if(!this.cartridgeRuntime){
      this.cartridgeRuntime=new CartridgeRuntime({
        preview:this.preview,
        dataDir,
        manager:this.cartridges,
        protection:this.liveProtection,
        getMarket:()=>this.market(),
        getV2:()=>this.v2Paper?.status()||null,
        getV1Positions:()=>this.engine?.db?.positions(this.engine.scope)||[],
        getEngineMode:()=>this.engine?.c?.mode||'paper',
        canExecute:()=>{
          const e=this.engine;
          return !!e?.running&&!!e.ready&&!e.stopped&&!e.breaker&&!e.recovering&&!this.switching&&
            (!this.lab||(this.v2Paper?.hud&&this.v2Paper.active&&!this.v2Paper.lastError))&&
            (!e.live||(!this.lab&&!e.exec.busy&&!e.exec.locked()&&e.link!=='down'&&
              this.v2Paper?.active&&this.cartridgeRuntime?.lastReconcile?.ok===true));
        },
        onReview:reason=>{if(this.engine?.live&&!this.engine.breaker)this.engine.tripBreaker('磁带待核对 '+reason)},
        fundingHistory:s=>this.v2Paper.client.getFundingHistory(s,400),
        getLiveClient:()=>this.liveOkxClient(),
        getAccountEquity:()=>this.accountEquityUsd(),
        getAllocatorSettings:()=>this.cartridges?.allocatorSettings?.(),
      });
      await this.cartridgeRuntime.start();
    }
    this.activateSignals();
    this.v2Paper?.applyCartridgeParams(v2ParamsFromCartridges(this.cartridges.list()));
    this.bindEngineProtection();
  }
  activateSignals(){
    if(!this.preview||!this.v2Paper||!this.cartridges)return;
    const on=this.cartridges.list().some(c=>c.enabled&&['trend-1d','stat-arb'].includes(c.kind));
    if(on&&this.v2Paper.stopped)void this.v2Paper.start();
    this.v2Paper.setRunning(on&&this.engine.running);
  }
  hotApplyCartridge(cart){
    this.activateSignals();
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
    if(this.preview){
      snap.preview=true;
      snap.ready=!!v2?.ready&&!v2.lastError&&Date.now()-v2.updatedMs<=45000;snap.link=snap.ready?'up':'down';
      snap.labNotes=notes(this.fast,this.accountEquityUsd());
      snap.labRisk=this.fast?.market()?.risk||{};
      snap.signalError=this.v2Paper?.active?(this.v2Paper.lastError||(!this.v2Paper.hud?'正在载入全市场行情':'')):'';
    }
    if(this.lab){
      snap.rows=[];snap.positions=[];snap.routeCount=0;
      snap.ready=!!v2?.ready&&!v2?.lastError;snap.link=snap.ready?'up':'down';
      const book=this.cartridgeRuntime?.books.get('v3-btc-eth');
      if(book)snap.wallets=[{key:'okx|paper',at:Date.now(),free:{USDT:Math.max(0,book.equityUsd-(book.grossUsd||0))}}];
      const market=this.v2Paper?.market(),cart=snap.cartridges.find(c=>c.id==='v3-btc-eth');
      const budget=Math.min(54,cart?.runtime?.effectiveAllocationUsd??54,book?.equityUsd??0);
      snap.labNotes=!snap.ready||!market?.risk||Date.now()-v2.updatedMs>45000?
        [v2?.lastError||'等待完整日线及最新报价'] :
        Object.keys(market.risk).map(s=>explain(market,s,budget,market.risk[s]));
      if(book?.fundingWarning)snap.labNotes.unshift(book.fundingWarning);
    }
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
      this.v2Paper=new V2PaperRuntime({dataDir:ensureDataDir(resolveDataDir()),...(this.lab?{engineFactory:opts=>new LabMarket(opts)}:{})});
      if(this.preview){
        this.fast=new V2PaperRuntime({dataDir:resolveDataDir(),engineFactory:opts=>new LabMarket(opts)});
        await this.fast.start();
      }else await this.v2Paper.start();
    }
    this.v2Paper.setRunning(true);
    await this.ensureCartridges();
  }
  async boot(){
    const last=this.db.preference('last');
    let cfg=defaults,keys={};
    if(this.lab){cfg={...defaults,mode:'paper',symbols:['BTC/USDT','ETH/USDT']};this.notice='V3 独立模拟环境 · 禁止实盘 · 请查看策略磁带的独立账本'}
    if(this.preview){
      const dir=ensureDataDir(resolveDataDir());
      initPreview(dir);
      if(process.env.ARBDESK_LEGACY_DIR)backupSettings(process.env.ARBDESK_LEGACY_DIR,dir);
      this.previewSeries=this.db.preference('previewSeries')||[];
      cfg={...defaults,mode:'paper',strategies:['funding'],symbols:['BTC/USDT','ETH/USDT','SOL/USDT']};
      this.notice='V4 预览 · 独立模拟，不读取旧账户';
    }
    if(!this.preview&&!this.lab&&last&&!this.disableAutostart){
      try{
        if(last.mode==='live'){
          const vault=this.db.preference('vault');
          if(vault)this.notice='检测到上次实盘，请先核对交易所持仓。已停止自动恢复实盘';
        }else cfg=last;
      }catch(e){this.notice=fault(e)}
    }
    try{await this.replace(config(cfg),credentials(cfg,keys))}
    catch(e){
      if(this.lab||this.preview)throw e;
      this.notice='';
      await this.replace(config({...defaults,mode:'demo'}),{});
    }
    if(!this.preview&&!this.lab)this.pusher.start();
  }
  async replace(cfg,keys){
    if(this.preview&&cfg.mode!=='paper')throw problem('预览版只支持模拟');
    if(this.lab&&cfg.mode==='live')throw problem('隔离模拟环境禁止实盘');
    if(this.engine?.live&&this.cartridgeRuntime&&
       (Object.keys(this.cartridgeRuntime.localLivePositions()).length||[...this.cartridgeRuntime.books.values()].some(b=>b.pending||b.batch||b.review)))
      throw problem('实盘磁带存在持仓或未决订单，先核对原账户');
    if(this.cartridgeRuntime?.evaluating&&this.engine?.live)throw problem('等待策略本轮核对完成');
    if(this.cartridgeRuntime)this.cartridgeRuntime.generation++;
    this.switching=true;
    try{return await this.replaceInner(cfg,keys)}finally{this.switching=false}
  }
  async replaceInner(cfg,keys){
    if(this.engine?.busy||this.engine?.exec.busy)throw problem('当前一笔交易正在核对，请稍后切换');
    const next=this.preview?new Engine(this.db,cfg,{feedType:PreviewFeed}):this.lab?new Engine(this.db,cfg,{feedType:LabFeed}):this.make(this.db,cfg);
    const old=this.engine;
    if(old?.live&&cfg.mode!=='live'&&old.running&&(old.db.positions('live').length||old.exec.locked()))throw problem('实盘仍有持仓或待核记录。如要停止管理，请先暂停');
    if(old)old.running=false;
    if(cfg.mode==='live')next.running=false;
    if(this.preview){
      next.preview=true;
      next.running=this.db.preference('previewPaused')!==true;
      next.c.fundingPolicy={enabled:false};
    }
    if(this.lab)next.labOnly=true;
    try{await next.start(keys)}
    catch(e){await next.close();if(old&&!old.stopped){old.running=false;this.notice='更换账户未完成，当前已暂停。'}throw e}
    if(old)await old.close();
    this.engine=next;this.keys=keys;
    this.liveProtection=new LiveProtectionSession();
    if(this.cartridgeRuntime){
      this.cartridgeRuntime.protection=this.liveProtection;
      this.cartridgeRuntime.lastReconcile=null;
    }
    await this.syncV2Paper();
    if(next.live){
      this.notice='实盘已连接，自动执行已暂停。核对持仓后再恢复。';
      if(!this.cartridgeRuntime.lastReconcile?.ok)await this.cartridgeRuntime.reconcile('switch');
    }
  }
  meta(){
    const lastLive=this.db.preference('lastLive');
    return {preview:this.preview,cfg:this.engine.c,defaults,strategies,library,venues:catalog(),notice:this.notice,canRemember,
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
    if(this.preview){
      if(['/api/start','/api/desktop/settings','/api/forget'].includes(path))throw problem('预览版已隔离账户和实盘设置');
      if(path==='/api/strategies/import'){
        const obj=typeof d.content==='string'?JSON.parse(d.content):d.content;
        const cart=obj.cartridge||obj;
        if(cart.builtin&&this.cartridges.exists(cart.id)){
          const id=cart.id;
          if(!['v1-funding-arb','v2-trend-1d','v2-stat-arb-6pair'].includes(id)||cart.entry||obj.script||d.scriptContent)
            throw problem('无法识别内置配置');
          const original=this.cartridges.get(id);
          if(original.enabled||Object.keys(this.cartridgeRuntime.books.get(id)?.positions||{}).length)
            throw problem('请先平仓并停用同名磁带，再导入参数');
          const saved=this.cartridges.update(id,{params:cart.params,risk:cart.risk,allocationUsd:cart.allocationUsd,
            allocationPct:cart.allocationPct,allocationMode:cart.allocationMode,mode:'paper',enabled:false});
          return {ok:true,cartridge:saved};
        }
        if((d.scriptContent||obj.script||cart.entry)&&!d.trustedScript)throw problem('请先确认信任脚本来源');
        cart.mode='paper';cart.enabled=false;d.content=JSON.stringify(obj);
      }
      if(path==='/api/strategies/update'){
        const patch=d.patch||d;
        if(patch.mode&&patch.mode!=='paper')throw problem('预览版禁止实盘');
        const b=this.cartridgeRuntime.books.get(d.id);
        if(patch.enabled===false&&Object.keys(b?.positions||{}).length)throw problem('仍有模拟持仓，请先点击模拟平仓');
      }
      if(path==='/api/strategies/flatten'){
        await this.cartridgeRuntime.flattenPaper(d.id);return {ok:true};
      }
      if(path==='/api/strategies/delete'&&this.cartridgeRuntime.books.get(d.id)?.fills.length)
        throw problem('有成交的磁带请停用保留，避免删除历史');
      if(['/api/kill','/api/emergency-stop'].includes(path)){
        this.db.preference('previewPaused',true);
        this.cartridgeRuntime.generation++;e.setRunning(false);this.activateSignals();
        return {ok:true,flagged:[],paused:true};
      }
    }
    if(this.lab&&path==='/api/start')throw problem('此隔离环境仅限模拟，请用暂停和恢复按钮');
    if(this.lab&&['/api/strategies/delete','/api/strategies/reset','/api/strategies/clone'].includes(path))
      throw problem('隔离模拟环境使用固定磁带');
    if(['/api/strategies/delete','/api/strategies/reset','/api/strategies/import'].includes(path)){
      if(path.endsWith('/import')&&d.overwrite)throw problem('请先核对并移除旧策略，不允许覆盖账本');
      const b=this.cartridgeRuntime?.books.get(d.id);
      if(b&&(b.pending||b.review||b.batch||Object.keys(b.positions||{}).length))throw problem('存在未结持仓或委托，不能删除或重置');
    }
    if(path==='/api/start'){
      const cfg=config(d.cfg);
      if(this.lab&&cfg.mode==='live')throw problem('隔离模拟环境禁止实盘');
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
      if(!cfg.mode||cfg.mode!=='live')this.notice='';return this.meta();
    }
    if(path==='/api/kill'||path==='/api/emergency-stop'){
      if(e.live)this.db.preference('auto',false);
      if(this.cartridgeRuntime)this.cartridgeRuntime.generation++;
      this.v2Paper?.setRunning(false);
      const result=await e.killSwitch();
      const outstanding=this.cartridgeRuntime?.localLivePositions()||{};
      const review=[...this.cartridgeRuntime?.books||[]].filter(([,b])=>b.pending||b.batch||b.review).map(([id])=>id);
      if(e.live&&(Object.keys(outstanding).length||review.length)){
        result.ok=false;result.cartridgeReview={outstanding,review};
        result.flagged.push(...new Set([...Object.keys(outstanding),...review]));
        this.notice='独立策略仍可能持仓，请在交易所核对，不能视为全部平仓';
        e.log('warn',this.notice);
      }
      return result;
    }
    if(path==='/api/pause'||path==='/api/resume'){
      if(this.cartridgeRuntime)this.cartridgeRuntime.generation++;
      if(path==='/api/resume'&&e.live){
        if(this.cartridgeRuntime?.evaluating)throw problem('等待本轮核对完成');
        await this.cartridgeRuntime.reconcile('resume');
        if(!this.cartridgeRuntime.lastReconcile?.ok)throw problem('交易所对账未通过');
      }
      e.setRunning(path==='/api/resume');
      this.v2Paper?.setRunning(true);
      if(this.preview){this.db.preference('previewPaused',!e.running);this.activateSignals()}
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
      const b=this.cartridgeRuntime?.books.get(id);
      if(this.lab&&patch.mode==='live')throw problem('隔离模拟禁止切换实盘');
      if(patch.mode&&patch.mode!==this.cartridges.get(id).mode&&(b?.pending||b?.review||b?.batch||Object.keys(b?.positions||{}).length))
        throw problem('有持仓或挂起订单，禁止更改账本模式');
      if(this.lab&&id==='v3-btc-eth'&&(patch.allocationMode==='percent'||Number(patch.allocationUsd)>54))throw problem('本次固定模拟预算上限为 54');
      if(this.lab&&id!=='v3-btc-eth'&&patch.enabled)throw problem('此隔离环境只启用 V3');
      if(this.lab)throw problem('本次实验锁定策略参数，请使用全局暂停和恢复');
      const saved=this.cartridges.update(id,patch);
      this.hotApplyCartridge(saved);
      return {ok:true,cartridge:{...saved,runtime:this.cartridgeRuntime?.runtime.get(saved.id)||null}};
    }else if(path==='/api/strategies/import'){
      if(this.lab)throw problem('此隔离环境使用固定 V3 磁带');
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
    let raw=readFileSync(file);
    if(this.lab&&(rel==='app.js'||rel==='index.html'))raw=labUi(rel,raw.toString('utf8'));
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
        if(this.preview&&path==='/api/csv')return send(200,paperCsv(this.cartridgeRuntime.books),'text/csv');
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
    if(this.fast)await this.fast.stop();
    if(this.v2Paper){await this.v2Paper.stop();this.v2Paper=null}
    await this.engine?.close();this.db.close();this.keys={};this.telemetryToken='';
  }
}
