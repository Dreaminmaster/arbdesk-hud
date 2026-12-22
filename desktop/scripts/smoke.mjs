import {spawn} from 'node:child_process';
import {existsSync,mkdirSync,rmSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';

const __dirname=dirname(fileURLToPath(import.meta.url));
const desktop=join(__dirname,'..');
const engineDir=join(desktop,'engine');
const uiDir=join(desktop,'ui');
const dataDir=join('/tmp',`arbdesk-desktop-smoke-${Date.now()}`);
mkdirSync(dataDir,{recursive:true});

function assert(cond,message){
  if(!cond)throw new Error(message);
}

function wait(ms){return new Promise((r)=>setTimeout(r,ms))}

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
  for(let i=0;i<80;i++){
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
  assert(meta.cfg?.mode==='demo','expected demo boot');
  assert(meta.desktop?.dataDir===dataDir,'data dir mismatch');
  assert(meta.desktop?.sqlitePath===join(dataDir,'arbdesk.sqlite'),'sqlite path mismatch');
  assert(existsSync(join(dataDir,'arbdesk.sqlite')),'sqlite file missing');

  let snap=null;
  for(let i=0;i<40;i++){
    snap=await fetch(origin+'/api/state',{headers}).then((r)=>r.json());
    if(snap.ready&&Array.isArray(snap.books)&&snap.books.length)break;
    await wait(150);
  }
  assert(snap?.ready===true,'engine not ready');
  assert(snap.books.length>0,'demo books missing');
  assert(Array.isArray(snap.rows),'routes missing');

  const started=await fetch(origin+'/api/start',{
    method:'POST',headers:postHeaders,
    body:JSON.stringify({cfg:{...meta.cfg,mode:'demo'},keys:{},remember:false}),
  }).then((r)=>r.json());
  assert(started.cfg?.mode==='demo','start failed: '+JSON.stringify(started));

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
  assert(desktopInfo.dataDir===dataDir,'desktop endpoint data dir mismatch');

  const settings=await fetch(origin+'/api/desktop/settings',{
    method:'POST',headers:postHeaders,
    body:JSON.stringify({httpProxy:'',httpsProxy:'',telemetryEnabled:false,telemetryUrl:'https://arbdesk-hud.vercel.app/api/telemetry'}),
  }).then((r)=>r.json());
  assert(settings.settings?.telemetryEnabled===false,'desktop settings failed');

  const css=await fetch(origin+'/styles.css');
  assert(css.ok,'styles missing');
  const js=await fetch(origin+'/app.js');
  assert(js.ok,'app.js missing');

  console.log('desktop smoke ok',{origin,books:snap.books.length,routes:snap.routeCount,dataDir});
}catch(error){
  console.error(error);
  console.error(output);
  process.exitCode=1;
}finally{
  child.kill('SIGTERM');
  await wait(300);
  try{rmSync(dataDir,{recursive:true,force:true})}catch{}
}
