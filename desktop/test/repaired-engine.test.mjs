import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {CartridgeManager} from '../engine/lib/cartridges.mjs';
import {CartridgeRuntime} from '../engine/lib/cartridge-runtime.mjs';
import {OkxLiveClient,createMockOkxTransport} from '../engine/lib/okx-live-client.mjs';
import {LiveProtectionSession} from '../engine/lib/live-protection.mjs';
import {V2PaperEngine} from '../engine/lib/v2-paper-engine.mjs';
import {PAIRS,pairKey,SYMBOLS,H4_MS} from '../engine/lib/v2-strategies.mjs';
import {Desk} from '../engine/lib/service.mjs';
import {intent,settle} from '../engine/lib/verified-orders.mjs';
const E='ETH-USDT-SWAP',B='BTC-USDT-SWAP',tr='v2-trend-1d',st='v2-stat-arb-6pair';
const obj=fn=>Object.fromEntries(SYMBOLS.map(s=>[s,fn(s)]));
function env(t,id=tr){
 const dir=mkdtempSync(join(tmpdir(),'arb-check-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const manager=new CartridgeManager({dataDir:dir});
 for(const c of manager.list())manager.update(c.id,{enabled:c.id===id,mode:'live',allocationUsd:100});
 const now=Date.now(),quotes=obj(()=>({bid:10,ask:10,ts:now})),specs=obj(s=>({instId:s,ctVal:1,ctMult:1,minSz:0.01,lotSz:0.01,tickSz:0.01}));
 const pairs=Object.fromEntries(PAIRS.map(([a,b])=>[pairKey(a,b),{z:0,dir:0,qtyA:0,qtyB:0,cooldown:0}]));
 const symbols=obj(()=>({dir:0,ready:true}));
 const hud={ready:true,active:true,currentBars:true,updatedMs:now,capital:1000,pairs,sleeves:{B:{symbols},C:{pairs}},openPositions:[]};
 const transport=createMockOkxTransport({specs,fillPx:10});
 const control={run:true,mode:'live',errors:[]};
 const opts={dataDir:dir,manager,getMarket:()=>({quotes,specs}),getAccountEquity:()=>1000,
   getV2:()=>hud,getLiveClient:()=>transport,getEngineMode:()=>control.mode,canExecute:()=>control.run,
   protection:new LiveProtectionSession({client:new OkxLiveClient({transport})}),onReview:r=>control.errors.push(r)};
 const rt=new CartridgeRuntime(opts),book=rt.books.get(id);
 function trend(q){symbols[E].dir=Math.sign(q);hud.openPositions=q?[{symbol:E,sleeve:'B',qty:q}]:[]}
 function pair(open){pairs['ETH/BTC']=open?{dir:-1,z:2.2,qtyA:-12,qtyB:18,cooldown:0}:{dir:0,z:0.1,qtyA:0,qtyB:0,cooldown:0}}
 return {dir,manager,rt,opts,book,control,quotes,specs,hud,transport,orders:transport.state.submittedOrders,trend,pair};
}
test('direction to zero sends a reduce-only close exactly once',async t=>{
 const {rt,book,orders,trend}=env(t);trend(20);await rt.evaluateAll();assert.equal(book.positions[E].qty,2);
 trend(0);await rt.evaluateAll();await rt.evaluateAll();
 assert.equal(orders.length,2);assert.equal(orders[1].reduceOnly,true);assert.deepEqual(book.positions,{});
});
test('scaled hedge ratios, paired exit and no residual',async t=>{
 const {rt,book,orders,pair}=env(t,st);pair(true);await rt.evaluateAll();
 assert.equal(book.positions[E].qty,-1.2);assert.equal(book.positions[B].qty,1.8);
 pair(false);await rt.evaluateAll();assert.equal(orders.length,4);assert.deepEqual(book.positions,{});
});
test('unaffordable second leg blocks both orders',async t=>{
 const {rt,specs,orders,pair}=env(t,st);specs[B].minSz=2;pair(true);await rt.evaluateAll();assert.equal(orders.length,0);
});
test('pause, stale signal, stale book and mode switch prevent opening',async t=>{
 const {rt,control,orders,hud,trend,quotes}=env(t);trend(30);control.run=false;await rt.evaluateAll();
 control.run=true;hud.active=false;await rt.evaluateAll();hud.active=true;hud.currentBars=false;await rt.evaluateAll();
 hud.currentBars=true;quotes[E].ts-=90000;await rt.evaluateAll();quotes[E].ts=Date.now();control.mode='paper';await rt.evaluateAll();
 assert.equal(orders.length,0);
});
test('pause while waiting for exchange preflight invalidates the decision',async t=>{
 const {rt,transport,orders,trend}=env(t);trend(20);transport.fetchSwapPositions=async()=>{rt.generation++;return []};
 await rt.evaluateAll();assert.equal(orders.length,0);
});
test('missing data never implies position exit',async t=>{
 const {rt,book,hud,trend,orders}=env(t);trend(10);await rt.evaluateAll();
 delete hud.sleeves.B.symbols[E];await rt.evaluateAll();assert.equal(orders.length,1);assert.equal(book.positions[E].qty,1);
});
test('order id only does not create a position or permit retry',async t=>{
 const {rt,book,transport,orders,trend}=env(t);trend(20);
 transport.fetchOrder=async()=>null;await rt.evaluateAll();await rt.evaluateAll();
 assert.equal(orders.length,1);assert.ok(book.pending);assert.equal(book.fills.length,0);assert.deepEqual(book.positions,{});
});
test('partial fill, restart, duplicate message, final fee and price',async t=>{
 const {rt,opts,book,transport,trend,orders}=env(t);trend(20);
 let filled=false;
 transport.fetchOrder=async()=>({...orders[0],state:filled?'filled':'partially_filled',accFillSz:filled?'2':'0.5',avgPx:filled?'9.9':'9.8',fee:filled?'-0.02':'-0.005',feeCcy:'USDT'});
 await rt.evaluateAll();assert.equal(book.positions[E].qty,0.5);assert.ok(book.pending);
 const second=new CartridgeRuntime(opts);const b=second.books.get(tr);
 await assert.rejects(second.checkPending());assert.equal(b.realizedPnlUsd,-0.005);assert.equal(b.fills.length,1);
 filled=true;await second.checkPending();assert.equal(b.positions[E].qty,2);assert.equal(b.positions[E].avg,9.9);
 assert.equal(b.fills.length,1);assert.equal(b.realizedPnlUsd,-0.02);assert.ok(b.review);await second.evaluateAll();assert.equal(orders.length,1);
});
test('second leg timeout leaves a durable review marker; never resubmits',async t=>{
 const {rt,opts,transport,orders,pair,book}=env(t,st);pair(true);
 const send=transport.submitOrder.bind(transport);
 transport.submitOrder=async b=>{if(b.instId===B)throw Error('timeout');return send(b)};
 await rt.evaluateAll();assert.ok(book.batch&&book.pending&&book.review);assert.equal(orders.length,1);
 const next=new CartridgeRuntime(opts);await next.evaluateAll();assert.equal(orders.length,1);
});
test('mismatched order identity cannot be booked',()=>{
 const pending=intent({instId:E,side:'buy',sz:'1'},null,{ctVal:1},'test');
 assert.throws(()=>settle({pending},tr,{instId:B,ordId:'other'}),/标识/);
});
test('partial close uses actual amount and actual cumulative fees',()=>{
 const p={qty:2,avg:10},pending=intent({instId:E,side:'sell',sz:'2'},p,{ctVal:1},'close');
 const book={pending,positions:{[E]:p},realizedPnlUsd:0,fills:[]};
 const msg={...pending.body,ordId:'1',avgPx:'12',accFillSz:'1',fee:'-0.01',feeCcy:'USDT',state:'partially_filled'};
 settle(book,tr,msg);settle(book,tr,msg);assert.equal(book.realizedPnlUsd,1.99);
 settle(book,tr,{...msg,state:'canceled'});assert.equal(book.positions[E].qty,1);assert.ok(book.review);assert.equal(book.fills.length,1);
});
test('funding at settlement uses historical qty and is charged once',async t=>{
 const {rt,book,quotes,specs,manager}=env(t);
 const cart={...manager.get(tr),mode:'paper',entry:'test'};
 const now=Date.now(),ft=Math.floor((now-60000)/3600000)*3600000;
 book.positions[E]={qty:3,avg:10};book.fills=[{symbol:E,qty:2,ts:ft-60000,mode:'paper'},{symbol:E,qty:1,ts:ft+1000,mode:'paper'}];
 rt.fundingHistory=async()=>({[ft]:0.01,[ft-28800000]:0.6});
 const ctx={nowMs:now,quotes,specs};await rt.accruePaper(cart,ctx);await rt.accruePaper(cart,ctx);
 assert.equal(book.fundingUsd,-0.2);assert.equal(book.fundingLog.length,1);
});
test('refresh completed 4h bars as a complete snapshot, no partial commit',async t=>{
 const {dir}=env(t);let missing=true;
 const end=Math.floor(Date.now()/H4_MS)*H4_MS;
 const engine=new V2PaperEngine({stateDir:dir,client:{getCandles4h:async s=>missing&&s===E?[]:[[end-H4_MS,10,11,9,10],[end,4,5,3,4]]}});
 engine.c4=obj(()=>[[end-2*H4_MS,10,11,9,10]]);
 await assert.rejects(engine.refreshClosedBars(end));assert.equal(engine.c4[B].length,1);
 missing=false;await engine.refreshClosedBars(end);assert.equal(engine.latestCommon4hClose(),end);
 await engine.refreshClosedBars(end+1000);assert.equal(engine.c4[E].length,2);
});
test('isolated lab rejects global live mode before touching credentials',async()=>{
 const desk=Object.create(Desk.prototype);desk.lab=true;
 await assert.rejects(desk.command('/api/start',{cfg:{mode:'live'}}),/隔离/);
});

import {forecast,localRisk} from '../engine/lib/local-risk.mjs';
import {labUi} from '../engine/lib/lab-ui.mjs';
test('walk-forward forecast excludes its own target and all future observations',()=>{
  const values=Array.from({length:90},(_,i)=>1+Math.sin(i));
  assert.deepEqual(forecast(values,55),forecast([...values.slice(0,55),12345,12345],55));
});
test('insufficient history, gaps and tied errors suppress the model',()=>{
  const a=Array.from({length:90},(_,i)=>[86400000*i,1,1,1,1]);
  assert.equal(localRisk(a).show,false);
  assert.equal(localRisk(a.slice(0,74)),null);
  a.splice(11,1);assert.equal(localRisk(a),null);
});
test('lab intervention labels the paper account and escapes all model messages',()=>{
  assert.match(labUi('index.html','可用余额'),/模拟权益/);
  assert.match(labUi('app.js','<div class="desk-signal-block">'),/esc\(line\)/);
});
test('lab risk haircut is never recorded as a withdrawal or reset of the high water mark',t=>{
 const {rt}=env(t),cart={id:'v3-btc-eth',mode:'paper',allocationUsd:54};
 const b=rt.ensureBook(cart);b.peakEquity=58;b.realizedPnlUsd=-5;
 rt.rebaseFlatBook(cart,20);rt.markBook(cart,{},{});
 assert.equal(b.startEquity,54);assert.equal(b.equityUsd,49);assert.equal(b.peakEquity,58);
 assert.ok(b.drawdownPct>15);
});
test('a V1 hedge overlapping a V2 position fails reconciliation before repair',async t=>{
 const {rt,book}=env(t);book.positions[E]={qty:1,avg:10};
 rt.getV1Positions=()=>[{qty:1,entrySell:10,legs:[{kind:'swap',side:'sell',symbol:E,unit:1}]}];
 await assert.rejects(rt.reconcile(),/冲突/);
});
