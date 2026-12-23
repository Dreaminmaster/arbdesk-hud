const CACHE_MS=15000;
const cache=new Map();
const BAR={
  '5m':'5m','15m':'15m','1h':'1H','1H':'1H','4h':'4H','4H':'4H','1d':'1D','1D':'1D',
};
const CCXT_TF={
  '5m':'5m','15m':'15m','1h':'1h','1H':'1h','4h':'4h','4H':'4h','1d':'1d','1D':'1d',
};

const n=v=>Number.isFinite(+v)?+v:null;

export function normalizeSymbol(raw){
  let s=String(raw||'').trim().toUpperCase();
  if(!s)return '';
  s=s.replace(/:USDT$/,'').replace(/-SWAP$/,'').replace(/-USDT-SWAP$/,'-USDT');
  if(s.includes('-')&&!s.includes('/'))s=s.replace('-','/');
  if(!s.includes('/'))s=s+'/USDT';
  return s;
}

export function okxInstId(symbol,kind='spot'){
  const spot=normalizeSymbol(symbol).replace('/','-');
  return kind==='swap'?spot+'-SWAP':spot;
}

function mid(book){
  if(!book?.bids?.[0]||!book?.asks?.[0])return null;
  return (n(book.bids[0][0])+n(book.asks[0][0]))/2;
}

function matchBook(books,symbol,kind){
  const want=normalizeSymbol(symbol);
  const [base,quote]=want.split('/');
  for(const b of books||[]){
    if(kind&&b.kind!==kind)continue;
    const pair=b.base&&b.quote?`${b.base}/${b.quote}`:String(b.symbol||'').split(':')[0];
    if(pair===want||b.symbol===want||(b.base===base&&b.quote===quote&&(!kind||b.kind===kind)))return b;
  }
  return null;
}

export function localMarket(feed,symbol){
  const books=[...(feed?.books?.values?.()||[])];
  const spot=matchBook(books,symbol,'spot');
  const swap=matchBook(books,symbol,'swap');
  const spotPrice=mid(spot);
  const markPrice=mid(swap)??spotPrice;
  const spreadBps=spotPrice&&markPrice?((markPrice-spotPrice)/spotPrice)*10000:null;
  const fundingRate=swap?.funding?.rate??null;
  const interval=swap?.funding?.interval||28800000;
  const fundingAnnual=fundingRate!=null?fundingRate*(365*24*3600000/interval):null;
  return {
    spotBook:spot,swapBook:swap,spotPrice,markPrice,spreadBps,fundingRate,fundingAnnual,
    spotId:spot?.id||null,swapId:swap?.id||null,
  };
}

function mapOkx(rows){
  return (rows||[]).map(r=>({
    time:Math.floor(+r[0]/1000),
    open:+r[1],high:+r[2],low:+r[3],close:+r[4],volume:+r[5]||0,
  })).filter(c=>c.time>0&&Number.isFinite(c.close)).sort((a,b)=>a.time-b.time);
}

function mapCcxt(rows){
  return (rows||[]).map(r=>({
    time:Math.floor(+r[0]/1000),
    open:+r[1],high:+r[2],low:+r[3],close:+r[4],volume:+r[5]||0,
  })).filter(c=>c.time>0&&Number.isFinite(c.close)).sort((a,b)=>a.time-b.time);
}

async function fetchJson(url){
  const res=await fetch(url,{signal:AbortSignal.timeout(8000),headers:{Accept:'application/json'}});
  if(!res.ok)throw new Error('HTTP '+res.status);
  return res.json();
}

async function fromCcxt(feed,symbol,tf,limit){
  const clients=[...(feed?.clients?.values?.()||[])];
  const tfKey=CCXT_TF[tf]||'15m';
  for(const ex of clients){
    if(!ex?.has?.fetchOHLCV)continue;
    const market=ex.markets?.[symbol]?symbol:(ex.markets?.[symbol+':USDT']?symbol+':USDT':null);
    if(!market&&ex.markets&&!ex.markets[symbol])continue;
    try{
      const rows=await ex.fetchOHLCV(market||symbol,tfKey,undefined,limit);
      const candles=mapCcxt(rows);
      if(candles.length)return candles;
    }catch{}
  }
  return null;
}

