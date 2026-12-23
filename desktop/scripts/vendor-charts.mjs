import {copyFileSync,existsSync,mkdirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';

const desktop=join(dirname(fileURLToPath(import.meta.url)),'..');
const src=join(desktop,'node_modules','lightweight-charts','dist','lightweight-charts.standalone.production.js');
const destDir=join(desktop,'ui','vendor');
const dest=join(destDir,'lightweight-charts.standalone.production.js');

if(!existsSync(src)){
  console.error('lightweight-charts standalone build missing:',src);
  process.exit(1);
}
mkdirSync(destDir,{recursive:true});
copyFileSync(src,dest);
console.log('vendored',dest);
