// Run against the engine in the mounted DMG, or an unpacked desktop/ tree.
import assert from 'node:assert/strict';
import {readFileSync,mkdtempSync,mkdirSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {tmpdir} from 'node:os';
const res=resolve(process.argv[2]||'.');
process.env.ARBDESK_TRADE_BUILD='1';
const {Broker}=await import(pathToFileURL(join(res,'engine/lib/broker.mjs')).href);
assert.equal(new Broker(res).armed,false);
const root=mkdtempSync(join(tmpdir(),'arbdesk-check-'));
const dataDir=join(root,'ArbDesk Preview'),legacy=join(root,'ArbDesk');
mkdirSync(dataDir);mkdirSync(join(legacy,'strategies'),{recursive:true});
writeFileSync(join(legacy,'strategies','sample.json'),'{"enabled":true,"mode":"live"}');
writeFileSync(join(legacy,'credentials.bin'),'test sentinel');
Object.assign(process.env,{ARBDESK_PREVIEW:'1',ARBDESK_DATA_DIR:dataDir,ARBDESK_LEGACY_DIR:legacy,ARBDESK_UI_DIR:join(res,'ui')});
const load=name=>import(pathToFileURL(join(res,'engine/lib',name+'.mjs')).href);
const {Desk}=await load('service'),{Ledger}=await load('ledger');
const {OkxPublicClient}=await load('v2-paper-engine');
const day=86400000,midnight=Math.floor(Date.now()/day)*day;
if(!process.argv.includes('--public')){
  process.env.ARBDESK_OFFLINE_CHECK='1';
  OkxPublicClient.prototype.getInstruments=async syms=>Object.fromEntries(syms.map(s=>[s,{state:'live',ctValCcy:s.slice(0,3),ctVal:s.startsWith('BTC')?.01:.1,ctMult:1,lotSz:.01,minSz:.01}]));
  OkxPublicClient.prototype.getTickers=async syms=>Object.fromEntries(syms.map(s=>[s,{bid:1999.9,ask:2000,ts:Date.now()}]));
  OkxPublicClient.prototype.get=async()=>Array.from({length:98},(_,i)=>[midnight-(i+1)*day,2000,2001,1999,2000,0,0,0,'1']);
}
const open=()=>new Desk(new Ledger(join(dataDir,'arbdesk.sqlite')));
let desk=open();
try{
  const url=await desk.listen(0);
  const html=await (await fetch(url)).text();
  assert.match(html,/view-risk/);assert.match(html,/btn-import-cartridge/);
  const token=html.match(/name="arbdesk-session" content="([^"]+)"/)[1];
  async function request(path,body,code=200){
    const r=await fetch(url+'/api/'+path,{headers:{origin:url,'x-arbdesk':token,'content-type':'application/json'},method:body?'POST':'GET',body:JSON.stringify(body)});
    const j=await r.json();assert.equal(r.status,code,JSON.stringify(j).slice(0,200));return j;
  }
  for(let i=0;i<45&&!desk.fast.hud;i++)await new Promise(r=>setTimeout(r,1000));
  const snap=await request('state');
  assert.equal(snap.mode,'paper');assert.equal(snap.ready,true,desk.fast.lastError);
  assert.equal(snap.cartridges.length,5);
  assert.deepEqual(snap.cartridges.filter(c=>c.enabled).map(c=>c.id),['v4-trend']);
  assert.equal(snap.labNotes.length,2);console.log(snap.labNotes);
  assert.ok(existsSync(join(dataDir,'original-settings/sample.json')));
  assert.ok(!existsSync(join(dataDir,'credentials.bin')));
  assert.equal((await request('pnl')).summary.equity,54);
  await request('start',{cfg:{mode:'live'}},400);
  await request('strategies/update',{id:'v4-trend',mode:'live'},400);
  await request('pause',{});
  const old=await request('strategies/export?id=v2-trend-1d');
  old.cartridge.params.breakoutDays=26;
  old.cartridge.mode='live';
  const migrated=await request('strategies/import',{content:old});
  assert.equal(migrated.cartridge.params.breakoutDays,26);
  assert.equal(migrated.cartridge.mode,'paper');
  assert.equal(migrated.cartridge.enabled,false);
  const bundle=await request('strategies/export?id=v4-trend');
  bundle.cartridge.id='test-import';bundle.cartridge.entry='./test-import.mjs';
  bundle.cartridge.mode='live';bundle.scriptFilename='test-import.mjs';
  await request('strategies/import',{content:bundle},400);
  const imported=await request('strategies/import',{content:bundle,trustedScript:true});
  assert.equal(imported.cartridge.enabled,false);assert.equal(imported.cartridge.mode,'paper');
  await request('strategies/delete',{id:'test-import'});
  await request('strategies/update',{id:'v4-trend',enabled:false});
  await request('strategies/update',{id:'v5-adaptive',enabled:true});
  await request('resume',{});
  await desk.cartridgeRuntime.evaluateAll();
  assert.equal(desk.cartridgeRuntime.runtime.get('v5-adaptive').lastError,null);
  await request('pause',{});
  await desk.close();desk=open();await desk.listen(0);
  assert.equal(desk.engine.running,false);
  assert.deepEqual(desk.cartridges.list().filter(c=>c.enabled).map(c=>c.id),['v5-adaptive']);
  assert.equal(readFileSync(join(legacy,'credentials.bin'),'utf8'),'test sentinel');
  console.log('PASS preview engine, policy, import, export, switch, persistence and backup');
}finally{
  await desk.close();rmSync(root,{recursive:true,force:true});
}
