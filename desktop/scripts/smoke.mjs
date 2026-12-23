import {spawn} from 'node:child_process';
import {cpSync,existsSync,mkdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {delimiter,dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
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
