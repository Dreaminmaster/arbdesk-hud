import {existsSync,lstatSync,readFileSync,statSync,symlinkSync} from 'node:fs';
import {delimiter,isAbsolute,join,resolve} from 'node:path';

const DEFAULT_READY_PATTERN='ARBDESK_READY\\s+(http://127\\.0\\.0\\.1:\\d+)';

export function bundledEngineDir(resourceRoot){
  return join(resourceRoot,'engine');
}

export function dataEngineDir(dataDir){
  return join(dataDir,'engine');
}

export function dirExists(path){
  try{return statSync(path).isDirectory()}catch{return false}
}

export function engineDirLooksActive(dir){
  return existsSync(join(dir,'runtime.json'))||existsSync(join(dir,'server.mjs'));
}

export function resolveActiveEngineDir({envEngineDir,dataDir,resourceRoot}={}){
  const bundled=resolve(bundledEngineDir(resourceRoot));
  const override=String(envEngineDir||'').trim();
  if(override){
    const resolved=resolve(override);
    if(dirExists(resolved))return resolved;
  }
  const local=resolve(dataEngineDir(dataDir));
  if(dirExists(local)&&engineDirLooksActive(local))return local;
  return bundled;
}

export function engineInfo({activeEngineDir,bundledEngineDir,dataDir}){
  return {
    activeEngineDir,
    bundledEngineDir,
    overrideActive:resolve(activeEngineDir)!==resolve(bundledEngineDir),
    dataDir,
  };
}

export function readEngineRuntime(engineDir){
  const path=join(engineDir,'runtime.json');
  if(!existsSync(path))return null;
  try{
    const parsed=JSON.parse(readFileSync(path,'utf8'));
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('runtime.json must be an object');
    return parsed;
  }catch(e){
    throw new Error('invalid runtime.json in '+engineDir+': '+(e.message||e));
  }
}

export function nodePathWithBundled(existing,bundledNodeModules){
  const parts=String(existing||'').split(delimiter).map((part)=>part.trim()).filter(Boolean);
  if(bundledNodeModules&&!parts.includes(bundledNodeModules))parts.unshift(bundledNodeModules);
  return parts.join(delimiter);
}

export function ensureBundledNodeModules(activeEngineDir,bundledDir){
  if(resolve(activeEngineDir)===resolve(bundledDir))return false;
  const target=resolve(activeEngineDir,'node_modules');
  const source=resolve(bundledDir,'node_modules');
  if(!dirExists(source))return false;
  try{
    const stat=lstatSync(target);
    if(stat)return false;
  }catch{}
  symlinkSync(source,target,process.platform==='win32'?'junction':'dir');
  return true;
}

function requiredEngineEnv({dataDir,uiDir,port,activeEngineDir,bundledDir}){
  return {
    ARBDESK_DATA_DIR:dataDir,
    ARBDESK_UI_DIR:uiDir,
    ARBDESK_PORT:port||'0',
    ARBDESK_BUNDLED_ENGINE_DIR:bundledDir,
    ARBDESK_ACTIVE_ENGINE_DIR:activeEngineDir,
  };
}

function resolveCwd(activeEngineDir,cwd){
  const value=String(cwd||'.').trim()||'.';
  return isAbsolute(value)?value:resolve(activeEngineDir,value);
}

export function resolveEngineLaunch({
  activeEngineDir,
  bundledDir,
  dataDir,
  uiDir,
  port,
  execPath,
  baseEnv={},
}={}){
  const runtime=readEngineRuntime(activeEngineDir);
  const shared={
    ...baseEnv,
    ...requiredEngineEnv({dataDir,uiDir,port,activeEngineDir,bundledDir}),
  };
  const readyPattern=String(runtime?.readyPattern||'').trim();
  const url=String(runtime?.url||'').trim();
  const command=String(runtime?.command||'').trim();

  if(runtime&&command){
    return {
      command,
      args:Array.isArray(runtime.args)?runtime.args.map(String):[],
      cwd:resolveCwd(activeEngineDir,runtime.cwd),
      env:{
        ...shared,
        ...(runtime.env&&typeof runtime.env==='object'?runtime.env:{}),
        ...requiredEngineEnv({dataDir,uiDir,port,activeEngineDir,bundledDir}),
      },
      readyPattern,
      url,
      runtime,
      defaultNode:false,
    };
  }

  const entry=join(activeEngineDir,'server.mjs');
  return {
    command:execPath,
    args:[entry],
    cwd:activeEngineDir,
    env:{
      ...shared,
      ELECTRON_RUN_AS_NODE:'1',
      NODE_PATH:nodePathWithBundled(baseEnv.NODE_PATH,join(bundledDir,'node_modules')),
    },
    readyPattern,
    url,
    runtime,
    defaultNode:true,
    entry,
  };
}

function compileReadyPattern(pattern){
  const source=String(pattern||'').trim()||DEFAULT_READY_PATTERN;
  return new RegExp(source);
}

async function probeUrl(url){
  try{
    const res=await fetch(url,{signal:AbortSignal.timeout(1000)});
    return !!res;
  }catch{
    return false;
  }
}

export async function waitForEngineReady(proc,{readyPattern='',url='',timeoutMs=20000}={}){
  const wantUrl=String(url||'').trim();
  const patternSource=String(readyPattern||'').trim();
  const waitForHttp=!!wantUrl&&!patternSource;
  const pattern=waitForHttp?null:compileReadyPattern(patternSource);
  const started=Date.now();
  let buf='';

  return await new Promise((resolve,reject)=>{
    let settled=false;
    const finish=(err,value)=>{
      if(settled)return;
      settled=true;
      cleanup();
      if(err)reject(err);
      else resolve(value);
    };
    const onData=(chunk)=>{
      buf+=chunk.toString();
      if(!pattern)return;
      const match=buf.match(pattern);
      if(!match)return;
      const readyUrl=match[1]||wantUrl;
      if(!readyUrl){
        finish(new Error('engine ready but URL missing\n'+buf));
        return;
      }
      finish(null,readyUrl);
    };
    const onExit=(code)=>{
      finish(new Error('engine exited '+code+'\n'+buf));
    };
    const timer=setTimeout(()=>{
      finish(new Error('engine start timeout\n'+buf));
    },timeoutMs);
    const poll=waitForHttp?setInterval(async()=>{
      if(Date.now()-started>timeoutMs)return;
      if(await probeUrl(wantUrl))finish(null,wantUrl);
    },100):null;
    function cleanup(){
      clearTimeout(timer);
      if(poll)clearInterval(poll);
      proc.stdout?.off('data',onData);
      proc.off('exit',onExit);
    }
    proc.stdout?.on('data',onData);
    proc.on('exit',onExit);
    if(waitForHttp)void probeUrl(wantUrl).then((ok)=>{if(ok)finish(null,wantUrl)});
  });
}
