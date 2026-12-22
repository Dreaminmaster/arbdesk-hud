import {fault,problem} from './exchange.mjs';
import {finite,pos,uid} from './numbers.mjs';
import {identityOf,matchAsset,loadAssetDirectory} from './identity.mjs';
export function rankMarkets(sheets,c,feeMap=new Map(),accept=null){
  const bySymbol=new Map();
  for(const {ex,tickers} of sheets){
    for(const [symbol,t] of Object.entries(tickers||{})){
      const m=ex.markets[symbol];
      if(!m?.spot||m.active===false||m.quote!==c.quote||!pos(+t.ask)||!pos(+t.bid)||+t.bid>=+t.ask)continue;
      if(!/^[A-Z0-9_.-]+\/[A-Z0-9_.-]+$/.test(symbol))continue;
      const manual=c.fees?.[ex.id]?.spot,fee=finite(manual)?+manual/1e4:feeMap.get(uid(ex.id,symbol))??(finite(m.taker)?+m.taker:.001);
      const volume=pos(+t.quoteVolume)?+t.quoteVolume:pos(+t.baseVolume)?+t.baseVolume*+t.bid:null;
      const identity=identityOf(ex,m.base),key=identity.name+'/'+m.quote;
      const row={id:ex.id,venue:ex.id,base:m.base,symbol,identity,bid:+t.bid,ask:+t.ask,volume,ts:t.timestamp||null,fee};
      const items=bySymbol.get(key)||[];items.push(row);bySymbol.set(key,items);
    }
  }
  const rows=[];
  for(const [symbol,books] of bySymbol) {
    if(books.length<2)continue;
    let best=null;
    for(const a of books)for(const b of books){
      if(a.id===b.id||accept&&!accept(a,b))continue;
      const bps=(b.bid*(1-b.fee)/a.ask-1-a.fee)*1e4-2*c.slipBps-c.rebalanceBps;
      const turnover=a.volume&&b.volume?Math.min(a.volume,b.volume):null;
      const match=matchAsset(a,b,c);
      if(match.conflict)continue;
      if(!best||(+match.ok>+best.match.ok)||match.ok===best.match.ok&&bps>best.bps)
        best={symbol,from:a.id,to:b.id,fromSymbol:a.symbol,toSymbol:b.symbol,ask:a.ask,bid:b.bid,bps,turnover,count:books.length,match};
    }
    if(best)rows.push(best);
  }
  return rows.sort((x,y)=>y.bps-x.bps);
}
export async function scout(clients,c,feeMap,accept=null){
  if(clients.size<2)throw problem('请先在真实行情或实盘模式连接至少两个现货平台');
  const errors={},sheets=[],counts={};
  await Promise.all([...clients.entries()].map(async ([id,ex])=>{
    if(!ex.markets||!ex.has.spot||ex.has.fetchTickers!==true){errors[id]='无批量现货行情';return}
    try{await loadAssetDirectory(ex)}catch(e){errors[id+' 代币目录']=fault(e)}
    try{
      const tickers=await ex.fetchTickers(undefined,{type:'spot'});
      counts[id]=Object.keys(tickers).length;sheets.push({ex,tickers});
    }catch(e){errors[id]=fault(e)}
  }));
  const ranked=rankMarkets(sheets,c,feeMap);
  const funded=accept?rankMarkets(sheets,c,feeMap,accept):undefined;
  return {at:Date.now(),quote:c.quote,counts,errors,ranked,funded};
}

// A symbol is not global asset identity. An exceptional disparity is flagged, never reported as verified profit.
export function scoutFlags(row) {
  const flags=[];
  if(row.match&&!row.match.ok)flags.push(row.match.note);
  const ratio=row.bid/row.ask;
  if(!pos(ratio)||ratio>=1.1||ratio<=.9)flags.push('同名或异常报价待核');
  if(!pos(row.turnover))flags.push('成交额未提供');
  return flags;
}
export function liquidPairs(report,c) {
  return report.ranked.filter(r=>!scoutFlags(r).length&&!c.symbols.includes(r.symbol))
    .sort((x,y)=>y.turnover-x.turnover).slice(0,c.discover||0).map(x=>x.symbol);
}
