const $=id=>document.getElementById(id),show=(id,v)=>$(id).textContent=v;
const fmt=x=>Number.isFinite(x)?x.toFixed(4):'—';
let state={},request=0;
function render(x){
  state=x;
  const linked=!!x.uid,live=linked&&x.env==='live';
  document.body.classList.toggle('live',live);
  show('flag',linked?(live?'真实资金':'OKX 模拟')+' · '+(x.armed?'自动交易中':'已暂停'):'未连接');
  show('account',linked?'UID '+x.uid+'　'+x.plan.toUpperCase()+'　'+x.limit+' USDT':'账户检查');
  for(const k of ['eq','free'])show(k,fmt(x[k]));
  show('day',fmt(x.dayChange));show('msg',x.msg);show('signal',x.signal||'');
  show('details',(x.details||[]).join('\n'));
  show('ts',(x.pending?'待核订单 '+x.pending+'　':'')+(x.checked?'检查于 '+new Date(x.checked).toLocaleString():'未完成核对'));
  $('close').disabled||=!x.positions?.length;
  show('positions',x.positions?.map(p=>p.instId+'　'+p.qty+' 张　均价 '+p.avg+'　浮盈亏 '+p.upl+'　止损 '+(p.stop||'未确认')).join('\n')||(x.checked?'空仓':'等待核对'));
  show('fills',x.orders?.map(f=>new Date(f.ts).toLocaleString()+' '+f.symbol+' '+f.qty+' 张 '+(f.px?'@ '+f.px+' 手续费 '+f.feeUsd:'')+' '+f.reason+' '+f.state).join('\n')||'无');
  for(const k of ['env','limit','plan','key','secret','phrase','connect'])$(k).disabled=linked||x.busy;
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
    for(const k of ['env','plan','key','secret','phrase'])d[k]=$(k).value;
    d.limit=Number($('limit').value);
    for(const k of ['key','secret','phrase'])$(k).value='';
  }
  try{const x=await window.broker.call(action,d);if(serial===request)render(x)}
  catch{show('msg','通信异常，请立即在 OKX 核对委托及仓位')}
}
for(const k of ['connect','arm','pause','refresh','close','disconnect','ack'])$(k).onclick=()=>call(k);
call('status');setInterval(()=>call('status'),1200);
