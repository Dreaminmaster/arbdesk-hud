import {createHmac} from 'node:crypto';
import {LabMarket} from './lab-feed.mjs';
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const one=a=>{check(a?.length===1,'OKX 返回记录不完整');return a[0]};
export function apiFor({env,key,secret,phrase},send=fetch){
  check(['demo','live'].includes(env)&&[key,secret,phrase].every(v=>typeof v==='string'&&v.trim()&&!/[\r\n]/.test(v)),'请填写所选环境的三项凭证');
  return async(path,data={})=>{
    const post=path==='trade/order'&&data.side;
    const method=post?'POST':'GET',body=post?JSON.stringify(data):'';
    const url='/api/v5/'+path+(post||!Object.keys(data).length?'':'?'+new URLSearchParams(data));
    const ts=new Date().toISOString();
    const headers={'Content-Type':'application/json','x-simulated-trading':env==='demo'?'1':'0'};
    if(!/^(market|public)\//.test(path)){
      Object.assign(headers,{'OK-ACCESS-KEY':key,'OK-ACCESS-PASSPHRASE':phrase,'OK-ACCESS-TIMESTAMP':ts,
        'OK-ACCESS-SIGN':createHmac('sha256',secret).update(ts+method+url+body).digest('base64')});
    }
    if(post)headers.expTime=String(Date.now()+5000);
    let res;
    try{
      res=await send('https://www.okx.com'+url,{method,headers,body:body||undefined,redirect:'error',signal:AbortSignal.timeout(8500)});
      res=await res.json();
    }catch{throw Error('OKX 请求未确认，请检查网络和交易所订单')}
    if(post&&res?.code==='1'&&res.data?.length===1&&res.data[0].clOrdId===data.clOrdId&&
       ['51000','51008','51010','51121','51020','51001','51131'].includes(res.data[0].sCode))
      throw Object.assign(Error('OKX 拒单 '+res.data[0].sCode),{rejected:true});
    const code=res?.data?.[0]?.sCode||res?.code;
    check(res?.code==='0'&&Array.isArray(res.data)&&(!post||code==='0'),'OKX 请求失败，错误码 '+(/^\d+$/.test(code)?code:'未知'));
    return res.data;
  };
}
export function marketFor(api){
  return new LabMarket({client:{
    get:(path,args)=>api(path.slice(8),args),
    async getInstruments(ids){
      const rows=await api('public/instruments',{instType:'SWAP'});
      return Object.fromEntries(ids.map(s=>{
        const x=one(rows.filter(r=>r.instId===s));
        check(x.ctType==='linear'&&x.settleCcy==='USDT'&&x.ctValCcy===s.slice(0,3)&&+x.tickSz>0,'合约规格异常');
        return [s,{...x,ctVal:+x.ctVal,lotSz:+x.lotSz,minSz:+x.minSz,ctMult:+(x.ctMult||1),tickSz:+x.tickSz}];
      }));
    },
    async getTickers(ids){
      const rows=await api('market/tickers',{instType:'SWAP'});
      return Object.fromEntries(ids.map(s=>{
        const x=one(rows.filter(r=>r.instId===s));
        return [s,{bid:+x.bidPx,ask:+x.askPx,ts:+x.ts}];
      }));
    }
  }});
}
