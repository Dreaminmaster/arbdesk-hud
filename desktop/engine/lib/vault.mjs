import {createCipheriv,createDecipheriv,randomBytes} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {ensureDataDir,resolveDataDir} from './paths.mjs';
import {problem} from './exchange.mjs';

export const canRemember=true;

function keyPath(){
  return join(ensureDataDir(resolveDataDir()),'vault.key');
}

function loadKey(){
  const path=keyPath();
  if(!existsSync(path))writeFileSync(path,randomBytes(32),{mode:0o600});
  const key=readFileSync(path);
  if(key.length!==32)throw problem('本地密钥无效');
  return key;
}

export function seal(value){
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',loadKey(),iv);
  const enc=Buffer.concat([cipher.update(JSON.stringify(value),'utf8'),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),enc]).toString('base64url');
}

export function unseal(payload){
  if(!payload||typeof payload!=='string')throw problem('本地凭证缺失');
  const buf=Buffer.from(payload,'base64url');
  if(buf.length<29)throw problem('本地凭证损坏');
  const iv=buf.subarray(0,12),tag=buf.subarray(12,28),data=buf.subarray(28);
  const decipher=createDecipheriv('aes-256-gcm',loadKey(),iv);
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(data),decipher.final()]).toString('utf8'));
}
