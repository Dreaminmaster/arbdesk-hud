import {spawn} from 'node:child_process';
import {existsSync,writeFileSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {problem} from './exchange.mjs';
import {ensureDataDir,ensureStrategiesDir,resolveDataDir,sqlitePath} from './paths.mjs';

const DEFAULT_TELEMETRY_URL='https://arbdesk-hud.vercel.app/api/telemetry';

export function defaultDesktopSettings(){
  return {
    httpProxy:'',
    httpsProxy:'',
    telemetryEnabled:false,
    telemetryUrl:DEFAULT_TELEMETRY_URL,
  };
}

export function applyProxyEnv(settings={}){
  const http=String(settings.httpProxy||'').trim();
  const https=String(settings.httpsProxy||http).trim();
  if(http){process.env.HTTP_PROXY=http;process.env.http_proxy=http}
  else{delete process.env.HTTP_PROXY;delete process.env.http_proxy}
  if(https){process.env.HTTPS_PROXY=https;process.env.https_proxy=https}
  else{delete process.env.HTTPS_PROXY;delete process.env.https_proxy}
}

export function loadDesktopSettings(db){
  const saved=db.preference('desktop')||{};
  return {...defaultDesktopSettings(),...saved};
}

export function saveDesktopSettings(db,input={}){
  const next={
    ...loadDesktopSettings(db),
    httpProxy:String(input.httpProxy??'').trim(),
    httpsProxy:String(input.httpsProxy??input.httpProxy??'').trim(),
    telemetryEnabled:!!input.telemetryEnabled,
    telemetryUrl:String(input.telemetryUrl||DEFAULT_TELEMETRY_URL).trim()||DEFAULT_TELEMETRY_URL,
  };
  if(next.httpProxy&&!/^https?:\/\//i.test(next.httpProxy))throw problem('代理地址需以 http:// 或 https:// 开头');
  if(next.httpsProxy&&!/^https?:\/\//i.test(next.httpsProxy))throw problem('代理地址需以 http:// 或 https:// 开头');
  if(next.telemetryUrl&&!/^https?:\/\//i.test(next.telemetryUrl))throw problem('看板地址无效');
  db.preference('desktop',next);
  applyProxyEnv(next);
  return next;
}

export function desktopStatus(db,runtime={}){
  const dir=ensureDataDir(resolveDataDir());
  const settings=loadDesktopSettings(db);
  return {
    dataDir:dir,
    sqlitePath:sqlitePath(dir),
    logsDir:join(dir,'logs'),
    platform:process.platform,
    arch:process.arch,
    node:process.version,
    settings:{
      httpProxy:settings.httpProxy,
      httpsProxy:settings.httpsProxy,
      telemetryEnabled:settings.telemetryEnabled,
      telemetryUrl:settings.telemetryUrl,
    },
    telemetry:{
      enabled:!!runtime.telemetry?.enabled,
      lastAt:runtime.telemetry?.lastAt||null,
      lastOk:runtime.telemetry?.lastOk??null,
      lastError:runtime.telemetry?.lastError||null,
      lastStatus:runtime.telemetry?.lastStatus??null,
    },
    hasTelemetryToken:!!runtime.hasTelemetryToken,
  };
}

export function openDataDir(dir=resolveDataDir(),opts={}){
  const root=ensureDataDir(dir);
  const targetName=String(opts?.target||'data').trim()||'data';
  if(targetName!=='data'&&targetName!=='strategies')throw problem('只能打开数据目录或策略目录');
  const target=targetName==='strategies'?ensureStrategiesDir(root):root;
  if(process.platform==='darwin'){
    const proc=spawn('/usr/bin/open',[target],{stdio:'ignore',detached:true});
    proc.on('error',()=>{});
    proc.unref();
  }else if(process.platform==='win32'){
    const proc=spawn('explorer.exe',[target],{stdio:'ignore',detached:true});
    proc.on('error',()=>{});
    proc.unref();
  }
  return {ok:true,dataDir:root,opened:target,target:targetName};
}

export function writeRuntimeFile(dir,payload){
  const path=join(ensureDataDir(dir),'runtime.json');
  writeFileSync(path,JSON.stringify(payload,null,2));
  return path;
}

export function readRuntimeFile(dir=resolveDataDir()){
  const path=join(dir,'runtime.json');
  if(!existsSync(path))return null;
  try{return JSON.parse(readFileSync(path,'utf8'))}catch{return null}
}
