import {app,BrowserWindow,ipcMain,safeStorage,shell,dialog} from 'electron';
import {spawn} from 'node:child_process';
import {existsSync,mkdirSync,readFileSync,writeFileSync,unlinkSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {homedir} from 'node:os';

const __dirname=dirname(fileURLToPath(import.meta.url));

function dataDir(){
  if(process.env.ARBDESK_DATA_DIR)return process.env.ARBDESK_DATA_DIR;
  if(process.platform==='darwin')return join(homedir(),'Library','Application Support','ArbDesk');
  return join(homedir(),'.arbdesk');
}

function resourceRoot(){
  return app.isPackaged?process.resourcesPath:join(__dirname,'..');
}

function engineEntry(){
  return join(resourceRoot(),'engine','server.mjs');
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

function logEngine(chunk){
  const text=chunk.toString();
  process.stdout.write(text);
}

async function waitForReady(proc,timeoutMs=20000){
  const started=Date.now();
  let buf='';
  return await new Promise((resolve,reject)=>{
    const onData=(chunk)=>{
      buf+=chunk.toString();
      const match=buf.match(/ARBDESK_READY\s+(http:\/\/127\.0\.0\.1:\d+)/);
      if(match){
        cleanup();
        resolve(match[1]);
      }
    };
    const onExit=(code)=>{
      cleanup();
      reject(new Error('engine exited '+code+'\n'+buf));
    };
    const timer=setTimeout(()=>{
      cleanup();
      reject(new Error('engine start timeout\n'+buf));
    },timeoutMs);
    function cleanup(){
      clearTimeout(timer);
      proc.stdout?.off('data',onData);
      proc.off('exit',onExit);
    }
    proc.stdout?.on('data',onData);
    proc.on('exit',onExit);
    if(Date.now()-started>timeoutMs)onExit('timeout');
  });
}

async function startEngine(){
  mkdirSync(dataDir(),{recursive:true});
  const entry=engineEntry();
  if(!existsSync(entry))throw new Error('engine missing: '+entry);
  engineProc=spawn(process.execPath,[entry],{
    cwd:dirname(entry),
    env:{
      ...process.env,
      ELECTRON_RUN_AS_NODE:'1',
      ARBDESK_DATA_DIR:dataDir(),
      ARBDESK_UI_DIR:uiDir(),
      ARBDESK_PORT:process.env.ARBDESK_PORT||'0',
    },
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
  engineUrl=await waitForReady(engineProc);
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
    backgroundColor:'#0b0d10',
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

ipcMain.handle('arbdesk:open-data-dir',async()=>{
  mkdirSync(dataDir(),{recursive:true});
  await shell.openPath(dataDir());
  return {ok:true,dataDir:dataDir()};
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
    createWindow();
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
