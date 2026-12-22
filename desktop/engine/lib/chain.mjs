// Ethereum mainnet, fixed read-only RPC. No wallet, signer, approval or transaction method.
import {fetch,ProxyAgent} from 'undici';
import {D,finite,pos} from './numbers.mjs';
import {problem} from './exchange.mjs';
import {makeLeg,isFresh} from './depth.mjs';
import {floorStep} from './numbers.mjs';
const endpoint='https://ethereum-rpc.publicnode.com';
const tokens={WETH:'c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',USDC:'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',USDT:'dac17f958d2ee523a2206206994597c13d831ec7'};
const factories=[['Uniswap V2','0x5c69bee701ef814a2b6a3edd4b1652cb9cc5aa6f'],['Sushi V2','0xc0aee478e3658e2610c5f7a4a2e1777ce9e4f2ac']];
let dispatcher;
const batch=async calls=>{
  if(!calls.every(([m])=>['eth_chainId','eth_getBlockByNumber','eth_call','eth_gasPrice'].includes(m)))throw problem('只读 RPC 方法无效');
  const proxy=process.env.HTTPS_PROXY||process.env.https_proxy;
  if(!dispatcher&&/^https?:\/\//i.test(proxy||''))dispatcher=new ProxyAgent(proxy);
  const r=await fetch(endpoint,{method:'POST',headers:{'content-type':'application/json'},signal:AbortSignal.timeout(9500),
    dispatcher,redirect:'error',body:JSON.stringify(calls.map(([method,params],id)=>({id:id+1,jsonrpc:'2.0',method,params})))});
  if(!r.ok)throw problem('公开 RPC 响应 HTTP '+r.status);
  const rows=await r.json();
  return calls.map((_,i)=>{
    const found=Array.isArray(rows)&&rows.find(x=>x.id===i+1);
    if(!found||found.error||!found.result)throw problem('未获得完整的同区块储备数据');
    return found.result;
  });
};
const uint=raw=>BigInt('0x'+raw);
const word=(s,i)=>s.slice(2+i*64,66+i*64);
const units=(x,d)=>new D(x.toString()).div(new D(10).pow(d)).toNumber();
export function swap(input,x,y){
  if(input<=0n||x<=0n||y<=0n)throw problem('池子没有足够流动性');
  return input*997n*y/(x*1000n+input*997n);
}
export function compareCex(pools,bookMap,c,quote,amount,gasQuote,now=Date.now()){
  const out=[];
  if(!c||c.mode==='demo'||!bookMap)return out;
  for(const b of bookMap.values()){
    if(b.kind!=='spot'||b.base!=='ETH'||b.quote!==quote||!isFresh([b],c,now)||b.source==='DEMO')continue;
    for(const p of pools){
      const received=swap(amount,p.usd,p.eth);
      const qty=floorStep(units(received,18),b.step);
      const sell=makeLeg(b,'sell',qty,c);
      if(sell){
        out.push({from:p.name,to:b.venue,qty,net:sell.cost-sell.slippage-sell.feeCost-units(amount,6)-gasQuote,at:b.at});
      }
      const target=floorStep(units(amount,6)/(b.asks[0][0]*(1+b.fee+c.slipBps/1e4)),b.step);
      const buy=makeLeg(b,'buy',target,c);
      if(buy&&buy.cost+buy.feeCost+buy.slippage<=units(amount,6)+1e-9){
        const baseUnits=BigInt(new D(buy.qty).mul('1e18').floor().toFixed(0));
        const proceeds=swap(baseUnits,p.eth,p.usd);
        out.push({from:b.venue,to:p.name,qty:buy.qty,net:units(proceeds,6)-buy.cost-buy.feeCost-buy.slippage-gasQuote,at:b.at});
      }
    }
  }
  return out.sort((a,b)=>b.net-a.net);
}
export async function chainQuote({quote='USDC',size=100,gas=240000},rpc=batch,feed=null){
  if(!['USDT','USDC'].includes(quote)||!pos(+size)||!Number.isSafeInteger(+gas)||+gas<=0)throw problem('请输入有效的稳定币金额和 Gas 用量');
  const amount=BigInt(new D(size).mul(1e6).floor().toFixed(0));
  if(amount<1n)throw problem('金额小于最小代币单位');
  const [chain,head,wei]=await rpc([['eth_chainId',[]],['eth_getBlockByNumber',['latest',false]],['eth_gasPrice',[]]]);
  if(BigInt(chain)!==1n||!head.number||!head.hash)throw problem('RPC 链标识或区块错误');
  const block=head.number,tag={blockHash:head.hash,requireCanonical:true};
  const data='0xe6a43905'+tokens.WETH.padStart(64,'0')+tokens[quote].padStart(64,'0');
  const pairs=await rpc(factories.map(([,to])=>['eth_call',[{to,data},tag]]));
  const addresses=pairs.map(x=>'0x'+word(x,0).slice(24));
  if(addresses.some(x=>!/^0x[0-9a-f]{40}$/i.test(x)||BigInt(x)===0n))throw problem('交易池不存在');
  const values=await rpc(addresses.flatMap(to=>['0x0902f1ac','0x0dfe1681','0xd21220a7'].map(data=>['eth_call',[{to,data},tag]])));
  const pools=addresses.map((addr,i)=>{
    const [r,t0,t1]=values.slice(3*i,3*i+3);
    const actual=[word(t0,0).slice(24).toLowerCase(),word(t1,0).slice(24).toLowerCase()];
    if(!actual.includes(tokens.WETH)||!actual.includes(tokens[quote]))throw problem('池子代币地址不匹配');
    const eth=uint(word(r,actual.indexOf(tokens.WETH))),usd=uint(word(r,actual.indexOf(tokens[quote])));
    if(eth===0n||usd===0n)throw problem('交易池储备为零');
    return {name:factories[i][0],addr,eth,usd,mark:units(usd,6)/units(eth,18)};
  });
  const gasEth=units(BigInt(gas)*BigInt(wei),18),gasQuote=gasEth*Math.max(...pools.map(x=>x.mark));
  const rows=pools.map((p,i)=>{
    const other=pools[1-i],eth=swap(amount,p.usd,p.eth),final=swap(eth,other.eth,other.usd);
    return {from:p.name,to:other.name,eth:units(eth,18),out:units(final,6),net:units(final-amount,6)-gasQuote};
  });
  const ts=Number(BigInt(head.timestamp))*1000;
  const cross=Math.abs(Date.now()-ts)<=60000?compareCex(pools,feed?.books,feed?.c,quote,amount,gasQuote):[];
  return {quote,size:units(amount,6),height:Number(BigInt(block)),hash:head.hash,ts,cross,
    gasPrice:units(BigInt(wei),9),gasEth,gasQuote,pools:pools.map(p=>({name:p.name,addr:p.addr,eth:units(p.eth,18),usd:units(p.usd,6),mark:p.mark})),rows};
}
