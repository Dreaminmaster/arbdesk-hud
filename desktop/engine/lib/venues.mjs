import {createHmac,createHash} from 'node:crypto';
import {apiFor} from './okx-trade.mjs';
const check=(x,s)=>{if(!x)throw Error(s)};
const list=x=>{check(Array.isArray(x),'交易所响应不完整');return x};
const single=x=>{check(list(x).length===1,'记录缺失或重复');return x[0]};
const inst=s=>s.replace(/USDT$/,'-USDT-SWAP'),symbol=s=>s.split('-')[0]+'USDT';
const wants=['BTCUSDT','ETHUSDT'];
const sign=(secret,msg)=>createHmac('sha256',secret).update(msg).digest('hex');
const upper=s=>s.toUpperCase();
async function http(send,url,opts){
  try{
    const r=await send(url,{...opts,redirect:'error',signal:AbortSignal.timeout(8500)});
    const body=await r.json();
    if(r.ok===false||body?.retCode||body?.code<0)throw Error(String(body?.retCode??body?.code??r.status));
    return body;
  }catch(e){throw Error('交易所请求未确认，请核对订单。'+(/^[-0-9]+$/.test(e.message)?e.message:''))}
}
export function adapter(d,send=fetch){
  const {key,secret,env,venue='okx'}=d;
  check(['demo','live'].includes(env),'无效的交易环境');
  if(venue==='okx')return apiFor(d,send);
  const demo=env==='demo';
  if(d.gateway){
    const {port}=d.gateway;
    check(Number.isInteger(port)&&port>=1024&&port<=65535&&key,'请提供本机插件访问令牌');
    return async(path,params={})=>{
      const r=await http(send,'http://127.0.0.1:'+port+'/arbdesk/v1',{method:'POST',headers:{Authorization:'Bearer '+key,'Content-Type':'application/json'},body:JSON.stringify({venue,env,path,params})});
      check(r.env===env&&r.venue===venue&&r.code==='0','插件环境或返回值不符');return list(r.data);
    };
  }
  check(['bybit','binance'].includes(venue)&&[key,secret].every(v=>typeof v==='string'&&v.trim()&&!/[\r\n]/.test(v)),'请填写 API Key 和 Secret');
  const by=venue==='bybit',base=by?(demo?'https://api-demo.bybit.com':'https://api.bybit.com'):(demo?'https://demo-fapi.binance.com':'https://fapi.binance.com');
  async function req(path,args={},auth=true,method='GET'){
    const ts=String(Date.now()),headers={};
    const spot=path.startsWith('/sapi/')||path.startsWith('/api/');
    let query=new URLSearchParams(args).toString(),body;
    if(by){
      if(method==='POST'){body=JSON.stringify(args);query='';headers['Content-Type']='application/json'}
      if(auth)Object.assign(headers,{'X-BAPI-API-KEY':key,'X-BAPI-TIMESTAMP':ts,'X-BAPI-RECV-WINDOW':'5000','X-BAPI-SIGN':sign(secret,ts+key+'5000'+(body||query))});
    }else if(auth){
      headers['X-MBX-APIKEY']=key;
      query+=(query?'&':'')+'recvWindow=5000&timestamp='+ts;
      query+='&signature='+sign(secret,query);
    }
    const res=await http(send,(spot?'https://api.binance.com':base)+path+(query?'?'+query:''),{headers,method,body});
    if(by)check(res.retCode===0&&res.result,'Bybit 返回异常');
    return res;
  }
  const linear={category:'linear'};
  const byList=async(path,args)=>{const r=(await req(path,{...linear,...args})).result;check(!r.nextPageCursor||r.list?.length<Number(args.limit||50),'交易所列表可能分页，请使用独立空账户');return list(r.list)};
  const spec=async s=>{
    if(by){
      const x=single((await req('/v5/market/instruments-info',{...linear,symbol:s},false)).result.list);
      check(x.symbol===s&&x.status==='Trading'&&x.contractType==='LinearPerpetual','品种不可交易');
      return [x.lotSizeFilter.qtyStep,x.lotSizeFilter.minOrderQty,x.priceFilter.tickSize,x.lotSizeFilter.minNotionalValue];
    }
    const x=single((await req('/fapi/v1/exchangeInfo',{},false)).symbols.filter(x=>x.symbol===s&&x.status==='TRADING'&&x.contractType==='PERPETUAL'));
    const f=k=>x.filters.find(v=>v.filterType===k);
    return [Math.max(+f('LOT_SIZE').stepSize,+f('MARKET_LOT_SIZE').stepSize),Math.max(+f('LOT_SIZE').minQty,+f('MARKET_LOT_SIZE').minQty),f('PRICE_FILTER').tickSize,f('MIN_NOTIONAL').notional];
  };
  let byPositions;
  const byPos=()=>byPositions??=byList('/v5/position/list',{settleCoin:'USDT',limit:200});
  let byOrders;
  const pending=()=>byOrders??=byList('/v5/order/realtime',{settleCoin:'USDT',openOnly:0,limit:50});
  let configs;
  const config=()=>configs??=req('/fapi/v1/symbolConfig');
  async function call(path,p={}){
    const s=p.instId&&symbol(p.instId);
    switch(path){
      case 'account/config':{
        if(by){
          const c=(await req('/v5/user/query-api')).result;
          const perm=c.permissions;
          check(+c.readOnly===0&&Array.isArray(perm.Wallet)&&!perm.Wallet.length&&(perm.ContractTrade?.includes('Order')||perm.Derivatives?.includes('DerivativesTrade')),'Bybit 仅开放合约交易，关闭钱包权限');
          return [{uid:String(c.userID),perm:'trade',posMode:'net_mode'}];
        }
        const cfg=await req('/fapi/v1/accountConfig');
        check(cfg.canTrade===true&&cfg.dualSidePosition===false&&cfg.multiAssetsMargin===false,'需要单向、单资产合约账户');
        let uid=cfg.uid;
        if(!demo){
          const perm=await req('/sapi/v1/account/apiRestrictions');
          check(perm.enableWithdrawals===false&&perm.enableFutures===true,'请关闭提币权限并开启合约权限');
          uid=(await req('/api/v3/account',{omitZeroBalances:true})).uid;
        }
        if(demo&&!uid)uid=BigInt('0x'+createHash('sha256').update(key).digest('hex').slice(0,16)).toString();
        return [{uid:String(uid),perm:'trade',posMode:'net_mode'}];
      }
      case 'account/balance':{
        if(by){
          const a=single((await req('/v5/account/wallet-balance',{accountType:'UNIFIED',coin:'USDT'})).result.list);
          const x=single(a.coin.filter(v=>v.coin==='USDT'));
          return [{details:[{ccy:'USDT',eq:x.equity,availBal:+x.walletBalance-Number(x.totalPositionIM||0)-Number(x.totalOrderIM||0)-Number(x.locked||0)-Number(x.borrowAmount||0)}]}];
        }
        const x=single(list(await req('/fapi/v3/balance')).filter(v=>v.asset==='USDT'));
        return [{details:[{ccy:'USDT',eq:+x.balance+ +x.crossUnPnl,availBal:x.availableBalance}]}];
      }
      case 'account/leverage-info':{
        if(by){
          check((await req('/v5/account/info')).result.marginMode==='ISOLATED_MARGIN','Bybit 需逐仓模式');
          return Promise.all(wants.map(async symbol=>{
            const r=single(await byList('/v5/position/list',{symbol}));
            check(r.positionIdx===0&&r.symbol===symbol,'请使用单向持仓');
            return {instId:inst(symbol),mgnMode:'isolated',lever:r.leverage};
          }));
        }
        return list(await config()).filter(x=>wants.includes(x.symbol)).map(x=>({instId:inst(x.symbol),lever:x.leverage,mgnMode:x.marginType.toLowerCase()}));
      }
      case 'account/positions':{
        const a=by?await byPos():list(await req('/fapi/v3/positionRisk'));
        return Promise.all(a.filter(x=>Number(by?x.size:x.positionAmt)!==0).map(async x=>{
          const c=by?x:single((await config()).filter(v=>v.symbol===x.symbol));
          return {instId:inst(x.symbol),pos:by?(x.side==='Buy'?1:-1)*x.size:x.positionAmt,avgPx:by?x.avgPrice:x.entryPrice,
            posSide:(by?x.positionIdx===0:x.positionSide==='BOTH')?'net':'hedge',posId:x.symbol+(by?x.positionIdx:x.positionSide),
            mgnMode:by?'isolated':c.marginType.toLowerCase(),lever:c.leverage,upl:by?x.unrealisedPnl:x.unRealizedProfit};
        }));
      }
      case 'trade/orders-pending':return by?(await pending()).filter(x=>x.stopOrderType!=='StopLoss'):list(await req('/fapi/v1/openOrders'));
      case 'trade/orders-algo-pending':{
        if(by)return (await pending()).filter(x=>x.stopOrderType==='StopLoss'&&x.orderStatus==='Untriggered').map(x=>({
          instId:inst(x.symbol),side:x.side.toLowerCase(),sz:x.qty,slTriggerPx:x.triggerPrice,slTriggerPxType:x.triggerBy==='MarkPrice'?'mark':'other',
          slOrdPx:x.orderType==='Market'?-1:0,tdMode:'isolated',reduceOnly:x.reduceOnly,state:'live',positionStop:x.positionIdx===0&&!!x.orderId}));
        return list(await req('/fapi/v1/openAlgoOrders')).map(x=>({instId:inst(x.symbol),side:x.side.toLowerCase(),sz:x.quantity,
          slTriggerPx:x.triggerPrice,slTriggerPxType:x.workingType==='MARK_PRICE'?'mark':'other',slOrdPx:x.orderType==='STOP_MARKET'?-1:0,
          tdMode:'isolated',reduceOnly:x.reduceOnly,state:x.algoStatus==='NEW'?'live':'other',algoClOrdId:x.clientAlgoId}));
      }
      case 'public/instruments':return Promise.all(wants.map(async symbol=>{
        const [lotSz,minSz,tickSz,minCost]=await spec(symbol);
        check(+minCost>0&&+lotSz>0&&+tickSz>0&&+minSz>0,'缺少最小金额或精度');
        return {instId:inst(symbol),ctValCcy:symbol.slice(0,3),ctVal:1,ctMult:1,ctType:'linear',state:'live',settleCcy:'USDT',lotSz,minSz,tickSz,minCost:+minCost};
      }));
      case 'market/candles':{
        const arr=by?(await req('/v5/market/kline',{...linear,symbol:s,interval:'D',limit:100},false)).result.list:
          await req('/fapi/v1/klines',{symbol:s,interval:'1d',limit:100},false);
        return list(arr).map(x=>[...x.slice(0,5),0,0,0,+x[0]+86400000<=Date.now()?'1':'0']);
      }
      case 'market/tickers':return Promise.all(wants.map(async symbol=>{
        const r=by?await req('/v5/market/tickers',{...linear,symbol},false):await req('/fapi/v1/ticker/bookTicker',{symbol},false);
        const x=by?single(r.result.list):r;
        check(x.symbol===symbol,'盘口品种不符');
        return {instId:inst(symbol),bidPx:by?x.bid1Price:x.bidPrice,askPx:by?x.ask1Price:x.askPrice,ts:r.time};
      }));
      case 'trade/order':{
        if(p.side){
          const sl=p.attachAlgoOrds?.[0];
          if(by){
            const r=(await req('/v5/order/create',{...linear,symbol:s,positionIdx:0,side:p.side==='buy'?'Buy':'Sell',orderType:'Market',qty:p.sz,orderLinkId:p.clOrdId,
              ...(sl?{stopLoss:sl.slTriggerPx,slTriggerBy:'MarkPrice',tpslMode:'Full',slOrderType:'Market'}:{reduceOnly:true})},true,'POST')).result;
            return [{sCode:'0',ordId:r.orderId,clOrdId:r.orderLinkId}];
          }
          const r=await req('/fapi/v1/order',{symbol:s,side:upper(p.side),type:'MARKET',quantity:p.sz,newClientOrderId:p.clOrdId,newOrderRespType:'RESULT',...(p.reduceOnly?{reduceOnly:'true'}:{})},true,'POST');
          check(r.clientOrderId===p.clOrdId&&r.orderId,'币安订单回执不匹配');
          if(sl&&+r.executedQty>0){
            const stop=await req('/fapi/v1/algoOrder',{algoType:'CONDITIONAL',symbol:s,side:p.side==='buy'?'SELL':'BUY',type:'STOP_MARKET',
              quantity:r.executedQty,triggerPrice:sl.slTriggerPx,workingType:'MARK_PRICE',reduceOnly:'true',clientAlgoId:sl.attachAlgoClOrdId},true,'POST');
            check(stop.algoId&&stop.clientAlgoId===sl.attachAlgoClOrdId,'币安止损未确认');
          }
          return [{sCode:'0',ordId:String(r.orderId),clOrdId:r.clientOrderId}];
        }
        const query={symbol:s,orderLinkId:p.clOrdId};
        const x=by?single(await byList('/v5/order/realtime',query)):await req('/fapi/v1/order',{symbol:s,origClientOrderId:p.clOrdId});
        const qty=by?x.cumExecQty:x.executedQty;
        let fee=0;
        if(+qty>0){
          if(by){
            check(x.cumFeeDetail&&Object.keys(x.cumFeeDetail).join()==='USDT','需要 USDT 手续费明细');
            fee=-Number(x.cumFeeDetail.USDT);
          }else{
            const trades=list(await req('/fapi/v1/userTrades',{symbol:s,orderId:x.orderId,limit:1000}));
            check(trades.every(t=>String(t.orderId)===String(x.orderId)&&t.commissionAsset==='USDT')&&Math.abs(trades.reduce((a,t)=>a+ +t.qty,0)-qty)<1e-9,'需核实完整 USDT 成交');
            fee=-trades.reduce((a,t)=>a+ +t.commission,0);
          }
        }
        check(x.symbol===s,'成交品种不符');
        const status=upper(x.orderStatus||x.status);
        return [{instId:inst(x.symbol),ordId:String(x.orderId),clOrdId:by?x.orderLinkId:x.clientOrderId,sz:by?x.qty:x.origQty,side:x.side.toLowerCase(),fee,feeCcy:'USDT',
          state:status==='FILLED'?'filled':['CANCELED','CANCELLED','EXPIRED','REJECTED'].includes(status)?'canceled':+qty?'partially_filled':'live',
          avgPx:x.avgPrice,accFillSz:qty,uTime:by?x.updatedTime:x.updateTime}];
      }
      default:throw Error('未知接口');
    }
  }
  return (path,p)=>{
    if(path==='account/balance')byOrders=byPositions=configs=null;
    return call(path,p);
  };
}
