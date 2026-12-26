import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {apiFor} from '../engine/lib/okx-trade.mjs';
import {Broker} from '../engine/lib/broker.mjs';
const D=86400000,T=Date.UTC(2026,8,1),btc='BTC-USDT-SWAP',eth='ETH-USDT-SWAP';
const config={env:'live',plan:'v4',limit:54},arm={uid:'123',confirm:'确认实盘'};
function setup(t){
  t.mock.method(Date,'now',()=>T+40000);
  const dir=mkdtempSync(join(tmpdir(),'broker-'));t.after(()=>rmSync(dir,{recursive:true}));
  const x={pos:[],sl:[],sent:[],eq:54,lever:1,perm:'read_only,trade'};
  const api=async(path,d)=>{
    switch(path){
      case 'account/config':return [{uid:'123',perm:x.perm,posMode:'net_mode'}];
      case 'account/balance':return [{details:[{ccy:'USDT',eq:x.eq,availBal:50}]}];
      case 'account/leverage-info':return [btc,eth].map(instId=>({instId,mgnMode:'isolated',lever:x.lever}));
      case 'account/positions':return x.pos;
      case 'trade/orders-pending':return x.orders||[];
      case 'trade/orders-algo-pending':return x.sl;
      case 'public/instruments':return [btc,eth].map(instId=>({instId,ctVal:.01,lotSz:.01,minSz:.01,tickSz:.1,state:'live',ctValCcy:instId.slice(0,3),settleCcy:'USDT',ctType:'linear'}));
      case 'market/candles':return Array.from({length:99},(_,i)=>[T-(i+1)*D,1990,1991+(i||d.instId===eth?0:11),1985,i||d.instId===eth?1990:2000,0,0,0,'1']);
      case 'market/tickers':return [btc,eth].map(instId=>({instId,bidPx:1999.9,askPx:2000,ts:x.stale?0:Date.now()}));
      case 'trade/order':{
        if(d.side){
          x.sent.push(d);if(x.timeout)throw Error('timeout');
          return [{sCode:'0',ordId:'42',clOrdId:d.clOrdId}];
        }
        const a=x.sent.at(-1);
        assert.equal(a.clOrdId,d.clOrdId);
        if(a.reduceOnly){x.pos=[];x.sl=[]}
        else{
          x.pos=[{instId:btc,pos:x.partial?.01:a.sz,posSide:'net',posId:'1234',mgnMode:'isolated',lever:1,avgPx:'2000'}];
          const sl=a.attachAlgoOrds[0];
          if(!x.noSL)x.sl=[{...sl,tdMode:'isolated',state:'live',side:'sell',instId:btc,sz:a.sz,reduceOnly:'true',algoClOrdId:sl.attachAlgoClOrdId}];
        }
        return [{...a,ordId:'42',avgPx:2000,accFillSz:x.partial?.01:a.sz,state:x.partial?'canceled':'filled',feeCcy:'USDT',fee:'-0.01'}];
      }
      default:throw Error(path);
    }
  };
  x.newBroker=()=>new Broker(dir,()=>api,undefined,async()=>{});
  x.b=x.newBroker();return x;
}
test('connection is read only, explicit live consent, verified stop, no pyramiding and reduce-only exit',async t=>{
  const {b,sent}=setup(t);const c=await b.run('connect',config);assert.ok(c.checked,c.msg);assert.equal(sent.length,0);
  await b.run('arm',{...arm,confirm:'确认模拟'});assert.equal(sent.length,0);
  const s=await b.run('arm',arm);assert.ok(s.armed,s.msg);assert.equal(s.positions[0].stop,1900);
  await b.run('refresh');assert.equal(sent.length,1);assert.equal(sent[0].tdMode,'isolated');
  await b.run('pause');await b.run('close',{uid:'123',confirm:'确认平仓'});
  assert.equal(sent[1].reduceOnly,true);assert.equal(sent[1].side,'sell');assert.equal(b.positions.length,0);
});
for(const [name,patch] of Object.entries({withdraw:{perm:'read_only,trade,withdraw'},stale:{stale:true},leverage:{lever:2},external:{pos:[{pos:1,instId:btc}]},orders:{orders:[{}]}})){
  test(name+' blocks sending',async t=>{const x=Object.assign(setup(t),patch);await x.b.run('connect',config);await x.b.run('arm',arm);assert.equal(x.sent.length,0);assert.equal(x.b.armed,false)});
}
test('lost acknowledgement is reconciled after restart, never resubmitted',async t=>{
  const x=setup(t);x.timeout=true;await x.b.run('connect',config);await x.b.run('arm',arm);
  assert.ok(JSON.parse(readFileSync(x.b.file)).pending);assert.ok(!x.b.armed);
  const after=x.newBroker();await after.run('connect',config);assert.equal(after.armed,false);assert.equal(after.positions[0].stop,1900);
  await after.run('arm',arm);assert.equal(x.sent.length,1);
});
for(const flag of ['noSL','partial'])test(flag+' pauses automatically and allows confirmed reduction',async t=>{
  const x=setup(t);x[flag]=true;await x.b.run('connect',config);await x.b.run('arm',arm);
  assert.equal(x.sent.length,1);assert.ok(!x.b.armed);x.partial=false;
  await x.b.run('close',{uid:'123',confirm:'确认平仓'});assert.equal(x.sent[1].reduceOnly,true);
});
test('daily account loss blocks new orders even after balance recovery',async t=>{
  const x=setup(t);await x.b.run('connect',config);x.eq=51;await x.b.run('arm',arm);x.eq=54;await x.b.run('refresh');
  assert.equal(x.sent.length,0);assert.match(x.b.signal,/3%/);
});
test('signed API restricted to OKX with explicit simulated environment',async()=>{
  for(const env of ['demo','live']){
    const api=apiFor({env,key:'example',secret:'fixture',phrase:'test'},async(url,o)=>{
      assert.equal(url,'https://www.okx.com/api/v5/trade/order');assert.equal(o.headers['x-simulated-trading'],env==='demo'?'1':'0');
      assert.ok(o.headers['OK-ACCESS-SIGN']);assert.equal(o.redirect,'error');assert.equal(o.method,'POST');
      return {json:async()=>({code:'0',data:[{sCode:'0'}]})};
    });
    await api('trade/order',{side:'buy'});
  }
});

