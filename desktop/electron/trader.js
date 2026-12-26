const $=id=>document.getElementById(id),show=(id,v)=>$(id).textContent=v;
const fmt=x=>Number.isFinite(x)?x.toFixed(4):'—';
let state={},request=0;
function render(x){
  state=x;
  const linked=!!x.uid,live=linked&&x.env==='live';
  document.body.classList.toggle('live',live);
  show('flag',linked?(x.venue.toUpperCase()+' · '+(live?'真实资金':'模拟'))+' · '+(x.armed?'自动交易中':'已暂停'):'未连接');
  document.title='ArbDesk · '+$('flag').textContent+(linked?' · '+x.uid:'');
  show('account',linked?'UID '+x.uid+'　'+x.plan.toUpperCase()+'　'+x.limit+' USDT':'账户检查');
  for(const k of ['eq','free'])show(k,fmt(x[k]));
  show('day',fmt(x.dayChange));show('msg',x.msg);show('signal',x.signal||'');
  show('details',(x.details||[]).join('\n'));
  show('ts',(x.pending?'待核订单 '+x.pending+'　':'')+(x.checked?'检查于 '+new Date(x.checked).toLocaleString():'未完成核对'));
  $('close').disabled||=!x.positions?.length;
  show('positions',x.positions?.map(p=>p.instId+'　'+p.qty+' 张　均价 '+p.avg+'　浮盈亏 '+p.upl+'　止损 '+(p.stop||'未确认')).join('\n')||(x.checked?'空仓':'等待核对'));
  show('fills',x.orders?.map(f=>new Date(f.ts).toLocaleString()+' '+f.symbol+' '+f.qty+' 张 '+(f.px?'@ '+f.px+' 手续费 '+f.feeUsd:'')+' '+f.reason+' '+f.state).join('\n')||'无');
  for(const k of ['venue','model','manage','env','limit','plan','key','secret','phrase','connect'])$(k).disabled=linked||x.busy;
  for(const k of ['arm','ack','disconnect','close'])$(k).disabled=!linked||x.armed||x.busy;
  $('arm').disabled||=!x.checked||!!x.pending;
  $('refresh').disabled=!linked||x.busy;
  $('confirm').placeholder=linked?'开启请输入「'+(live?'确认实盘':'确认模拟')+'」':'请先连接';
}
async function call(action){
  const serial=++request;
  const d={uid:state.uid,confirm:$('confirm').value};
  if(action==='status')delete d.confirm;
  else $('confirm').value='';
  if(action==='connect'){
    for(const k of ['venue','model','env','plan','key','secret','phrase'])d[k]=$(k).value;
    d.limit=Number($('limit').value);
    d.selection=[d.plan,d.model,d.venue].map(id=>items.find(x=>x.id===id));
    for(const k of ['key','secret','phrase'])$(k).value='';
  }
  try{const x=await window.broker.call(action,d);if(serial===request)render(x)}
  catch{show('msg','通信异常，请立即在交易所 核对委托及仓位')}
}
for(const k of ['connect','arm','pause','refresh','close','disconnect','ack'])$(k).onclick=()=>call(k);

