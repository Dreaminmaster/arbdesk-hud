import {spawn} from 'node:child_process';
import {cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {delimiter,dirname,join,resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {
  engineInfo,
  ensureBundledNodeModules,
  resolveActiveEngineDir,
  resolveEngineLaunch,
  waitForEngineReady,
} from '../electron/engine-runtime.mjs';

const __dirname=dirname(fileURLToPath(import.meta.url));
const desktop=join(__dirname,'..');
const engineDir=join(desktop,'engine');
const uiDir=join(desktop,'ui');
const dataDir=resolve(join(tmpdir(),`arbdesk-desktop-smoke-${Date.now()}`));
mkdirSync(dataDir,{recursive:true});

function assert(cond,message){
  if(!cond)throw new Error(message);
}

function wait(ms){return new Promise((r)=>setTimeout(r,ms))}

function read(path){
  return readFileSync(path,'utf8');
}

async function freePort(){
  return await new Promise((resolve,reject)=>{
    const server=createServer();
    server.listen(0,'127.0.0.1',()=>{
      const {port}=server.address();
      server.close((err)=>err?reject(err):resolve(port));
    });
    server.on('error',reject);
  });
}

function killChild(child,force=false){
  if(!child||child.exitCode!=null)return;
  try{
    // Windows ignores POSIX signal names; kill() terminates the process.
    if(process.platform==='win32')child.kill();
    else child.kill(force?'SIGKILL':'SIGTERM');
  }catch{}
}

async function waitForExit(child,timeoutMs){
  if(!child||child.exitCode!=null)return true;
  return await new Promise((resolveExit)=>{
    const timer=setTimeout(()=>{
      child.off('exit',onExit);
      resolveExit(child.exitCode!=null);
    },timeoutMs);
    function onExit(){
      clearTimeout(timer);
      resolveExit(true);
    }
    child.once('exit',onExit);
  });
}

async function stopChild(child){
  if(!child||child.exitCode!=null)return;
  killChild(child,false);
  if(await waitForExit(child,1000))return;
  killChild(child,true);
  await waitForExit(child,1000);
}

async function cleanupDataDir(dir){
  const sqliteFiles=['arbdesk.sqlite','arbdesk.sqlite-wal','arbdesk.sqlite-shm'];
  for(let i=0;i<12;i++){
    for(const name of sqliteFiles){
      try{rmSync(join(dir,name),{force:true})}catch{}
    }
    try{
      rmSync(dir,{recursive:true,force:true});
      return;
    }catch{
      await wait(100);
    }
  }
}

function samePath(a,b){
  return resolve(String(a||''))===resolve(String(b||''));
}

function testEngineDirResolution(){
  const root=join(dataDir,'resolve-root');
  const bundled=join(root,'engine');
  const localData=join(root,'data');
  const localEngine=join(localData,'engine');
  const envEngine=join(root,'env-engine');
  mkdirSync(bundled,{recursive:true});
  mkdirSync(localData,{recursive:true});
  writeFileSync(join(bundled,'server.mjs'),'export {}\n');

  assert(
    samePath(resolveActiveEngineDir({envEngineDir:'',dataDir:localData,resourceRoot:root}),bundled),
    'expected bundled engine fallback',
  );

  mkdirSync(localEngine,{recursive:true});
  assert(
    samePath(resolveActiveEngineDir({dataDir:localData,resourceRoot:root}),bundled),
    'empty data engine dir should not override bundled engine',
  );

  writeFileSync(join(localEngine,'server.mjs'),'export {}\n');
  assert(
    samePath(resolveActiveEngineDir({dataDir:localData,resourceRoot:root}),localEngine),
    'data engine dir with server.mjs should override bundled engine',
  );

  rmSync(join(localEngine,'server.mjs'));
  writeFileSync(join(localEngine,'runtime.json'),'{}\n');
  assert(
    samePath(resolveActiveEngineDir({dataDir:localData,resourceRoot:root}),localEngine),
    'data engine dir with runtime.json should override bundled engine',
  );

  mkdirSync(envEngine,{recursive:true});
  writeFileSync(join(envEngine,'server.mjs'),'export {}\n');
  assert(
    samePath(resolveActiveEngineDir({envEngineDir:envEngine,dataDir:localData,resourceRoot:root}),envEngine),
    'ARBDESK_ENGINE_DIR should win over data engine dir',
  );
  assert(
    samePath(resolveActiveEngineDir({envEngineDir:join(root,'missing-engine'),dataDir:localData,resourceRoot:root}),localEngine),
    'missing ARBDESK_ENGINE_DIR should fall through',
  );

  const info=engineInfo({activeEngineDir:envEngine,bundledEngineDir:bundled,dataDir:localData});
  assert(info.overrideActive===true,'overrideActive should be true for env engine');
  assert(samePath(info.activeEngineDir,envEngine)&&samePath(info.bundledEngineDir,bundled)&&samePath(info.dataDir,localData),'engine info fields mismatch');
}

function testTelemetryInterval(){
  const telemetry=read(join(engineDir,'lib','telemetry.mjs'));
  const pusher=read(join(engineDir,'push-telemetry.mjs'));
  assert(telemetry.includes('const INTERVAL_MS=60_000'),'desktop telemetry interval should be 60s');
  assert(telemetry.includes('const MAX_AGE_MS=90_000'),'desktop telemetry max age should stay 90s');
  assert(pusher.includes('const INTERVAL_MS = 60_000'),'push-telemetry interval should be 60s');
  assert(pusher.includes('const MAX_AGE_MS = 90_000'),'push-telemetry max age should stay 90s');
}

function testUiPolishSources(){
  const charts=read(join(uiDir,'charts.js'));
  const app=read(join(uiDir,'app.js'));
  const html=read(join(uiDir,'index.html'));
  assert(charts.includes('if (payload?.fit) state.chart.timeScale().fitContent();'),'charts should fit only when asked');
  assert(!/setData\(fund\);\s*state\.chart\.timeScale\(\)\.fitContent\(\)/.test(charts),'pnl refresh must not always fitContent');
  assert(html.includes('收益曲线')&&html.includes('收益 K 线')&&html.includes('叠加'),'pnl series toggle missing');
  assert(html.includes('data-pnl-series="area"')&&html.includes('data-pnl-series="candles"')&&html.includes('data-pnl-series="both"'),'pnl series buttons missing');
  assert(app.includes('cfg.mode || "paper"'),'mode fallback should be paper');
  assert(app.includes('/api/pnl?tf='),'UI should read /api/pnl');
}

async function testV2ProtectionAndPaper(){
  const protection=await import(pathToFileURL(join(engineDir,'lib','v2-okx-protection.mjs')).href);
  const strategies=await import(pathToFileURL(join(engineDir,'lib','v2-strategies.mjs')).href);
  const paper=await import(pathToFileURL(join(engineDir,'lib','v2-paper-engine.mjs')).href);
  const runtime=await import(pathToFileURL(join(engineDir,'lib','v2-paper-runtime.mjs')).href);

  const btcSpec={instId:'BTC-USDT-SWAP',ctVal:0.01,ctMult:1,lotSz:0.01,minSz:0.01,tickSz:0.1};
  const dogeSpec={instId:'DOGE-USDT-SWAP',ctVal:1000,ctMult:1,lotSz:0.01,minSz:0.01,tickSz:0.00001};
  const specs={'BTC-USDT-SWAP':btcSpec,'DOGE-USDT-SWAP':dogeSpec};

  assert(protection.roundToTick(95123.47,0.1,'down')==='95123.4','long SL should round down');
  assert(protection.roundToTick(95123.41,0.1,'up')==='95123.5','short SL should round up');
  const order=protection.buildAlgoStopOrder({instId:'BTC-USDT-SWAP',side:'sell',sz:0.25,slTriggerPx:88450.38,spec:btcSpec});
  assert(order.body.ordType==='conditional'&&order.body.reduceOnly===true&&order.body.slOrdPx==='-1','algo SL payload invalid');
  assert(order.body.slTriggerPx==='88450.3','algo SL tick rounding mismatch');
  assert(protection.validateAlgoStopPayload(order.body,btcSpec).ok===true,'valid SL payload rejected');
  const bad=protection.validateAlgoStopPayload({instId:'BTC-USDT-SWAP',ordType:'conditional',side:'sell',sz:'0.1',slTriggerPx:'88450.33',slOrdPx:'-1',reduceOnly:false},btcSpec);
  assert(bad.ok===false&&bad.errors.some((e)=>e.includes('reduceOnly')),'invalid SL payload accepted');

  const recon=protection.reconcilePositions({
    localPositions:{'DOGE-USDT-SWAP':{qty:1.5,avg:0.14,dir:1,sleeve:'B'}},
    exchangePositions:[{instId:'BTC-USDT-SWAP',pos:'0.15',avgPx:'90000',markPx:'91000'}],
    exchangeAlgoOrders:[{instId:'DOGE-USDT-SWAP',algoId:'algo-999',side:'sell',sz:'1.5',slTriggerPx:'0.12',reduceOnly:'true',state:'live'}],
    specs,
  });
  assert(recon.healthy===false,'reconcile should flag missing protection');
  assert(recon.adoptedPositions['BTC-USDT-SWAP']?.qty===0.15,'unexpected exchange position not adopted');
  assert(recon.repairAlgoOrders.length===1&&recon.repairAlgoOrders[0].body.instId==='BTC-USDT-SWAP','missing SL repair not generated');
  assert(recon.cancelAlgoOrders.some((row)=>row.algoId==='algo-999'),'orphan algo not queued for cancel');
  assert(recon.actions.some((a)=>a.type==='CLEAR_GHOST_LOCAL'&&a.instId==='DOGE-USDT-SWAP'),'ghost local position not cleared');
  const healthy=protection.reconcilePositions({
    localPositions:{'BTC-USDT-SWAP':{qty:0.15,avg:90000,dir:1,sleeve:'B',extremePx:91000,atr14:1500}},
    exchangePositions:[{instId:'BTC-USDT-SWAP',pos:'0.15',avgPx:'90000',markPx:'91000'}],
    exchangeAlgoOrders:[{instId:'BTC-USDT-SWAP',algoId:'algo-1',side:'sell',sz:'0.15',slTriggerPx:'86500.0',reduceOnly:true,state:'live'}],
    specs,
  });
  assert(healthy.healthy===true,'matched SL should reconcile healthy');

  const prevProxy={
    HTTPS_PROXY:process.env.HTTPS_PROXY,https_proxy:process.env.https_proxy,
    HTTP_PROXY:process.env.HTTP_PROXY,http_proxy:process.env.http_proxy,
  };
  delete process.env.HTTPS_PROXY;delete process.env.https_proxy;delete process.env.HTTP_PROXY;delete process.env.http_proxy;
  assert(paper.okxProxyUrl()==='','proxy helper should be empty when unset');
  process.env.HTTPS_PROXY='http://127.0.0.1:7890';
  assert(paper.okxProxyUrl()==='http://127.0.0.1:7890','proxy helper should honor HTTPS_PROXY');
  for(const [k,v] of Object.entries(prevProxy)){
    if(v==null)delete process.env[k];
    else process.env[k]=v;
  }

  const H4=strategies.H4_MS;
  const now=Date.now();
  const lastOpen=now-(now%H4)-H4;
  function candles(px){
    const out=[];
    for(let i=239;i>=0;i--){
      const ts=lastOpen-i*H4;
      const c=px*(1+0.002*Math.sin(i/9));
      out.push([ts,c,c*1.01,c*0.99,c]);
    }
    return out;
  }
  const px={};
  for(const s of strategies.SYMBOLS)px[s]=s.startsWith('BTC')?90000:s.startsWith('ETH')?3000:100;
  class MockClient{
    constructor(){this.calls=0;this.errors=0}
    async getInstruments(symbols=strategies.SYMBOLS){
      const out={};
      for(const s of symbols)out[s]={instId:s,ctVal:s.startsWith('BTC')?0.01:1,ctMult:1,lotSz:0.01,minSz:0.01,tickSz:s.startsWith('BTC')?0.1:0.001,state:'live'};
      return out;
    }
    async getTickers(symbols=strategies.SYMBOLS){
      const out={};
      for(const s of symbols){
        const last=px[s];
        out[s]={bid:last*0.999,ask:last*1.001,last,ts:now};
      }
      return out;
    }
    async getCandles4h(instId){return candles(px[instId]||100)}
    async getFundingHistory(){return {}}
  }

  const tmp=mkdtempSync(join(tmpdir(),'arbdesk-v2-paper-'));
  try{
    const engine=new paper.V2PaperEngine({stateDir:tmp,client:new MockClient(),warmupDays:40});
    const warm=await engine.warmup(now);
    const hud=await engine.step({nowMs:now});
    assert(warm.instruments===17,'mock warmup instrument count');
    assert(hud.mode==='PAPER_ZERO_KEY_PUBLIC_OKX','paper hud mode mismatch');
    assert(Array.isArray(hud.equityHistory)&&hud.equityHistory.length===1,'equityHistory missing');
    assert(Array.isArray(hud.pnlCandles)&&hud.pnlCandles.length===1,'pnlCandles missing');
    assert(hud.pnlCandles[0].time&&['open','high','low','close'].every((k)=>k in hud.pnlCandles[0]),'pnl candle shape mismatch');
    assert(Object.keys(hud.sleeves.C.pairs).length===6,'sleeve C pairs missing');
    assert(Object.keys(hud.sleeves.B.symbols).length===17,'sleeve B symbols missing');
    assert(hud.liveSpreadsBps&&Number.isFinite(hud.liveSpreadsBps.medianHalfSpreadBps),'live spreads missing');
    assert(existsSync(join(tmp,'paper-state.json'))&&existsSync(join(tmp,'paper-status.json')),'paper state files missing');

    const status=runtime.v2StatusFromHud(hud,{active:true});
    const payload=runtime.v2PnlPayload(status,'1h');
    assert(Array.isArray(payload.series)&&payload.series.length>0,'mapped pnl series missing');
    assert(Array.isArray(payload.candles)&&payload.candles.length>0,'mapped pnl candles missing');
    assert(Array.isArray(payload.equityHistory)&&Array.isArray(payload.pnlCandles),'v2 pnl fields missing');
    assert(payload.pairs&&Object.keys(payload.pairs).length===6,'v2 pairs missing from pnl payload');
    assert(Array.isArray(payload.bBreakouts),'bBreakouts missing');
    assert(payload.liveSpreadsBps,'liveSpreadsBps missing from pnl payload');
    assert(payload.summary&&Number.isFinite(+payload.summary.totalNet),'pnl summary missing');
  }finally{
    rmSync(tmp,{recursive:true,force:true});
  }
}

async function testExternalEngineLaunch(){
  const overrideDir=join(dataDir,'override-engine');
  mkdirSync(overrideDir,{recursive:true});
  cpSync(join(engineDir,'server.mjs'),join(overrideDir,'server.mjs'));
  cpSync(join(engineDir,'package.json'),join(overrideDir,'package.json'));
  cpSync(join(engineDir,'lib'),join(overrideDir,'lib'),{recursive:true});
  assert(!existsSync(join(overrideDir,'node_modules')),'override fixture should start without node_modules');
  assert(ensureBundledNodeModules(overrideDir,engineDir)===true,'expected bundled node_modules link');
  assert(existsSync(join(overrideDir,'node_modules','ccxt','package.json')),'linked ccxt missing');

  const launch=resolveEngineLaunch({
    activeEngineDir:overrideDir,
    bundledDir:engineDir,
    dataDir:join(dataDir,'override-data'),
    uiDir,
    port:'0',
    execPath:process.execPath,
    baseEnv:{...process.env,NODE_PATH:process.env.NODE_PATH||''},
  });
  mkdirSync(launch.env.ARBDESK_DATA_DIR,{recursive:true});
  assert(launch.defaultNode===true,'override without runtime.json should use node server.mjs');
  assert(launch.env.ELECTRON_RUN_AS_NODE==='1','expected ELECTRON_RUN_AS_NODE');
  assert(samePath(launch.env.ARBDESK_ACTIVE_ENGINE_DIR,overrideDir),'active engine env missing');
  assert(samePath(launch.env.ARBDESK_BUNDLED_ENGINE_DIR,engineDir),'bundled engine env missing');
  assert(String(launch.env.NODE_PATH).split(delimiter).some((part)=>samePath(part,join(engineDir,'node_modules'))),'NODE_PATH should include bundled node_modules');

  const child=spawn(launch.command,launch.args,{
    cwd:launch.cwd,
    env:launch.env,
    stdio:['ignore','pipe','pipe'],
  });
  let output='';
  child.stdout.on('data',(c)=>{output+=c.toString()});
  child.stderr.on('data',(c)=>{output+=c.toString()});
  try{
    const origin=await waitForEngineReady(child);
    const home=await fetch(origin+'/');
    assert(home.ok,'override engine homepage failed');
    const html=await home.text();
    assert(html.includes('交易工作台'),'override engine UI missing');
  }catch(error){
    error.message+='\n'+output;
    throw error;
  }finally{
    await stopChild(child);
  }
}

async function testRuntimeManifestLaunch(){
  const runtimeDir=join(dataDir,'runtime-engine');
  const runtimeData=join(dataDir,'runtime-data');
  mkdirSync(runtimeDir,{recursive:true});
  mkdirSync(runtimeData,{recursive:true});
  const port=await freePort();
  const url=`http://127.0.0.1:${port}`;
  writeFileSync(join(runtimeDir,'mini-engine.mjs'),`
    import {createServer} from 'node:http';
    import {writeFileSync} from 'node:fs';
    import {join} from 'node:path';
    const port=Number(process.env.ARBDESK_PORT||0);
    const server=createServer((_req,res)=>{res.end('runtime-ok')});
    server.listen(port,'127.0.0.1',()=>{
      writeFileSync(join(process.env.ARBDESK_DATA_DIR,'engine-env.json'),JSON.stringify({
        active:process.env.ARBDESK_ACTIVE_ENGINE_DIR,
        bundled:process.env.ARBDESK_BUNDLED_ENGINE_DIR,
        ui:process.env.ARBDESK_UI_DIR,
        custom:process.env.ARBDESK_RUNTIME_FLAG||'',
      }));
    });
    process.on('SIGTERM',()=>process.exit(0));
  `);
  writeFileSync(join(runtimeDir,'runtime.json'),JSON.stringify({
    command:process.execPath,
    args:['mini-engine.mjs'],
    cwd:'.',
    env:{ARBDESK_RUNTIME_FLAG:'1'},
    url,
  },null,2));

  const launch=resolveEngineLaunch({
    activeEngineDir:runtimeDir,
    bundledDir:engineDir,
    dataDir:runtimeData,
    uiDir,
    port:String(port),
    execPath:process.execPath,
    baseEnv:process.env,
  });
  assert(launch.defaultNode===false,'runtime.json command should skip default node spawn');
  assert(launch.command===process.execPath,'runtime command mismatch');
  assert(launch.env.ARBDESK_RUNTIME_FLAG==='1','runtime env was not merged');
  assert(samePath(launch.env.ARBDESK_ACTIVE_ENGINE_DIR,runtimeDir),'runtime active engine env missing');
  assert(launch.url===url,'runtime url missing');

  const child=spawn(launch.command,launch.args,{
    cwd:launch.cwd,
    env:launch.env,
    stdio:['ignore','pipe','pipe'],
  });
  let output='';
  child.stdout.on('data',(c)=>{output+=c.toString()});
  child.stderr.on('data',(c)=>{output+=c.toString()});
  try{
    const origin=await waitForEngineReady(child,{url:launch.url,readyPattern:launch.readyPattern});
    assert(origin===url,'runtime url wait mismatch');
    const body=await fetch(origin+'/').then((r)=>r.text());
    assert(body==='runtime-ok','runtime engine did not serve');
    const envSnap=JSON.parse(read(join(runtimeData,'engine-env.json')));
    assert(samePath(envSnap.active,runtimeDir),'runtime process missing ARBDESK_ACTIVE_ENGINE_DIR');
    assert(samePath(envSnap.bundled,engineDir),'runtime process missing ARBDESK_BUNDLED_ENGINE_DIR');
    assert(envSnap.custom==='1','runtime process missing custom env');
  }catch(error){
    error.message+='\n'+output;
    throw error;
  }finally{
    await stopChild(child);
  }
}

const child=spawn(process.execPath,['server.mjs'],{
  cwd:engineDir,
  env:{
    ...process.env,
    ARBDESK_DATA_DIR:dataDir,
    ARBDESK_UI_DIR:uiDir,
    ARBDESK_PORT:'0',
  },
  stdio:['ignore','pipe','pipe'],
});

let output='';
child.stdout.on('data',(c)=>{output+=c.toString()});
child.stderr.on('data',(c)=>{output+=c.toString()});

async function waitReady(){
  for(let i=0;i<250;i++){
    const m=output.match(/ARBDESK_READY\s+(http:\/\/127\.0\.0\.1:\d+)/);
    if(m)return m[1];
    if(child.exitCode!=null)throw new Error('engine exited\n'+output);
    await wait(100);
  }
  throw new Error('engine did not boot\n'+output);
}

try{
  const db=new DatabaseSync(':memory:');
  db.exec('create table t(x)');
  db.close();

  testEngineDirResolution();
  testTelemetryInterval();
  testUiPolishSources();
  await testV2ProtectionAndPaper();

  const origin=await waitReady();
  const home=await fetch(origin+'/');
  const html=await home.text();
  assert(home.ok,'homepage failed');
  assert(html.includes('交易工作台'),'UI missing desk title');
  assert(html.includes('lang="zh-CN"'),'UI language missing');
  const session=html.match(/name="arbdesk-session" content="([^"]+)"/)?.[1];
  assert(session&&session!=='__SESSION__','session token missing');

  const headers={'X-ArbDesk':session};
  const postHeaders={...headers,'Content-Type':'application/json',Origin:origin};

  const meta=await fetch(origin+'/api/meta',{headers}).then((r)=>r.json());
  assert(meta.cfg?.mode==='paper'||meta.cfg?.mode==='demo','expected paper or demo boot');
  assert(meta.cfg?.venues?.includes('okx')||meta.cfg?.mode==='demo','expected OKX venue on first run');
  if(meta.cfg?.mode==='paper'){
    assert(meta.v2&&Array.isArray(meta.v2.equityHistory)&&Array.isArray(meta.v2.pnlCandles),'paper meta missing v2 status');
    assert(meta.v2.pairs&&typeof meta.v2.pairs==='object','paper meta missing pairs');
    assert(Array.isArray(meta.v2.bBreakouts),'paper meta missing bBreakouts');
  }
  assert(samePath(meta.desktop?.dataDir,dataDir),'data dir mismatch');
  assert(samePath(meta.desktop?.sqlitePath,join(dataDir,'arbdesk.sqlite')),'sqlite path mismatch');
  assert(existsSync(join(dataDir,'arbdesk.sqlite')),'sqlite file missing');

  let snap=null;
  for(let i=0;i<80;i++){
    snap=await fetch(origin+'/api/state',{headers}).then((r)=>r.json());
    if(snap.ready&&Array.isArray(snap.books)&&snap.books.length)break;
    await wait(250);
  }
  assert(snap?.ready===true,'engine not ready');
  assert(snap.books.length>0,'market books missing');
  assert(Array.isArray(snap.rows),'routes missing');

  const started=await fetch(origin+'/api/start',{
    method:'POST',headers:postHeaders,
    body:JSON.stringify({cfg:{...meta.cfg,mode:meta.cfg.mode==='paper'?'paper':'demo'},keys:{},remember:false}),
  }).then((r)=>r.json());
  assert(started.cfg?.mode===meta.cfg.mode||started.cfg?.mode==='demo'||started.cfg?.mode==='paper','start failed: '+JSON.stringify(started));

  const paused=await fetch(origin+'/api/pause',{method:'POST',headers:postHeaders,body:'{}'}).then((r)=>r.json());
  assert(paused.ok===true,'pause failed');
  const pausedState=await fetch(origin+'/api/state',{headers}).then((r)=>r.json());
  assert(pausedState.running===false,'engine still running after pause');

  const resumed=await fetch(origin+'/api/resume',{method:'POST',headers:postHeaders,body:'{}'}).then((r)=>r.json());
  assert(resumed.ok===true,'resume failed');
  const resumedState=await fetch(origin+'/api/state',{headers}).then((r)=>r.json());
  assert(resumedState.running===true,'engine not running after resume');

  const bookId=resumedState.books[0].id;
  const depth=await fetch(origin+'/api/depth?id='+encodeURIComponent(bookId),{headers}).then((r)=>r.json());
  assert(Array.isArray(depth.bids)&&depth.bids.length>0,'depth bids missing');
  assert(Array.isArray(depth.asks)&&depth.asks.length>0,'depth asks missing');

  const jobId=resumedState.jobs?.[0]?.id;
  if(jobId){
    const orders=await fetch(origin+'/api/orders?id='+encodeURIComponent(jobId),{headers}).then((r)=>r.json());
    assert(orders.job?.id===jobId,'orders job mismatch');
    assert(Array.isArray(orders.tickets),'tickets missing');
  }else{
    const missing=await fetch(origin+'/api/orders?id=missing',{headers});
    assert(missing.status===404||missing.status===400,'orders endpoint missing');
  }

  const desktopInfo=await fetch(origin+'/api/desktop',{headers}).then((r)=>r.json());
  assert(samePath(desktopInfo.dataDir,dataDir),'desktop endpoint data dir mismatch');

  const settings=await fetch(origin+'/api/desktop/settings',{
    method:'POST',headers:postHeaders,
    body:JSON.stringify({httpProxy:'',httpsProxy:'',telemetryEnabled:false,telemetryUrl:'https://arbdesk-hud.vercel.app/api/telemetry'}),
  }).then((r)=>r.json());
  assert(settings.settings?.telemetryEnabled===false,'desktop settings failed');

  const css=await fetch(origin+'/styles.css');
  assert(css.ok,'styles missing');
  const js=await fetch(origin+'/app.js');
  assert(js.ok,'app.js missing');
  const appJs=await js.text();
  assert(appJs.includes('现价')&&appJs.includes('成交量')&&appJs.includes('setChartLegendLabels'),'chart legend labels missing');
  assert(html.includes('id="lg-net-k"')&&html.includes('净盈亏'),'chart legend markup missing');
  const charts=await fetch(origin+'/charts.js');
  assert(charts.ok,'charts.js missing');
  const vendor=await fetch(origin+'/vendor/lightweight-charts.standalone.production.js');
  assert(vendor.ok,'vendored lightweight-charts missing');
  const vendorText=await vendor.text();
  assert(vendorText.includes('LightweightCharts')||vendorText.includes('createChart'),'vendored chart bundle invalid');
  assert(html.includes('/vendor/lightweight-charts.standalone.production.js'),'UI missing local chart script');
  const homeCsp=home.headers.get('content-security-policy')||'';
  assert(homeCsp.includes("default-src 'self'"),'CSP default-src self missing');
  assert(!/cdn\.|unpkg\.com|jsdelivr|tradingview\.com\/lightweight/i.test(html),'homepage should not load external chart CDNs');

  const pnl=await fetch(origin+'/api/pnl-history?tf=1h',{headers});
  assert(pnl.ok,'pnl-history failed');
  const pnlBody=await pnl.json();
  assert(Array.isArray(pnlBody.series)&&pnlBody.series.length>0,'pnl series missing');
  assert(Array.isArray(pnlBody.candles),'pnl candles missing');
  assert(pnlBody.summary&&Number.isFinite(+pnlBody.summary.totalNet),'pnl summary missing');

  const pnlApi=await fetch(origin+'/api/pnl?tf=1h',{headers});
  assert(pnlApi.ok,'/api/pnl failed');
  const pnlApiBody=await pnlApi.json();
  assert(Array.isArray(pnlApiBody.series)&&pnlApiBody.series.length>0,'/api/pnl series missing');
  assert(Array.isArray(pnlApiBody.candles),'/api/pnl candles missing');
  assert(pnlApiBody.summary&&Number.isFinite(+pnlApiBody.summary.totalNet),'/api/pnl summary missing');
  if(meta.cfg?.mode==='paper'){
    assert(Array.isArray(pnlApiBody.equityHistory),'/api/pnl equityHistory missing');
    assert(Array.isArray(pnlApiBody.pnlCandles),'/api/pnl pnlCandles missing');
    assert(pnlApiBody.pairs&&typeof pnlApiBody.pairs==='object','/api/pnl pairs missing');
    assert(Array.isArray(pnlApiBody.bBreakouts),'/api/pnl bBreakouts missing');
    if(pnlApiBody.pnlCandles.length){
      const c=pnlApiBody.pnlCandles[0];
      assert(['time','open','high','low','close'].every((k)=>k in c),'/api/pnl candle shape mismatch');
    }
  }

  const candles=await fetch(origin+'/api/candles?symbol=BTC/USDT&tf=15m&limit=120',{headers});
  assert(candles.ok,'candles endpoint failed');
  const candleBody=await candles.json();
  assert(Array.isArray(candleBody.candles),'candles array missing');
  assert(candleBody.candles.length>0,'expected real OKX candles');
  assert(candleBody.symbol==='BTC/USDT','candle symbol mismatch');

  const recovered=await fetch(origin+'/api/recover',{method:'POST',headers:postHeaders,body:'{}'}).then((r)=>r.json());
  assert(recovered.ok===true||recovered.busy===true,'recover endpoint failed');

  const pkg=JSON.parse(read(join(desktop,'package.json')));
  const winTargets=(pkg.build?.win?.target||[]).map((t)=>t.target||t);
  assert(winTargets.includes('portable')&&winTargets.includes('nsis'),'windows portable/nsis targets missing');
  assert(pkg.build?.portable?.artifactName==='ArbDesk-Portable-x64.exe','portable exe name mismatch');
  assert(pkg.build?.nsis?.artifactName==='ArbDesk-Setup-x64.exe','setup exe name mismatch');
  const extra=pkg.build?.extraResources||[];
  assert(extra.some((row)=>row.from==='engine/node_modules'&&row.to==='engine/node_modules'),'engine node_modules extraResources missing');

  await testExternalEngineLaunch();
  await testRuntimeManifestLaunch();

  console.log('desktop smoke ok',{origin,books:snap.books.length,routes:snap.routeCount,dataDir});
}catch(error){
  console.error(error);
  console.error(output);
  process.exitCode=1;
}finally{
  await stopChild(child);
  await cleanupDataDir(dataDir);
}
