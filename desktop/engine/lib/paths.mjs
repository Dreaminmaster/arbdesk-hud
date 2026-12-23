import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {mkdirSync} from 'node:fs';

export function resolveDataDir(){
  const override=String(process.env.ARBDESK_DATA_DIR||'').trim();
  if(override)return resolve(override);
  if(process.platform==='darwin')return join(homedir(),'Library','Application Support','ArbDesk');
  if(process.platform==='win32')return join(process.env.APPDATA||join(homedir(),'AppData','Roaming'),'ArbDesk');
  return join(homedir(),'.arbdesk');
}

export function ensureDataDir(dir=resolveDataDir()){
  mkdirSync(dir,{recursive:true});
  mkdirSync(join(dir,'logs'),{recursive:true});
  return dir;
}

export function sqlitePath(dir=resolveDataDir()){
  return join(dir,'arbdesk.sqlite');
}

export function strategiesDir(dir=resolveDataDir()){
  return join(dir,'strategies');
}

export function ensureStrategiesDir(dir=resolveDataDir()){
  const target=strategiesDir(ensureDataDir(dir));
  mkdirSync(target,{recursive:true});
  return target;
}