let items=[];
const invoke=(a,d)=>window.broker.call(a,d);
const selected=()=>items.find(x=>x.id===$('installed').value);
const edit=x=>{$('source').value=JSON.stringify(x,null,2);show('feedback','')};
const unique=()=>Date.now().toString(36);
function hint(){
  const v=$('venue').value,plug=items.find(x=>x.id===v),p=items.find(x=>x.id===$('plan').value);
  if(!p||!plug)return;
  $('secret').parentElement.hidden=!!plug.port;
  $('phrase').parentElement.hidden=v!=='okx';
  show('keylabel',plug.port?'本机插件令牌，勿填交易所密钥':'API Key');
  show('hint','止损 '+p.stopLossPct+'% · 磁带上限 '+p.allocationUsd+' U。'+(plug.port?'仅连接 127.0.0.1:'+plug.port+'，仅使用信任的本地服务。':
    v==='binance'?'币安成交后另发止损，中间可能无保护。模拟使用 USD-M Testnet。':
    v==='bybit'?'Bybit 统一账户，接口待实测。模拟使用 Demo Trading。':'OKX 国际版，附带交易所止损。')+
    (p.script?' 自定义策略全天检查信号。':' UTC 首小时检查新仓。'));
}
function selectPlan(){
  const p=items.find(x=>x.id===$('plan').value);
  $('model').value=p.model;$('limit').max=p.allocationUsd;$('limit').value=p.allocationUsd;hint();
}
async function load(id){
  for(const k of ['key','secret','phrase'])$(k).value='';
  items=await invoke('list');
  for(const [k,type] of [['venue','venue'],['plan','strategy'],['model','model'],['installed',null]]){
    const el=$(k),old=el.value;
    el.replaceChildren(...items.filter(x=>!type||x.type===type).map(x=>new Option(x.name+(type?'':'  ·  '+x.id),x.id)));
    if([...el.options].some(x=>x.value===old))el.value=old;
  }
  if(id){
    const item=items.find(x=>x.id===id);
    if(item){$('installed').value=id;$(item.type==='strategy'?'plan':item.type).value=id}
  }
  if(!state.uid)selectPlan();
  edit(selected());
}
$('venue').onchange=()=>{for(const k of ['key','secret','phrase'])$(k).value='';hint()};
$('env').onchange=$('venue').onchange;
$('plan').onchange=selectPlan;
$('new').onclick=()=>invoke('new');
$('manage').onclick=async()=>{await load();$('editor').showModal()};
$('done').onclick=()=>$('editor').close();
$('installed').onchange=()=>edit(selected());
$('duplicate').onclick=()=>{
  const x=selected();
  if(x.type!=='strategy')return show('feedback','请选择策略，或使用模型和交易所模板');
  edit({...x,id:'copy-'+unique(),name:x.name+' 副本'});
};
const sample=()=>({type:'strategy',id:'rule-'+unique(),name:'双均线示例',allocationUsd:54,stopLossPct:4,model:'off',
  params:{fast:5,slow:20},script:'function evaluate(ctx){const s=ctx.symbols[1],a=ctx.bars1d[s],p=ctx.cartridge.params,mean=n=>a.slice(-n).reduce((v,b)=>v+b[4],0)/n,held=ctx.positions.find(x=>x.symbol===s);return mean(p.fast)>mean(p.slow)?(held?[]:[{symbol:s,targetContracts:ctx.specs[s].minSz,reason:"快线上穿区域"}]):(held?[{symbol:s,targetContracts:0,reason:"退出"}]:[])}'});
$('sample').onclick=()=>edit(sample());
$('ai').onclick=()=>edit({type:'model',id:'risk-'+unique(),name:'高波动减半',script:'function evaluate(ctx){return Object.values(ctx.localRisk).some(r=>r&&r.show&&r.knn>1.5*r.base)?0.5:1}'});
$('gateway').onclick=()=>edit({type:'venue',id:'local-'+unique(),name:'我的交易所',port:18981});
$('try').onclick=async()=>{
  try{show('feedback',await invoke('try',JSON.parse($('source').value)))}
  catch(e){show('feedback',e.message)}
};
$('read').onclick=()=>$('file').click();
$('file').onchange=async()=>{
  try{
    const f=$('file').files[0];if(!f)return;
    if(f.size>180000)throw Error('文件超过 180 KB');
    const text=await f.text();
    let data=/\.m?js$/i.test(f.name)?{...sample(),name:f.name,script:text}:JSON.parse(text);
    if(data.cartridge&&['v4-trend','v5-adaptive'].includes(data.cartridge.id)){
      const c=data.cartridge,origin=items.find(x=>x.id===(c.id==='v4-trend'?'v4':'v5'));
      data={...origin,id:'copy-'+unique(),name:c.name,allocationUsd:c.allocationUsd,stopLossPct:c.risk?.stopLossPct,params:{...origin.params,...c.params}};
      edit(data);show('feedback','旧版 V4 / V5 已转换为内置规则副本，只迁移参数和预算，不读取旧脚本。');return;
    }
    edit(data);
    show('feedback','已读入，请核对内容后点击添加或替换。');
  }catch(e){show('feedback',e.message)}finally{$('file').value=''}
};
$('export').onclick=()=>invoke('export',selected());
for(const action of ['add','replace','delete'])$(action).onclick=async()=>{
  try{
    const d=action==='delete'?selected():JSON.parse($('source').value);
    const id=d.cartridge?.id||d.id;
    if(action!=='add'&&id!==selected().id)throw Error('请先选择要修改的同名模块');
    if(action!=='add'&&!confirm('确定'+$(action).textContent+' '+id+'？'))return;
    const result=await invoke(action,d);
    if(result.error)throw Error(result.error);
    await load(id);show('feedback','已保存，关闭后核对选择和预算。');
  }catch(e){show('feedback',e.message)}
};
load().then(()=>call('status')).catch(()=>show('msg','模块加载失败，请核对本机文件'));
setInterval(()=>call('status'),1500);
