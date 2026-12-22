// Native symbols must remain untouched for balance queries, fees and orders.
const synonyms={gate:{AI:'SLEEPLESSAI',AIGENSYN:'GENSYN'},okx:{AI:'GENSYN'},bitget:{AI:'GENSYN'}};
const common=new Set('BTC ETH SOL USDC USDT USD EUR GBP JPY CHF CAD AUD KRW XRP ADA DOGE LTC BCH TRX BNB AVAX LINK DOT XLM XMR ETC SUI TON AAVE UNI NEAR FIL ATOM HBAR'.split(' '));
const networkAliases={ETHEREUM:'ETH',ERC20:'ETH',BEP20:'BSC',BNBSMARTCHAIN:'BSC',ARBITRUMONE:'ARB',ARBEVM:'ARB',BASEEVM:'BASE',OPETH:'OP',OPTIMISM:'OP',POLYGON:'MATIC',TRC20:'TRX',SUINEW:'SUI',SOLANA:'SOL'};
export function canonical(id,code){
  return Object.hasOwn(synonyms[id]||{},code)?synonyms[id][code]:code;
}
function network(s){const key=String(s||'').trim().toUpperCase();return networkAliases[key]||key}
export function addresses(chains=[]) {
  const map={};
  for(const row of chains||[]){
    const key=network(row.name||row.chain);
    const address=String(row.addr||row.contractAddress||'').trim();
    if(!key||!address||address.length<10||/^0x0+$/.test(address))continue;
    map[key]=/^0x[0-9a-f]+$/i.test(address)?address.toLowerCase():address;
  }
  return map;
}
export function identityOf(ex,code) {
  const name=canonical(ex.id,code);
  const contracts=ex.assetContracts?.[code]||{};
  return {name,contracts,lanes:ex.assetLanes?.[code],checked:ex.assetAt,documented:!!synonyms[ex.id]?.[code]};
}
export function assetName(b){return b.identity?.name||canonical(b.venue,b.base)}
export function matchAsset(a,b,c={}) {
  const left=assetName(a),right=assetName(b);
  if(left!==right)return {ok:false,conflict:true,note:'交易所币种代码存在歧义，实际资产不同'};
  if(a.venue===b.venue&&a.base===b.base)return {ok:true,note:'同平台同标的'};
  const x=a.identity?.contracts||{},y=b.identity?.contracts||{};
  const both=Object.keys(x).filter(k=>y[k]);
  const shared=both.find(k=>x[k]===y[k]);
  if(shared)return {ok:true,note:shared+' 合约地址一致'};
  if(both.length)return {ok:false,conflict:true,note:'同链合约地址不一致'};
  if((a.identity?.documented||synonyms[a.venue]?.[a.base])&&(b.identity?.documented||synonyms[b.venue]?.[b.base]))return {ok:true,note:'已核对平台项目名'};
  if(common.has(left))return {ok:true,note:'常用资产代码匹配，未验证充提网络'};
  if(c.confirmed?.includes(left))return {ok:true,note:'用户确认同一标的'};
  return {ok:false,note:'同名资产待确认'};
}
export async function loadAssetDirectory(ex){
  if(!['gate','bitget'].includes(ex.id)||ex.assetContracts&&Date.now()-ex.assetAt<300000)return;
  if(!ex.assetLoading)ex.assetLoading=ex.fetchCurrencies().then(currencies=>{
    ex.assetContracts=Object.fromEntries(Object.entries(currencies).map(([k,v])=>[k,addresses(v.info?.chains)]));
    ex.assetLanes=Object.fromEntries(Object.entries(currencies).map(([k,v])=>[k,lanes(v.info?.chains)]));
    ex.assetAt=Date.now();
  }).finally(()=>{ex.assetLoading=null});
  await ex.assetLoading;
}
const yes=v=>v===true||v==='true'?true:v===false||v==='false'?false:null;
const num=v=>v!=null&&v!==''&&Number.isFinite(+v)&&+v>=0?+v:null;
export function lanes(chains){
  return (chains||[]).map(x=>({
    chain:network(x.name||x.chain),
    address:Object.values(addresses([x]))[0]||'',
    deposit:x.deposit_disabled!=null?!x.deposit_disabled:yes(x.rechargeable),
    withdraw:x.withdraw_disabled!=null?!x.withdraw_disabled:yes(x.withdrawable),
    fee:num(x.withdrawFee),extra:num(x.extraWithdrawFee),min:num(x.minWithdrawAmount),
    minDeposit:num(x.minDepositAmount),delayed:!!x.withdraw_delayed||x.congestion==='congestion'
  })).filter(x=>x.chain);
}
export function transfer(from,to,qty) {
  if(!from?.lanes?.length||!to?.lanes?.length)return {state:'unknown',note:'未取得双边网络资料'};
  const choices=[];
  for(const a of from.lanes)for(const b of to.lanes){
    if(a.chain!==b.chain||a.address&&b.address&&a.address!==b.address)continue;
    let state='open',note='公开通道可用';
    if(b.deposit===false){state='blocked';note='收币方暂停充值'}
    else if(a.withdraw===false){state='blocked';note='发币方暂停提现'}
    else if(a.withdraw!==true||b.deposit!==true){state='unknown';note='充提状态缺失'}
    else if(a.min!=null&&qty<a.min){state='small';note='低于最小提现量 '+a.min}
    else if(a.fee!=null&&qty-a.fee<=(b.minDeposit||0)){state='small';note='扣费后低于可入账金额'}
    else if(a.delayed){state='delayed';note='平台提示延迟'}
    const cost=a.fee!=null&&(a.extra===0||a.extra==null)?a.fee:null;
    choices.push({state,note,chain:a.chain,fee:cost,min:a.min});
  }
  const order=['open','delayed','small','unknown','blocked'];
  const best=choices.sort((x,y)=>order.indexOf(x.state)-order.indexOf(y.state)||(x.fee??Infinity)-(y.fee??Infinity))[0];
  return best?{...best,checked:Math.min(from.checked||0,to.checked||0)}:{state:'unknown',note:'未找到同链同合约的直达通道'};
}