test('UTC publication delay waits without sending; next refresh trades on confirmed bars',async t=>{
  const x=setup(t);
  Date.now.mock.mockImplementation(()=>T+1000);
  await x.b.run('connect',config);await x.b.run('arm',arm);
  assert.equal(x.sent.length,0);assert.ok(x.b.armed);
  Date.now.mock.mockImplementation(()=>T+50000);await x.b.run('refresh');
  assert.equal(x.sent.length,1);
});
test('minimum size is visible and never rounded up',async t=>{
  const x=setup(t);await x.b.run('connect',{...config,limit:.01});
  const state=await x.b.run('arm',arm);assert.equal(x.sent.length,0);
  assert.match(state.details[0],/低于最小下单量/);
});
test('V5 short exposure is halved only when the model qualifies',async()=>{
  const {decide}=await import('../engine/lib/trade-signal.mjs');
  const s='example',bars=Array.from({length:25},(_,i)=>[T-(24-i)*D,2000,2001,i===24?1989:1998,i===24?1990:2000]);
  const ctx={symbols:[s],positions:[],equityUsd:54,nowMs:T+31000,cartridge:{allocationUsd:54,params:{targetVolPct:12.5}},
    bars1d:{[s]:bars},quotes:{[s]:{bid:1989.9,ask:1990,ts:T+30900}},localRisk:{[s]:{knn:2,base:1,show:true}},
    specs:{[s]:{state:'live',ctValCcy:'base',ctVal:.01,ctMult:1,lotSz:.01,minSz:.01}}};
  const normal=decide(ctx,[],false)[0].targetContracts;
  const half=decide(ctx,[],true)[0].targetContracts;
  assert.ok(normal<0&&half<0&&Math.abs(half-normal/2)<.01);
  ctx.localRisk[s].show=false;assert.equal(decide(ctx,[],true)[0].targetContracts,normal);
  ctx.quotes[s].ask=2010;assert.equal(decide(ctx,[],false).length,0);
});
test('custom live strategy and model apply size, stop and version pinning',async t=>{
  const x=setup(t),lib=x.b.library;
  lib.change('add',{type:'model',id:'half',name:'half',script:'function evaluate(ctx){return 0.5}'});
  const item={id:'mine',name:'mine',model:'half',stopLossPct:2,script:'export async function evaluate(ctx){return [{symbol:ctx.symbols[0],targetContracts:.2}]}'};
  lib.change('add',item);
  const c={...config,plan:'mine'};
  await x.b.run('connect',c);const r=await x.b.run('arm',arm);
  assert.equal(r.armed,true,r.msg);assert.equal(x.sent[0].sz,'0.1');assert.equal(r.positions[0].stop,1960);
  const b=x.newBroker();const changed=await b.run('connect',{...c,model:'off'});
  assert.match(changed.msg,/原策略/);assert.equal(changed.armed,false);
});
test('script cannot exceed the broker budget or choose an arbitrary instrument',async t=>{
  for(const [symbol,sz] of [[btc,500],['OTHER',.1]]){
    const x=setup(t);x.b.library.change('add',{id:'mine',name:'mine',script:'function evaluate(){return '+JSON.stringify([{symbol,targetContracts:sz}])+'}'});
    await x.b.run('connect',{...config,plan:'mine'});await x.b.run('arm',arm);assert.equal(x.sent.length,0);
  }
});
test('a second window cannot claim an occupied ledger',async t=>{
  const x=setup(t);x.b.claim=()=>false;
  assert.match((await x.b.run('connect',config)).msg,/另一窗口/);
  assert.equal(x.b.api,null);
});
