import {app,BrowserWindow,ipcMain,safeStorage,shell,dialog,powerMonitor} from 'electron';
import {spawn} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,writeFileSync,unlinkSync,statSync,renameSync} from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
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
  if(process.env.ARBDESK_DATA_DIR)return process.env.ARBDESK_DATA_DIR;
  if(process.platform==='darwin')return join(homedir(),'Library','Application Support','ArbDesk');
  if(process.platform==='win32')return join(process.env.APPDATA||join(homedir(),'AppData','Roaming'),'ArbDesk');
  return join(homedir(),'.arbdesk');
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
  resolvedActiveEngineDir=activeEngineDir();
  const launch=resolveEngineLaunch({
    activeEngineDir:resolvedActiveEngineDir,
    bundledDir:resolvedBundledEngineDir,
    dataDir:dataDir(),
    uiDir:uiDir(),
    port:process.env.ARBDESK_PORT||'0',
    execPath:process.execPath,
    baseEnv:process.env,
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
    title:'ArbDesk',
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

async function restoreSavedLive(){
  const saved=readSavedCredentials();
  if(!saved)return;
  const meta=await engineApi('/api/meta');
  if(meta.cfg?.mode==='live'&&(meta.connected||[]).length)return;
  const last=meta.lastLive;
  if(!last||last.mode!=='live')return;
  const keys={};
  for(const venue of last.venues||['okx']){
    if(saved[venue])keys[venue]=saved[venue];
  }
  if(!Object.keys(keys).length)return;
  await engineApi('/api/start',{method:'POST',body:{cfg:last,keys,remember:true,useSaved:false}});
}

async function recoverEngine(){
  try{await engineApi('/api/recover',{method:'POST',body:{}})}catch{}
}

function readSavedCredentials(){
  const file=credPath();
  if(!existsSync(file)||!safeStorage.isEncryptionAvailable())return null;
  try{
    const buf=readFileSync(file);
    return JSON.parse(safeStorage.decryptString(buf));
  }catch{
    return null;
  }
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
ipcMain.handle('arbdesk:save-credentials',async(_e,payload)=>{
  if(!safeStorage.isEncryptionAvailable())throw new Error('本机无法加密保存');
  mkdirSync(dataDir(),{recursive:true});
  const encrypted=safeStorage.encryptString(JSON.stringify(payload||{}));
  writeFileSync(credPath(),encrypted);
  return {ok:true};
});
ipcMain.handle('arbdesk:load-credentials',async()=>readSavedCredentials());
ipcMain.handle('arbdesk:clear-credentials',async()=>{
  try{unlinkSync(credPath())}catch{}
  return {ok:true};
});

app.setName('ArbDesk');
app.whenReady().then(async()=>{
  try{
    await startEngine();
    try{await restoreSavedLive()}catch{}
    createWindow();
    powerMonitor.on('resume',()=>{void recoverEngine()});
    powerMonitor.on('unlock-screen',()=>{void recoverEngine()});
  }catch(e){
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
