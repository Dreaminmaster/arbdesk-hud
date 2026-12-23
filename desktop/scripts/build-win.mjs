import {spawnSync} from 'node:child_process';
import {existsSync,readdirSync,copyFileSync,mkdirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';

const root=dirname(fileURLToPath(import.meta.url));
const desktop=join(root,'..');
const engine=join(desktop,'engine');

function run(cmd,args,cwd=desktop,env=process.env){
  const res=spawnSync(cmd,args,{cwd,stdio:'inherit',env,shell:process.platform==='win32'});
  if(res.status!==0)process.exit(res.status||1);
}

run('npm',['ci','--omit=dev'],engine);
run('npm',['ci'],desktop);
run('node',['scripts/vendor-charts.mjs'],desktop);
if(!existsSync(join(engine,'node_modules','ccxt','package.json'))){
  console.error('engine/node_modules/ccxt missing; Windows package would not run');
  process.exit(1);
}
run('npx',['electron-builder','--win','portable','nsis','--x64'],desktop,{
  ...process.env,
  CSC_IDENTITY_AUTO_DISCOVERY:'false',
});

const dist=join(desktop,'dist');
mkdirSync(dist,{recursive:true});
const names=readdirSync(dist);
const portable=names.find((name)=>/Portable.*\.exe$/i.test(name)||name==='ArbDesk-Portable-x64.exe');
const setup=names.find((name)=>/Setup.*\.exe$/i.test(name)||name==='ArbDesk-Setup-x64.exe');
if(!portable||!setup){
  console.error('windows artifacts missing',names);
  process.exit(1);
}
if(portable!=='ArbDesk-Portable-x64.exe')copyFileSync(join(dist,portable),join(dist,'ArbDesk-Portable-x64.exe'));
if(setup!=='ArbDesk-Setup-x64.exe')copyFileSync(join(dist,setup),join(dist,'ArbDesk-Setup-x64.exe'));
if(!existsSync(join(dist,'ArbDesk-Portable-x64.exe'))||!existsSync(join(dist,'ArbDesk-Setup-x64.exe'))){
  console.error('failed to produce Windows executables');
  process.exit(1);
}
console.log('built',join(dist,'ArbDesk-Portable-x64.exe'));
console.log('built',join(dist,'ArbDesk-Setup-x64.exe'));
