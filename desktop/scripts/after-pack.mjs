import {execFileSync} from 'node:child_process';
import {join} from 'node:path';

export default async function afterPack(context){
  if(context.electronPlatformName!=='darwin')return;
  const appName=context.packager.appInfo.productFilename;
  const appPath=join(context.appOutDir,`${appName}.app`);
  execFileSync('codesign',['--force','--deep','--sign','-',appPath],{stdio:'inherit'});
}