async function fromOkx(symbol,tf,limit){
  const bar=BAR[tf]||'15m';
  const instId=okxInstId(symbol,'spot');
  const url=`https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=${encodeURIComponent(bar)}&limit=${limit}`;
  const data=await fetchJson(url);
  if(data?.code!=='0')throw new Error(data?.msg||'OKX candles unavailable');
  return mapOkx(data.data);
}

async function okxFunding(symbol){
  try{
    const instId=okxInstId(symbol,'swap');
    const data=await fetchJson(`https://www.okx.com/api/v5/public/funding-rate?instId=${encodeURIComponent(instId)}`);
    const row=data?.data?.[0];
    const rate=n(row?.fundingRate);
    return rate;
  }catch{return null}
}

async function okxTicker(instId){
  try{
    const data=await fetchJson(`https://www.okx.com/api/v5/market/ticker?instId=${encodeURIComponent(instId)}`);
    const row=data?.data?.[0];
    return {last:n(row?.last),mark:n(row?.markPx)||n(row?.last)};
  }catch{return {last:null,mark:null}}
}

export async function loadCandles(feed,query={}){
  const symbol=normalizeSymbol(query.symbol||feed?.c?.symbols?.[0]||'BTC/USDT');
  const tfRaw=String(query.tf||'15m');
  const tf=BAR[tfRaw]?tfRaw:(BAR[tfRaw.toLowerCase()]?tfRaw.toLowerCase():'15m');
  const limit=Math.max(10,Math.min(300,Math.floor(+query.limit||120)));
  const key=`${symbol}|${tf}|${limit}`;
  const hit=cache.get(key);
  const local=localMarket(feed,symbol);
  if(hit&&Date.now()-hit.at<CACHE_MS){
    return {...hit.body,...pickLocal(local,hit.body)};
  }

  let candles=[];
  let source='okx';
  try{
    const ccxtRows=await fromCcxt(feed,symbol,tf,limit);
    if(ccxtRows?.length){candles=ccxtRows;source=feed?.c?.venues?.[0]||'ccxt'}
  }catch{}
  if(!candles.length){
    try{candles=await fromOkx(symbol,tf,limit);source='okx'}
    catch{candles=[]}
  }

  let fundingRate=local.fundingRate;
  if(fundingRate==null)fundingRate=await okxFunding(symbol);
  let spotPrice=local.spotPrice;
  let markPrice=local.markPrice;
  if(spotPrice==null||markPrice==null){
    const spot=spotPrice==null?await okxTicker(okxInstId(symbol,'spot')):{last:spotPrice};
    const swap=markPrice==null?await okxTicker(okxInstId(symbol,'swap')):{mark:markPrice};
    spotPrice=spotPrice??spot.last??candles.at(-1)?.close??null;
    markPrice=markPrice??swap.mark??spotPrice;
  }
  const spreadBps=spotPrice&&markPrice?((markPrice-spotPrice)/spotPrice)*10000:local.spreadBps;
  const interval=local.swapBook?.funding?.interval||28800000;
  const body={
    symbol,tf:CCXT_TF[tf]||tf,limit,source,candles,
    fundingRate,markPrice,spotPrice,spreadBps,
    fundingAnnual:fundingRate!=null?fundingRate*(365*24*3600000/interval):null,
    spotId:local.spotId,swapId:local.swapId,
  };
  cache.set(key,{at:Date.now(),body});
  return body;
}

function pickLocal(local,body){
  const spotPrice=local.spotPrice??body.spotPrice;
  const markPrice=local.markPrice??body.markPrice;
  const fundingRate=local.fundingRate??body.fundingRate;
  const spreadBps=spotPrice&&markPrice?((markPrice-spotPrice)/spotPrice)*10000:body.spreadBps;
  const interval=local.swapBook?.funding?.interval||28800000;
  return {
    spotPrice,markPrice,fundingRate,spreadBps,
    fundingAnnual:fundingRate!=null?fundingRate*(365*24*3600000/interval):body.fundingAnnual,
    spotId:local.spotId||body.spotId,swapId:local.swapId||body.swapId,
  };
}
