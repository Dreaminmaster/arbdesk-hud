import {app,BrowserWindow,ipcMain,safeStorage,shell,dialog,powerMonitor} from 'electron';
import {spawn} from 'node:child_process';
import {readdirSync,existsSync,mkdirSync,readFileSync,writeFileSync,unlinkSync,statSync,renameSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {homedir} from 'node:os';
import {
  bundledEngineDir as bundledEngineDirFromRoot,
  engineInfo,
  ensureBundledNodeModules,
  resolveActiveEngineDir,
  resolveEngineLaunch,
  waitForEngineReady,
} from './engine-runtime.mjs';

const __dirname=dirname(fileURLToPath(import.meta.url));

function dataDir(){
  return join(app.getPath('appData'),'ArbDesk Trade');
}

function resourceRoot(){
  return app.isPackaged?process.resourcesPath:join(__dirname,'..');
}

function bundledEngineDir(){
  return bundledEngineDirFromRoot(resourceRoot());
}

function activeEngineDir(){
  return resolveActiveEngineDir({
    envEngineDir:process.env.ARBDESK_ENGINE_DIR,
    dataDir:dataDir(),
    resourceRoot:resourceRoot(),
  });
}

function uiDir(){
  return join(resourceRoot(),'ui');
}

function credPath(){
  return join(dataDir(),'credentials.bin');
}

let mainWindow=null;
let engineProc=null;
let engineUrl='';
let quitting=false;
let resolvedActiveEngineDir='';
let resolvedBundledEngineDir='';

function logEngine(chunk){
  const text=chunk.toString();
  process.stdout.write(text);
}

async function startEngine(){
  mkdirSync(dataDir(),{recursive:true});
  resolvedBundledEngineDir=bundledEngineDir();
  resolvedActiveEngineDir=resolvedBundledEngineDir;
  const launch=resolveEngineLaunch({
    activeEngineDir:resolvedActiveEngineDir,
    bundledDir:resolvedBundledEngineDir,
    dataDir:dataDir(),
    uiDir:uiDir(),
    port:'0',
    execPath:process.execPath,
    baseEnv:{...process.env,ARBDESK_PREVIEW:'1',ARBDESK_TRADE_BUILD:'1',ARBDESK_LEGACY_DIR:join(app.getPath('appData'),'ArbDesk'),ARBDESK_PAPER_LAB:'0',
      TELEMETRY_WRITE_TOKEN:'',TELEMETRY_URL:'',ARBDESK_PORT:'0'},
  });
  if(launch.defaultNode){
    if(!existsSync(launch.entry))throw new Error('engine missing: '+launch.entry);
    ensureBundledNodeModules(resolvedActiveEngineDir,resolvedBundledEngineDir);
  }
  engineProc=spawn(launch.command,launch.args,{
    cwd:launch.cwd,
    env:launch.env,
    stdio:['ignore','pipe','pipe'],
  });
  engineProc.stdout.on('data',logEngine);
  engineProc.stderr.on('data',logEngine);
  engineProc.on('exit',(code)=>{
    engineProc=null;
    if(!quitting&&mainWindow){
      dialog.showErrorBox('ArbDesk','本地引擎已退出 ('+code+')');
    }
  });
  engineUrl=await waitForEngineReady(engineProc,{
    readyPattern:launch.readyPattern,
    url:launch.url,
  });
}

async function stopEngine(){
  if(!engineProc)return;
  const proc=engineProc;
  engineProc=null;
  await new Promise((resolve)=>{
    const timer=setTimeout(()=>{
      try{proc.kill('SIGKILL')}catch{}
      resolve();
    },4000);
    proc.once('exit',()=>{clearTimeout(timer);resolve()});
    try{proc.kill('SIGTERM')}catch{clearTimeout(timer);resolve()}
  });
}

function createWindow(){
  mainWindow=new BrowserWindow({
    width:1440,
    height:920,
    minWidth:1180,
    minHeight:760,
    backgroundColor:'#0b0e11',
    title:'ArbDesk Trade · 模拟工作台',
    autoHideMenuBar:true,
    titleBarStyle:process.platform==='darwin'?'hiddenInset':'default',
    trafficLightPosition:{x:14,y:16},
    webPreferences:{
      preload:join(__dirname,'preload.cjs'),
      contextIsolation:true,
      nodeIntegration:false,
      sandbox:true,
    },
  });
  mainWindow.loadURL(engineUrl);
  mainWindow.on('closed',()=>{mainWindow=null});
}

let sessionToken='';

async function engineSession(){
  if(sessionToken)return sessionToken;
  const html=await fetch(engineUrl+'/').then((r)=>r.text());
  sessionToken=html.match(/name="arbdesk-session" content="([^"]+)"/)?.[1]||'';
  return sessionToken;
}

