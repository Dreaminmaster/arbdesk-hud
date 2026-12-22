import ccxt from 'ccxt';
import {identityOf} from './identity.mjs';
import { readFileSync } from 'node:fs';
import { intervalMs, finite, mul, pos, uid } from './numbers.mjs';

export const library = {
  package: JSON.parse(readFileSync(new URL('../node_modules/ccxt/package.json', import.meta.url),'utf8')).version,
  reported: ccxt.version,
};
export const profiles = {
  binance: {types:['spot','linear'],trade:['spot','swap','future'], url:'https://www.binance.com/en/my/settings/api-management'},
  okx: {types:['spot','swap','future'], trade:['spot','swap','future'],url:'https://www.okx.com/account/my-api'},
  bybit:{types:['spot','linear'], trade:['spot','swap','future'],url:'https://www.bybit.com/app/user/api-management'},
  bitget:{types:['spot','swap'], trade:['spot','swap'],url:'https://www.bitget.com/account/newapi'},
  gate:{types:['spot','swap','future'],trade:['spot','swap'],url:'https://www.gate.com/myaccount/api_key_manage'},
  kucoin:{types:['spot'],trade:['spot'],url:'https://www.kucoin.com/account/api'},
  kraken:{trade:['spot'],url:'https://pro.kraken.com/app/settings/api'},
  binanceus:{types:['spot'],trade:['spot'],url:'https://www.binance.us/'},
  coinbase:{trade:['spot'],url:'https://www.coinbase.com/advanced-trade'},
  coinbaseexchange:{trade:['spot'],url:'https://exchange.coinbase.com/'},
  mexc:{trade:['spot'],url:'https://www.mexc.com/user/openapi'},
  htx:{trade:['spot'],url:'https://www.htx.com/'},
  bingx:{trade:['spot','swap'],url:'https://bingx.com/'},
  bitstamp:{trade:['spot'],url:'https://www.bitstamp.net/'},
  kucoinfutures:{trade:['swap'],url:'https://www.kucoin.com/account/api'},
  upbit:{trade:['spot'],url:'https://upbit.com/'},
  phemex:{trade:['spot','swap'],url:'https://phemex.com/'},
  krakenfutures:{}, hyperliquid:{}, deribit:{}, bitfinex:{}, gemini:{}, bitvavo:{},
};
const all = [...new Set([...Object.keys(profiles),...ccxt.exchanges])].filter(k=>typeof ccxt[k]==='function'&&ccxt.exchanges.includes(k));
let details;
export function catalog() {
  if(!details) details=all.map(id=>{
    try {
      const ex=new ccxt[id]();
      if (!ex.has.fetchOrderBook || !ex.has.fetchMarkets) return null;
      const p=profiles[id]||{};
      return {id,name:ex.name||id,spot:!!ex.has.spot,swap:!!ex.has.swap,future:!!ex.has.future,
        ws:!!ccxt.pro?.[id] && !!new ccxt.pro[id]().has.watchOrderBook, 
        trade:p.trade||[],password:!!ex.requiredCredentials.password, url:p.url||null};
    }catch {return null}
  }).filter(Boolean);
  return details;
}
export function client(id,{stream=false,keys=null,timeout=10000,spotOnly=false,demo=false}={}){
  if(!all.includes(id)) throw new Error('不支持的平台');
  const Type=stream&&ccxt.pro?.[id]||ccxt[id];
  const options={maxRetriesOnFailure:0};
  const types=profiles[id]?.types;
  if(types) options.fetchMarkets={types:spotOnly?['spot']:types};
  if(id==='kucoin'){ options.fetchMarkets.fetchTickersFees=false; options.hf=true }
  if(id==='binance'||id==='binanceus')options.warnOnFetchOpenOrdersWithoutSymbol=false;
  const ex=new Type({enableRateLimit:true,timeout,options,verbose:false});
  ex.has.fetchCurrencies=false; // Market discovery must never cause an account call.
  if(demo) ex.setSandboxMode(true);
  const proxy=process.env.HTTPS_PROXY||process.env.https_proxy;
  if(proxy && /^https?:\/\//i.test(proxy)){
    ex.httpsProxy=proxy;
    if(stream) ex.wssProxy=proxy;
  }
  if(keys) {
    if(!profiles[id]?.trade?.length) throw new Error('该接口只读');
    ex.apiKey=keys.apiKey;
    ex.secret=id==='coinbase'?keys.secret.replaceAll('\\n','\n'):keys.secret;
    if(keys.password) ex.password=keys.password;
    ex.checkRequiredCredentials();
  }
  return ex;
}
const failures={
  AuthenticationError:'API 认证失败，请核对密钥、口令及 API 域名',
  PermissionDenied:'账户无权限或当前地区不提供该服务',
  BadSymbol:'该市场无此交易对', BadRequest:'请求参数未被平台接受',
  NotSupported:'平台不支持该接口', DDoSProtection:'访问受限或网络防护响应',
  RateLimitExceeded:'交易所限频', RequestTimeout:'请求超时', InvalidNonce:'时间戳或请求序号无效，请同步系统时间',
  ExchangeNotAvailable:'交易所服务不可用', NetworkError:'网络连接异常',ExchangeError:'交易所接口返回错误',
  OrderNotFound:'未查到订单，成交状态仍未知', InvalidOrder:'订单不符合平台规则', InsufficientFunds:'余额不足',
  OperationFailed:'接口未执行成功', InvalidAddress:'地址无效', ArgumentsRequired:'缺少必要参数',
};
export function fault(e) {
  if(e?.publicMessage) return e.publicMessage;
  const name=e?.constructor?.name;
  const status=String(e?.message||'').match(/\b(400|401|403|404|408|418|429|451|500|502|503|504)\b/)?.[1];
  const code=['ECONNRESET','ETIMEDOUT','ENOTFOUND','ECONNREFUSED','UND_ERR_CONNECT_TIMEOUT'].find(c=>e?.cause?.code===c||e?.code===c);
  return (failures[name]||'操作未完成')+(status?' · HTTP '+status:'')+(code?' · '+code:'');
}
export function problem(msg) { const e=new Error(msg); e.publicMessage=msg;return e; }
function precisionStep(p,mode,ref) {
  if(!finite(p))return null;
  if(mode===ccxt.TICK_SIZE) return +p;
  if(mode===ccxt.DECIMAL_PLACES) return 10**(-p);
  if(mode===ccxt.SIGNIFICANT_DIGITS && pos(ref)) return 10**(Math.floor(Math.log10(ref))+1-p);
  return null;
}
export function spec(ex,m,bestPrice=1,settings={}) {
  if(!m || m.active===false) return null;
  const kind=m.spot?'spot':m.swap?'swap':m.future?'future':null;
  if(!kind || (!m.spot && (!m.linear || m.settle!==m.quote || !pos(m.contractSize))))return null;
  const unit=m.spot?1:m.contractSize, l=m.limits||{}, p=m.precision||{};
  const amount=precisionStep(p.amount,ex.precisionMode), price=precisionStep(p.price,ex.precisionMode,bestPrice);
  const override=settings.fees?.[ex.id]?.[kind==='spot'?'spot':'contract'];
  const taker=finite(override)?+override/10000:(finite(m.taker)&&m.percentage!==false&&+m.taker>=0?+m.taker:null);
  const routable=!!profiles[ex.id]?.trade?.includes(kind)&&pos(amount)&&pos(price)&&ex.precisionMode!==ccxt.SIGNIFICANT_DIGITS;
  const trading=routable&&taker!==null;
  return {id:uid(ex.id,m.symbol),venue:ex.id,symbol:m.symbol,base:m.base,quote:m.quote,kind,unit,
    expiry:m.expiry||null,step:amount?mul(unit,amount):1e-12,tick:price||1e-12,
    min:mul(unit,l.amount?.min||0),max:pos(l.amount?.max)?mul(unit,l.amount.max):null,
    minCost:l.cost?.min||0,maxCost:l.cost?.max||null,minPrice:l.price?.min||0,maxPrice:l.price?.max||null,
    identity:identityOf(ex,m.base),quoteIdentity:identityOf(ex,m.quote),fee:taker??(kind==='spot'?0.001:0.0006),feeSource:finite(override)?'用户':taker!==null?'市场':'暂估',
    feeSide:m.feeSide||'unknown',routable,trading:!!trading};
}
export function normalizeBook(ex,symbol,raw,settings={},received=Date.now(),source='REST') {
  const m=ex.market(symbol), a=spec(ex,m,+raw.asks?.[0]?.[0],settings);
  if(!a) throw problem('仅支持在交易的现货或同币结算线性合约');
  const rows=side=>Array.from(side||[]).slice(0,50).filter(r=>pos(+r[0])&&pos(+r[1])).map(r=>[+r[0],mul(+r[1],a.unit)]);
  const asks=rows(raw.asks).sort((x,y)=>x[0]-y[0]),bids=rows(raw.bids).sort((x,y)=>y[0]-x[0]);
  if(!asks.length||!bids.length||asks[0][0]<=bids[0][0])throw problem('空盘口或买卖盘交叉');
  const ts=pos(raw.timestamp)?raw.timestamp:null;
  return {...a,asks,bids,source,ts,received,at:ts?Math.min(received,ts):received};
}
export function rateInfo(r,received=Date.now()) {
  const rate=finite(r.fundingRate)?+r.fundingRate:null;
  const next=[r.fundingTimestamp,r.nextFundingTimestamp].find(v=>pos(+v)&&+v>received);
  const interval=intervalMs(r.interval)||(r.nextFundingTimestamp>r.fundingTimestamp?r.nextFundingTimestamp-r.fundingTimestamp:null);
  return {rate,next:next?+next:null,interval,received};
}
export const depthLimit=(id,kind)=>({binance:20,binanceus:20,bybit:50,okx:20,bitget:50,gate:20,kucoin:20,kraken:20})[id]||undefined;
export async function book(ex,symbol,settings) {
  const raw=await ex.fetchOrderBook(symbol,depthLimit(ex.id,ex.market(symbol).type));
  return normalizeBook(ex,symbol,raw,settings);
}
export async function funding(ex,symbol){return rateInfo(await ex.fetchFundingRate(symbol))}
export async function dispose(ex){try{await ex?.close?.()}catch{}}
