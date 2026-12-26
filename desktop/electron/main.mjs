import {app,BrowserWindow,ipcMain,safeStorage,shell,dialog,powerMonitor} from 'electron';
import {spawn} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,writeFileSync,unlinkSync,statSync,renameSync} from 'node:fs';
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
      const ok=await trader.webContents.executeJavaScript("window.broker.call('status').then(s=>!s.armed&&!s.uid&&document.getElementById('env').value==='demo')");
      if(!ok)throw Error('Trade IPC check failed');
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

let trader,broker;
function stopTrading(why){
  broker?.pause(why);
  if(mainWindow&&!mainWindow.isDestroyed())mainWindow.webContents.send('orders:light',false);
}
async function openOrders(event){
  if(event.sender!==mainWindow?.webContents)return;
  if(trader){trader.show();trader.focus();return}
  const {Broker}=await import(pathToFileURL(join(bundledEngineDir(),'lib/broker.mjs')).href);
  if(trader)return;
  broker??=new Broker(dataDir());
  trader=new BrowserWindow({width:1060,height:920,minWidth:900,minHeight:650,backgroundColor:'#0c1016',
    webPreferences:{preload:join(__dirname,'trader.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true,devTools:false}});
  trader.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  trader.webContents.on('will-navigate',e=>e.preventDefault());
  trader.webContents.on('render-process-gone',()=>stopTrading('交易窗口异常，已暂停'));
  trader.webContents.on('did-start-loading',()=>stopTrading('交易窗口重新载入，自动委托暂停'));
  trader.on('closed',()=>{stopTrading('交易窗口关闭，已暂停');trader=null;if(!broker.busy)broker=null});
  await trader.loadFile(join(__dirname,'trader.html'));
}
ipcMain.handle('orders:open',openOrders);
ipcMain.handle('orders:control',async(event,action,d)=>{
  if(!broker||event.sender!==trader?.webContents||event.senderFrame!==trader.webContents.mainFrame)throw Error('窗口无效');
  if(action==='disconnect'){
    if(!broker.busy&&!broker.armed)broker=new broker.constructor(dataDir());
    return broker.status();
  }
  if(!['status','arm','connect','refresh','pause','close','ack'].includes(action))throw Error('未知操作');
  const result=await broker.run(action,d);
  if(mainWindow&&!mainWindow.isDestroyed())mainWindow.webContents.send('orders:light',result.env==='live'&&result.armed);
  return result;
});
setInterval(()=>{if(trader&&broker?.armed&&!broker.busy)void broker.run('refresh')},20000).unref();
app.whenReady().then(()=>powerMonitor.on('suspend',()=>stopTrading('电脑休眠，已暂停。请重新核对')));
app.on('before-quit',()=>stopTrading('退出应用'));