async function engineApi(path,{method='GET',body}={}){
  const token=await engineSession();
  const headers={'X-ArbDesk':token};
  const opts={method,headers};
  if(body!==undefined){
    headers['Content-Type']='application/json';
    headers.Origin=engineUrl;
    opts.body=JSON.stringify(body);
  }
  const res=await fetch(engineUrl+path,opts);
  const data=await res.json().catch(()=>({}));
  if(!res.ok)throw new Error(data.error||('HTTP '+res.status));
  return data;
}

async function recoverEngine(){
  try{await engineApi('/api/recover',{method:'POST',body:{}})}catch{}
}

const STRATEGY_FILE_MAX_BYTES=2*1024*1024;

function strategiesDir(){
  return join(dataDir(),'strategies');
}

function sanitizeSuggestedName(name){
  const raw=String(name??'').replace(/\\/g,'/');
  let base=basename(raw).replace(/[\\/]/g,'').trim();
  if(!base||base==='.'||base==='..')return 'strategy-cartridge.json';
  return base;
}

ipcMain.handle('arbdesk:open-data-dir',async()=>{
  mkdirSync(dataDir(),{recursive:true});
  await shell.openPath(dataDir());
  return {ok:true,dataDir:dataDir()};
});
ipcMain.handle('arbdesk:open-strategies-dir',async()=>{
  try{
    const dir=strategiesDir();
    mkdirSync(dir,{recursive:true});
    const error=await shell.openPath(dir);
    if(error)return {ok:false,error};
    return {ok:true,path:dir};
  }catch(e){
    return {ok:false,error:String(e.message||e)};
  }
});
ipcMain.handle('arbdesk:pick-strategy-file',async()=>{
  const result=await dialog.showOpenDialog(mainWindow||undefined,{
    properties:['openFile'],
    filters:[{name:'Strategy Cartridge',extensions:['json','mjs']}],
  });
  if(result.canceled||!result.filePaths?.length)return {canceled:true};
  const filePath=result.filePaths[0];
  const size=statSync(filePath).size;
  if(size>STRATEGY_FILE_MAX_BYTES)throw new Error('策略文件超过 2MB');
  const content=readFileSync(filePath,'utf8');
  return {canceled:false,fileName:basename(filePath),content};
});
ipcMain.handle('arbdesk:export-strategy-file',async(_e,payload={})=>{
  const safeName=sanitizeSuggestedName(payload?.suggestedName);
  const result=await dialog.showSaveDialog(mainWindow||undefined,{
    defaultPath:safeName,
    filters:[{name:'Strategy Cartridge JSON',extensions:['json']}],
  });
  if(result.canceled||!result.filePath)return {canceled:true};
  const filePath=result.filePath;
  const tmp=filePath+'.tmp';
  const content=typeof payload?.content==='string'?payload.content:JSON.stringify(payload?.content??{},null,2);
  writeFileSync(tmp,content,'utf8');
  try{
    renameSync(tmp,filePath);
  }catch{
    try{unlinkSync(filePath)}catch{}
    renameSync(tmp,filePath);
  }
  return {canceled:false,filePath};
});
ipcMain.handle('arbdesk:engine-info',async()=>{
  const bundled=resolvedBundledEngineDir||bundledEngineDir();
  const active=resolvedActiveEngineDir||activeEngineDir();
  return engineInfo({activeEngineDir:active,bundledEngineDir:bundled,dataDir:dataDir()});
});
ipcMain.handle('arbdesk:save-credentials',async()=>{throw Error('预览版不接收密钥')});
ipcMain.handle('arbdesk:load-credentials',async()=>null);
ipcMain.handle('arbdesk:clear-credentials',async()=>({ok:true}));

app.setName('ArbDesk Trade');
mkdirSync(dataDir(),{recursive:true});
app.setPath('userData',dataDir());
if(!app.requestSingleInstanceLock())app.exit(0);
app.whenReady().then(async()=>{
  try{
    await startEngine();

    createWindow();
    if(process.argv.includes('--trade-smoke')){
      await openOrders({sender:mainWindow.webContents});
      const ok=await trader.webContents.executeJavaScript("window.broker.call('status').then(s=>!s.armed&&!s.uid&&document.getElementById('env').value==='demo'&&window.broker.call('list').then(a=>a.length>=7))");
      if(!ok)throw Error('Trade IPC check failed');
      const ready=await trader.webContents.executeJavaScript(`(async()=>{
        for(let i=0;i<60&&!document.querySelector('#venue option');i++)await new Promise(r=>setTimeout(r,100));
        document.getElementById('manage').click();
        for(let i=0;i<60&&!document.querySelector('dialog[open]');i++)await new Promise(r=>setTimeout(r,100));
        document.getElementById('sample').click();
        const script=JSON.parse(document.getElementById('source').value);
        const out=await window.broker.call('try',script);
        return document.querySelectorAll('#venue option').length>=3&&out.includes('ETH-USDT-SWAP');
      })()`);
      if(!ready)throw Error('Extension check failed');
      console.log('MODULES_OK');
      console.log('TRADE_WINDOW_OK');
      app.quit();return;
    }
    powerMonitor.on('resume',()=>{void recoverEngine()});
    powerMonitor.on('unlock-screen',()=>{void recoverEngine()});
  }catch(e){
    if(process.argv.includes('--trade-smoke')){console.error(e);app.exit(1);return}
    dialog.showErrorBox('ArbDesk 启动失败',String(e.message||e));
    app.quit();
  }
});

