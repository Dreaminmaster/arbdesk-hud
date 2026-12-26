import {existsSync,readFileSync,readdirSync,writeFileSync,lstatSync,renameSync,mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {CartridgeManager,atomicWriteJson} from './cartridges.mjs';
import {Feed} from './feed.mjs';
import {fresh} from './verified-orders.mjs';
import {explain} from './local-risk.mjs';

export function initPreview(dir){
  const marker=join(dir,'.preview-v4.json'),folder=join(dir,'strategies');
  if(existsSync(marker))return;
  if(existsSync(folder))throw Error('发现未识别的策略目录，已停止以保护原有文件');
  const stage=mkdtempSync(join(dir,'.seed-'));
  const manager=new CartridgeManager({dataDir:stage});
  for(const c of manager.list())manager.update(c.id,{mode:'paper',enabled:false});
  manager.updateAllocatorSettings({reserveBufferPct:0,idleCapitalSharing:false,drawdownThrottle:true});
  for(const id of ['v4-trend','v5-adaptive']){
    manager.importCartridge({content:readFileSync(new URL('../presets/'+id+'.json',import.meta.url),'utf8')});
  }
  renameSync(join(stage,'strategies'),folder);
  rmSync(stage,{recursive:true});
  atomicWriteJson(marker,{version:4,created:Date.now()});
}
// Copy only strategy definitions. Never execute an old plugin or copy credentials.
export function backupSettings(legacy,dir){
  const dest=join(dir,'original-settings'),src=join(legacy,'strategies');
  if(existsSync(dest)||!existsSync(src)||lstatSync(src).isSymbolicLink())return;
  const stage=mkdtempSync(join(dir,'.backup-'));
  for(const file of readdirSync(src,{withFileTypes:true})){
    if(!file.isFile()||!/^([a-z0-9][a-z0-9._-]{0,79}|\.allocator)\.json$/i.test(file.name))continue;
    const path=join(src,file.name);
    if(lstatSync(path).size>2000000)continue;
    writeFileSync(join(stage,file.name),readFileSync(path),{mode:0o600});
  }
  renameSync(stage,dest);
}
export class PreviewFeed extends Feed {
  async start(){}
  enable(){
    if(this.opening||this.stopped)return;
    this.opening=super.start({}).catch(e=>{this.event('warn',e.message);this.opening=null});
  }
  async reconnectAll(){if(this.opening)await super.reconnectAll()}
}
export function mergeMarket(base,fast){
  const out={risk:fast.risk||{}};
  for(const k of ['quotes','bars1d','bars4h','specs'])out[k]={...base[k],...fast[k]};
  return out;
}
export function notes(fast,budget){
  const m=fast?.market();
  if(fast?.lastError||!m?.risk||Object.keys(m.risk).some(s=>!fresh(m.quotes[s])))return [fast?.lastError||'等待 OKX 完整日线及最新报价'];
  return Object.keys(m.risk).map(s=>explain(m,s,budget,m.risk[s]));
}
export function portfolio(books,market){
  const all=[...books.values()],sum=k=>all.reduce((v,b)=>v+Number(b[k]||0),0);
  const net=sum('netPnlUsd'),equity=54+net,openPositions=[];
  for(const [id,b] of books)for(const [symbol,p] of Object.entries(b.positions)){
    const spec=market.specs?.[symbol];
    openPositions.push({symbol,sleeve:id,side:p.qty>0?'long':'short',qty:p.qty,avgPx:p.avg,
      contractValue:spec?spec.ctVal*(spec.ctMult||1):p.contractValue,markPx:p.markPx,unrealPnlUsd:p.unrealUsd});
  }
  return {realized:sum('realizedPnlUsd'),unrealized:sum('unrealUsd'),fees:sum('feesUsd'),funding:sum('fundingUsd'),
    trades:all.reduce((n,b)=>n+b.fills.length,0),openPositions,blended:{equity,pnlUsd:net,pnlPct:100*net/54,grossUsd:sum('grossUsd')}};
}

export function paperCsv(books){
  const out=[];
  for(const [id,b] of books){
    for(const f of b.fills)out.push([f.ts,id,f.symbol,'fill',f.qty,f.px,f.feeUsd,'',f.reason]);
    for(const f of b.fundingLog||[])out.push([f.ft,id,f.symbol,'funding',f.atSettlement,f.px,'',f.usd,'']);
  }
  function cell(v){
    if(typeof v==='number')return String(v);
    let text=String(v??'');
    if(/^\s*[=+@-]/.test(text))text="'"+text;
    return '"'+text.replaceAll('"','""')+'"';
  }
  return '\uFEFFUTC,策略,合约,类型,张数,价格,手续费,资金费,说明\r\n'+out.sort((a,b)=>a[0]-b[0]).map(([ts,...r])=>[new Date(ts).toISOString(),...r].map(cell).join(',')).join('\r\n');
}
