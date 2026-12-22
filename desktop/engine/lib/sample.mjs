import {readFileSync} from 'node:fs';
import {lanes,transfer} from './identity.mjs';
import {add,sub,mul} from './numbers.mjs';

const load=file=>JSON.parse(readFileSync(new URL('../evidence/'+file,import.meta.url),'utf8'));
export function sample(){
  const history=load('verified-1797696198504.json'),registry=load('lanes-1797696253046.json');
  const get=(id,code)=>({lanes:lanes(registry.rows[id]?.[code]),checked:registry.started});
  const rows=[];
  for(const {x,at,signal:s} of history.rows){
    if(!s||s.bps<5)continue;
    const [buy,sell]=s.legs;
    const leg=transfer(get(buy.venue,buy.base),get(sell.venue,sell.base),buy.qty*(1-buy.fee));
    const back=transfer(get(sell.venue,sell.quote),get(buy.venue,buy.quote),sell.cost*(1-sell.fee));
    const net=sub(sub(sub(s.gross,s.fees),s.slip),s.rebalance);
    if(Math.abs(net-s.net)>1e-8)throw Error('snapshot mismatch');
    rows.push({symbol:x.symbol,at,from:x.from,to:x.to,buy:buy.cost,sell:sell.cost,qty:buy.qty,ask:buy.vwap,bid:sell.vwap,
      gross:s.gross,fees:s.fees,slip:s.slip,net,leg,back,worstNet:s.worstNet,turnover:x.turnover});
  }
  return {started:history.started,ended:history.ended,registryAt:registry.started,rows};
}
