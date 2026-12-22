import {client,dispose,problem} from './exchange.mjs';
import {D,pos,finite} from './numbers.mjs';
// Coin-settled inverse options. K USD inverse future per one option coin makes
// (1-K/S) + K*(1/S-1/F) independent of the eventual delivery mark S.
export function parityRows(instruments,quotes,{asset='BTC',quantity=1,annual=0,optionBp=3,futureBp=3.5,reserveBp=4},now=Date.now()){
  const markets=new Map(instruments.map(m=>[m.instrument_name,m]));
  const prices=new Map(quotes.map(x=>[x.instrument_name,x]));
  const out=[];
  for(const [key,call] of markets){
    const match=key.match(/^(BTC|ETH)-(\d{1,2}[A-Z]{3}\d{2})-(\d+(?:\.\d+)?)-C$/);
    if(!match||match[1]!==asset||call.is_active===false||call.expiration_timestamp<=now)continue;
    const put=markets.get(key.slice(0,-1)+'P'),future=markets.get(asset+'-'+match[2]),k=+match[3];
    const three=[call,put,future];
    if(three.some(m=>!m||m.expiration_timestamp!==call.expiration_timestamp||m.is_active===false||m.settlement_currency!==asset||m.price_index!==call.price_index))continue;
    if(future.kind!=='future'||future.instrument_type!=='reversed'||put.kind!=='option'||call.kind!=='option')continue;
    if(+call.contract_size!==1||+put.contract_size!==1||!pos(+future.contract_size))continue;
    const units=new D(quantity).mul(k).div(future.contract_size);
    if(!units.isInteger()||units.lt(1)||quantity<call.min_trade_amount||quantity<put.min_trade_amount||
       !new D(quantity).mod(call.min_trade_amount).eq(0)||!new D(quantity).mod(put.min_trade_amount).eq(0))continue;
    const [co,po,fu]=three.map(m=>prices.get(m.instrument_name));
    if(!co||!po||!fu)continue;
    for(const direction of [1,-1]){
      const sides=direction===1?['ask','bid','bid']:['bid','ask','ask'];
      const [c,p,f]=[co,po,fu].map((q,i)=>+q[sides[i]+'_price']);
      if(![c,p,f].every(pos))continue;
      const years=(call.expiration_timestamp-now)/(365*86400000);
      const fees=(Math.min(c*.125,optionBp/10000)+Math.min(p*.125,optionBp/10000)+k/f*futureBp/10000)*quantity;
      const expiryPayoff=direction*(1-k/f)*quantity;
      const premium=direction*(c-p)*quantity;
      const reserve=quantity*reserveBp/10000;
      const value=expiryPayoff-(premium+fees)*Math.exp(annual/100*years)-reserve;
      const legs=three.map((m,i)=>({name:m.instrument_name,side:sides[i]==='ask'?'buy':'sell',price:[c,p,f][i],size:i<2?+quantity:quantity*k}));
      out.push({asset,expiry:call.expiration_timestamp,strike:k,direction,quantity:+quantity,contracts:units.toNumber(),premium,expiryPayoff,fees,reserve,value,bps:value/quantity*10000,legs});
    }
  }
  return out.sort((a,b)=>b.bps-a.bps);
}
export async function parity(input,make=client){
  const opt={asset:input.asset||'BTC'};
  if(!['BTC','ETH'].includes(opt.asset))throw problem('请选择 BTC 或 ETH');
  for(const [k,n] of Object.entries({quantity:1,annual:0,optionBp:3,futureBp:3.5,reserveBp:4})){
    opt[k]=input[k]==null?n:+input[k];
    if(!finite(opt[k])||k==='quantity'&&!pos(opt[k])||!['annual','quantity'].includes(k)&&opt[k]<0)throw problem('期权参数不完整');
  }
  const ex=make('deribit'),currency=opt.asset;
  try{
    const list=await ex.publicGetGetInstruments({currency,expired:false});
    const quote=await ex.publicGetGetBookSummaryByCurrency({currency});
    const at=Date.now(),rows=parityRows(list.result,quote.result,opt,at);
    let check=null;
    if(rows.length){
      const top=rows[0];
      const depth=await Promise.all(top.legs.map(l=>ex.publicGetGetOrderBook({instrument_name:l.name,depth:1})));
      const fresh=depth.map(x=>x.result);
      const times=fresh.map(r=>r.timestamp);
      const synchronized=times.every(ts=>pos(ts)&&Math.abs(Date.now()-ts)<=5000)&&Math.max(...times)-Math.min(...times)<=2000;
      const enough=fresh.every((r,i)=>r.state==='open'&&+r[top.legs[i].side==='buy'?'best_ask_amount':'best_bid_amount']>=top.legs[i].size);
      const snap=fresh.map(t=>({instrument_name:t.instrument_name,ask_price:t.best_ask_price,bid_price:t.best_bid_price}));
      const depthQuote=parityRows(list.result,snap,opt,Date.now()).find(x=>x.direction===top.direction);
      check={synchronized,enough,at:Date.now(),confirmed:synchronized&&enough&&depthQuote?depthQuote:null,
        depth:fresh.map(r=>({symbol:r.instrument_name,bid:r.best_bid_price,ask:r.best_ask_price,bidSize:r.best_bid_amount,askSize:r.best_ask_amount,at:r.timestamp}))};
    }
    return {at,opt,count:rows.length,rows:rows.slice(0,10),check};
  }finally{await dispose(ex)}
}
