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
run('npx',['electron-builder','--mac','dmg','--arm64'],desktop,{
  ...process.env,
  CSC_IDENTITY_AUTO_DISCOVERY:'false',
});

const dist=join(desktop,'dist');
mkdirSync(dist,{recursive:true});
const found=readdirSync(dist).find((name)=>name.endsWith('.dmg'));
if(!found){
  console.error('dmg not found in',dist);
  process.exit(1);
}
const target=join(dist,'ArbDesk-arm64.dmg');
if(found!=='ArbDesk-arm64.dmg')copyFileSync(join(dist,found),target);
if(!existsSync(target)){
  console.error('failed to produce ArbDesk-arm64.dmg');
  process.exit(1);
}
console.log('built',target);