app.on('window-all-closed',()=>{
  if(process.platform!=='darwin')app.quit();
});
app.on('activate',()=>{
  if(!mainWindow&&engineUrl)createWindow();
});
app.on('before-quit',(e)=>{
  if(quitting)return;
  quitting=true;
  if(engineProc){
    e.preventDefault();
    stopEngine().finally(()=>app.exit(0));
  }
});

let trader;
const windows=new Map();
const sessions=()=>Array.from(windows.values());
const lib=name=>import(pathToFileURL(join(bundledEngineDir(),'lib',name+'.mjs')).href);
function lights(){
  if(mainWindow&&!mainWindow.isDestroyed())mainWindow.webContents.send('orders:light',sessions().some(s=>s.b.env==='live'&&s.b.armed));
}
function stopTrading(why){for(const s of sessions())s.b.pause(why);lights()}
function attach(s,Broker){
  const b=new Broker(dataDir());
  b.claim=file=>{
    if(sessions().some(x=>x!==s&&x.file===file))return false;
    s.file=file;return true;
  };
  s.b=b;s.file=null;
}
async function openOrders(event,extra=false){
  if(!extra&&event.sender!==mainWindow?.webContents)return;
  const found=sessions().find(s=>!s.closed);
  if(!extra&&found){found.win.show();found.win.focus();return}
  const {Broker}=await lib('broker.mjs');
  const win=new BrowserWindow({width:1110,height:944,minWidth:920,minHeight:680,backgroundColor:'#0c1016',
    webPreferences:{preload:join(__dirname,'trader.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,devTools:false}});
  trader=win;
  const id=win.webContents.id,s={win,id,closed:false};attach(s,Broker);windows.set(id,s);
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  win.webContents.on('will-navigate',e=>e.preventDefault());
  for(const event of ['render-process-gone','did-start-loading','unresponsive'])win.webContents.on(event,()=>{s.b.pause('窗口状态变化，已暂停');lights()});
  win.on('closed',()=>{s.closed=true;s.b.pause();if(!s.b.busy)windows.delete(id);lights()});
  await win.loadFile(join(__dirname,'trader.html'));
}
ipcMain.handle('orders:open',event=>openOrders(event));
async function control(s,action,d){
  try{return await s.b.run(action,d)}
  finally{if(s.closed&&!s.b.busy)windows.delete(s.id);lights()}
}
function inUse(item){
  const matches=b=>[b.plan,b.model,b.venue].includes(item.id);
  if(sessions().some(({b})=>b.busy||matches(b.status())))return true;
  for(const f of readdirSync(dataDir()).filter(x=>/^orders-.*\.json$/.test(x))){
    const b=JSON.parse(readFileSync(join(dataDir(),f),'utf8'));
    if((b.pending||Object.keys(b.positions||{}).length||b.review)&&matches(b))return true;
  }
  return false;
}
ipcMain.handle('orders:control',async(event,action,d={})=>{
  const s=windows.get(event.sender.id);
  if(!s||s.closed||event.senderFrame!==s.win.webContents.mainFrame)throw Error('窗口无效');
  const b=s.b;
  if(action==='new'){await openOrders(event,true);return}
  if(action==='list')return b.library.list();
  if(action==='try'){
    try{return await (await lib('extensions.mjs')).tryModule(d)}
    catch(e){return e.message}
  }
  if(action==='export'){
    const item=b.library.get(d.type,d.id);
    const r=await dialog.showSaveDialog(s.win,{defaultPath:item.id+'.json',filters:[{name:'JSON',extensions:['json']}]});
    if(!r.canceled&&r.filePath)writeFileSync(r.filePath,JSON.stringify(item,null,2),{mode:0o600});
    return;
  }
  if(['add','replace','delete'].includes(action)){
    try{
      if(b.uid||b.busy)throw Error('请在未连接的窗口管理模块');
      if(action!=='add'&&inUse(d))throw Error('模块使用中，有未决订单或正在检查，请稍后重试');
      return {items:b.library.change(action,d)};
    }catch(e){return {error:e.message}}
  }
  if(action==='disconnect'){
    if(!b.busy&&!b.armed)attach(s,b.constructor);
    lights();return s.b.status();
  }
  if(!['status','arm','connect','refresh','pause','close','ack'].includes(action))throw Error('未知操作');
  return control(s,action,d);
});
setInterval(()=>{for(const s of sessions())if(!s.closed&&s.b.armed&&!s.b.busy)void control(s,'refresh')},20000).unref();
app.whenReady().then(()=>powerMonitor.on('suspend',()=>stopTrading('电脑休眠，已暂停。请重新核对')));
app.on('before-quit',()=>stopTrading('退出应用'));
