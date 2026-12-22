import {uid} from './numbers.mjs';
export function demoBooks(c,now=Date.now(),t=0) {
  const price={BTC:60000,ETH:3000,SOL:150,USDT:1,USDC:1,USD:1,XRP:0.6,BNB:550,DOGE:0.1,EUR:1.05};
  const books=[];
  for(const [i,venue] of c.venues.entries())for(const symbol of c.symbols){
    const [base,quote]=symbol.split('/');
    if(!price[base]||!price[quote])continue;
    const fair=price[base]/price[quote],factor=Math.cos(t/6+i*2.2+(base==='ETH'?1:0));
    const mid=fair*(1+factor*0.0024+(quote==='BTC'?0.003:0));
    function add(kind,ref,ext={}) {
      const name=kind==='spot'?symbol:symbol+':'+quote+(kind==='future'?'-DEMO':'');
      const tick=ref>100?0.01:ref>1?0.0001:1e-8;
      const levels=direction=>Array.from({length:6},(_,n)=>[Math.round(ref*(1+direction*(0.00008+n*0.00007))/tick)*tick,
        +(Math.max(0.000001,(75+200*n)/fair)).toPrecision(8)]);
      books.push({venue,id:uid(venue,name),symbol:name,base,quote,kind,unit:1,step:base==='BTC'?0.000001:0.00001,tick,
        min:0,minCost:5/price[quote],max:null,maxCost:null,minPrice:0,fee:0.0006,feeSource:'演示',feeSide:'get',trading:true,
        bids:levels(-1),asks:levels(1),source:'DEMO',at:now,ts:now,received:now,...ext});
    }
    add('spot',mid);
    if(quote===c.quote){
      add('swap',fair*(1+0.005*Math.sin(t/4+i)+0.001),{funding:{rate:i%2===0?0.0008:-0.0003,next:(Math.floor(now/28800000)+1)*28800000,interval:28800000,received:now}});
      if(base==='BTC')add('future',fair*(1.005+0.003*factor),{expiry:now+86400000*60});
    }
  }
  return books;
}
