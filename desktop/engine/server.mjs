import {Desk} from './lib/service.mjs';
import {Ledger} from './lib/ledger.mjs';
import {appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {ensureDataDir,resolveDataDir,sqlitePath} from './lib/paths.mjs';
import {writeRuntimeFile} from './lib/desktop.mjs';

const isolated=process.argv.includes('--isolated');
const dataDir=ensureDataDir(resolveDataDir());
const logPath=join(dataDir,'logs','engine.log');

function log(msg){
  const line=`[${new Date().toISOString()}] ${msg}\n`;
  try{appendFileSync(logPath,line)}catch{}
  process.stdout.write(line);
}

const db=new Ledger(isolated?':memory:':sqlitePath(dataDir));
const desk=new Desk(db,{disableAutostart:isolated||process.argv.includes('--fresh')});
const requested=isolated?0:Number(process.env.ARBDESK_PORT||process.env.PORT||17876);
const port=Number.isFinite(requested)?requested:17876;

let closing=false;
async function shutdown(sig){
  if(closing)return;
  closing=true;
  log(`shutdown ${sig||''}`.trim());
  try{await desk.close()}catch(e){log('close error '+(e.message||e))}
  process.exit(0);
}

process.on('SIGINT',()=>shutdown('SIGINT'));
process.on('SIGTERM',()=>shutdown('SIGTERM'));

try{
  const url=await desk.listen(port);
  writeRuntimeFile(dataDir,{
    url,
    port:desk.server.address().port,
    pid:process.pid,
    dataDir,
    sqlitePath:isolated?':memory:':sqlitePath(dataDir),
    startedAt:new Date().toISOString(),
  });
  log(`ARBDESK_READY ${url}`);
  log(`data ${dataDir}`);
}catch(e){
  if(e.code==='EADDRINUSE')log('port in use');
  else log('startup failed '+(e.message||e));
  process.exit(1);
}
