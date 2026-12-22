// Fixed, non-overlapping 1 / 7 / 28 day holds. No observed future rate is used to select trades.
import {readFileSync} from 'node:fs';
import {D,finite,pos} from './numbers.mjs';
import {problem} from './exchange.mjs';
const hour=3600000, day=hour*24;
const file='carry-raw-1797697327424.json';
export const carryDefault={spotBp:15,perpBp:5,slipBp:1,annualBp:0,nominal:100};
const sum=(rows,name)=>rows.reduce((a,r)=>a.plus(r[name]),new D(0));
let memory;
const stored=()=>memory??=JSON.parse(readFileSync(new URL('../evidence/'+file,import.meta.url),'utf8'));
function candles(rows){
  const map=new Map();
  for(const r of rows)if(r.at(-1)==='1'&&pos(+r[0])&&pos(+r[4])){
    const time=+r[0]+4*hour;
    if(map.has(time))throw problem('发现重复 K 线');
    map.set(time,new D(r[4]));
  }
  return t=>{
    const v=map.get(t);
    if(v==null)throw problem('所选期间缺少已完成的行情');
    return v;
  };
}
export function carryBacktest(input={},data=stored()){
  const params={};
  for(const [k,v] of Object.entries(carryDefault)){
    const n=input[k]??v;
    if(!finite(n)||+n<0||k==='nominal'&&+n===0||+n>1e12)throw problem('复算参数需为有效数值，名义额需大于零');
    params[k]=+n;
  }
  const end=Math.floor((data.started-4*hour)/day)*day+4*hour;
  const start=end-28*day;
  const results=[];
  for(const [coin,x] of Object.entries(data.assets)){
    const spot=candles(x.spot),swap=candles(x.swap),mark=candles(x.mark);
    const rates=new Map();
    for(const f of x.funding){
      const time=+f.fundingTime;
      if(time<=start||time>end)continue;
      if(rates.has(time)||!finite(f.realizedRate)||f.instId!==coin+'-USDT-SWAP')
        throw problem('结算记录重复、缺失或与合约不符');
      rates.set(time,new D(f.realizedRate));
    }
    // This frozen sample has an eight-hour schedule. Refuse gaps or a different cadence.
    if(rates.size!==84)throw problem('样本预期 84 次结算，缺失或周期不符');
    const events=[];
    for(let time=start+4*hour;time<end;time+=8*hour){
      if(!rates.has(time))throw problem('历史资金费结算时间不齐');
      events.push({time,mark:mark(time).toNumber(),rate:rates.get(time).toNumber()});
    }
    for(const days of [1,7,28]){
      const history=[];
      for(let a=start;a<end;a+=day*days){
        const b=a+day*days;
        const qty=new D(params.nominal).div(spot(a)),spotFlow=qty.mul(spot(a).plus(spot(b))),perpFlow=qty.mul(swap(a).plus(swap(b)));
        const basis=qty.mul(spot(b).minus(spot(a)).plus(swap(a)).minus(swap(b)));
        const settled=events.filter(e=>e.time>a&&e.time<=b);
        const funding=settled.reduce((n,e)=>n.plus(qty.mul(mark(e.time)).mul(rates.get(e.time))),new D(0));
        const spotFee=spotFlow.mul(params.spotBp).div(1e4),perpFee=perpFlow.mul(params.perpBp).div(1e4);
        const fees=spotFee.plus(perpFee),slip=spotFlow.plus(perpFlow).mul(params.slipBp).div(1e4);
        const carry=new D(params.nominal).mul(params.annualBp).mul(days).div(3650000);
        const net=basis.plus(funding).minus(fees).minus(slip).minus(carry);
        const heads={from:a,to:b,spotOpen:+spot(a),spotClose:+spot(b),swapOpen:+swap(a),swapClose:+swap(b),qty:+qty,events:settled.length};
        history.push({...heads,basis:+basis,funding:+funding,fees:+fees,slip:+slip,carry:+carry,net:+net,spotFlow:+spotFlow,perpFlow:+perpFlow});
      }
      const n=history.length;
      const avg=key=>sum(history,key).div(n).toNumber();
      const breakeven=new D(avg('net')).div(avg('spotFlow')).mul(1e4).plus(params.spotBp).toNumber();
      results.push({coin,days,count:n,positive:history.filter(h=>h.net>0).length,avgBasis:avg('basis'),avgFunding:avg('funding'),
        avgFees:avg('fees'),avgSlip:avg('slip'),avgCarry:avg('carry'),avgNet:avg('net'),breakEvenSpotBp:breakeven,
        low:Math.min(...history.map(x=>x.net)),high:Math.max(...history.map(x=>x.net)),history});
    }
  }
  return {file,start,end,params,results};
}
