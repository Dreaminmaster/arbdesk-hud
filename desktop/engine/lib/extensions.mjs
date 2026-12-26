import {getQuickJS} from 'quickjs-emscripten';
import {createHash} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {performance} from 'node:perf_hooks';
const check=(x,s)=>{if(!x)throw Error(s)};
const base={allocationUsd:54,stopLossPct:5,params:{targetVolPct:12.5,breakoutDays:20,exitDays:10,atrMult:3}};
export const factory=[
 {type:'strategy',id:'v4',name:'V4 · 日线突破',...base,model:'off'},
 {type:'strategy',id:'v5',name:'V5 · 波动降仓',...base,model:'knn'},
 {type:'model',id:'off',name:'关闭模型'},{type:'model',id:'knn',name:'本地近邻模型'},
 ...['okx','binance','bybit'].map((id,i)=>({type:'venue',id,name:['OKX','Binance USD-M','Bybit USDT'][i]}))
];
const between=(n,a,b)=>Number.isFinite(n)&&n>=a&&n<=b;
function source(script){
  return script.replace(/\bexport\s+default\s+(?=(?:async\s+)?function\s+evaluate\b)/g,'')
    .replace(/\bexport\s+(?=(?:async\s+)?function\s+\w+)/g,'');
}
export async function sandbox(script,ctx){
  const Q=await getQuickJS(),vm=Q.newContext();
  const deadline=performance.now()+150;
  vm.runtime.setMemoryLimit(16*1024*1024);vm.runtime.setMaxStackSize(384*1024);
  vm.runtime.setInterruptHandler(()=>performance.now()>deadline);
  try{
    const run=code=>{
      const r=vm.evalCode(code);
      if(r.error){r.error.dispose();throw Error('脚本运行失败，请检查语法、参数或时间限制')}
      try{return vm.getString(r.value)}finally{r.value.dispose()}
    };
    run('"use strict";\n'+source(script)+'\n;globalThis.__out="";Promise.resolve(evaluate('+JSON.stringify(ctx)+')).then(v=>{globalThis.__out=JSON.stringify(v)}); ""');
    const jobs=vm.runtime.executePendingJobs(16);
    if(jobs.error){jobs.error.dispose();throw Error('异步策略失败')}
    const out=run('globalThis.__out');
    check(out&&out.length<=65536,'策略必须返回有效结果，且不超过 64 KB');
    return JSON.parse(out);
  }finally{vm.dispose()}
}
export function normalize(raw){
  const c=raw.cartridge||raw;
  const {id,name}=c,type=c.type||'strategy';
  check(['strategy','venue','model'].includes(type)&&typeof id==='string'&&/^[a-z][a-z0-9-]{1,39}$/.test(id)&&!factory.some(x=>x.id===id),'请使用新的小写英文 ID，可含数字和短横线');
  check(typeof name==='string'&&name.trim()&&name.length<=70,'名称无效');
  const item={id,type,name:name.trim()};
  if(type==='venue'){
    check(Number.isInteger(c.port)&&between(c.port,1024,65535),'请输入 1024–65535 的本机适配器端口');
    return {...item,port:c.port};
  }
  const script=raw.script??c.script;
  if(script!=null){
    check(typeof script==='string'&&script.length<=64000&&/function\s+evaluate\s*\(/.test(script),'脚本须提供 function evaluate(ctx)，最大 64 KB');
    item.script=script;
  }
  if(type==='model'){check(item.script,'模型缺少脚本');return item}
  check(!c.builtin&&(!c.entry||item.script),'旧版内置策略请在模拟工作台使用，脚本磁带须包含源码');
  item.allocationUsd=c.allocationUsd??54;item.stopLossPct=c.stopLossPct??c.risk?.stopLossPct??5;
  item.model=c.model??'off';item.params={...base.params,...c.params};
  const p=item.params;
  check(between(item.allocationUsd,.01,54)&&between(item.stopLossPct,.1,5),'预算限 0.01–54 U，止损限 0.1–5%');
  check(Number.isInteger(p.breakoutDays)&&between(p.breakoutDays,3,60)&&Number.isInteger(p.exitDays)&&between(p.exitDays,2,40)&&between(p.atrMult,.5,8)&&between(p.targetVolPct,1,30),'突破 3–60 天，退出 2–40 天，ATR 倍数 0.5–8，目标波动率 1–30');
  return item;
}
export class Extensions{
  constructor(dir){this.file=join(dir,'trade-extensions.json')}
  list(){return [...factory,...(existsSync(this.file)?JSON.parse(readFileSync(this.file,'utf8')).map(normalize):[])]}
  get(type,id){const item=this.list().find(x=>x.type===type&&x.id===id);check(item,'未找到模块 '+id);return item}
  change(action,data){
    const list=this.list().slice(factory.length);
    const item=action==='delete'?data:normalize(data);
    const idx=list.findIndex(x=>x.id===item.id);
    if(action==='add')check(idx<0,'ID 重复，请改名或使用替换');
    else check(idx>=0&&list[idx].type===item.type,'只允许修改同类型的自定义模块');
    if(action==='delete')list.splice(idx,1);
    else if(idx<0)list.push(item);
    else list[idx]=item;
    check(list.every(x=>x.type!=='strategy'||[...factory,...list].some(m=>m.type==='model'&&m.id===x.model)),'磁带引用了缺失的模型');
    const tmp=this.file+'.tmp';
    writeFileSync(tmp,JSON.stringify(list),{mode:0o600,flush:true});renameSync(tmp,this.file);
    return this.list();
  }
}
export function fingerprint(...items){return createHash('sha256').update(JSON.stringify(items)).digest('hex')}
export async function customTargets(plugin,ctx){
  const rows=await sandbox(plugin.script,ctx);
  check(Array.isArray(rows)&&rows.length<=ctx.symbols.length&&new Set(rows.map(x=>x.symbol)).size===rows.length,'每个合约最多一个目标');
  return rows.map(r=>{
    check(ctx.symbols.includes(r.symbol)&&Number.isFinite(r.targetContracts),'目标合约或数量无效');
    return {symbol:r.symbol,targetContracts:r.targetContracts,reason:String(r.reason||plugin.name).slice(0,90)};
  });
}
export async function tryModule(d){
  const item=normalize(d);
  if(item.type==='venue')return '配置格式有效，未访问插件。连接前请确认本机服务支持协议。';
  if(!item.script)return '参数有效。策略将在交易窗口连接时根据最新行情计算。';
  const day=86400000,t=Math.floor(Date.now()/day)*day,symbols=['BTC-USDT-SWAP','ETH-USDT-SWAP'];
  const map=fn=>Object.fromEntries(symbols.map((s,i)=>[s,fn(i,s)]));
  const ctx={symbols,nowMs:t+60000,positions:[],fills:[],equityUsd:item.allocationUsd||54,costsIncluded:true,cartridge:{...item,mode:'demo',kind:'custom'},
    localRisk:map(()=>({show:false,knn:1,base:1})),quotes:map(i=>({ts:t+60000,bid:i?2000:50000,ask:i?2000.1:50000.1})),
    bars1d:map(i=>Array.from({length:99},(_,k)=>{const px=(i?2000:50000)*(1+(k-98)*.002);return [t-(98-k)*day,px,px*1.001,px*.999,px]})),
    specs:map((i,s)=>({ctVal:i ? .1 : .01,ctMult:1,ctValCcy:s.slice(0,3),state:'live',minSz:.01,lotSz:.01,tickSz:.1}))};
  const result=item.type==='strategy'?await customTargets(item,ctx):await sandbox(item.script,ctx);
  if(item.type==='model')check(between(result,0,1),'模型须返回 0–1');
  return '合成行情试算，未下单 · '+JSON.stringify(result);
}
