import test from 'node:test';
import assert from 'node:assert/strict';
import {sandbox,Extensions} from '../engine/lib/extensions.mjs';
import {adapter} from '../engine/lib/venues.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('isolated scripts handle promises, deny host objects and interrupt loops',async()=>{
  assert.deepEqual(await sandbox('export async function evaluate(ctx){return [typeof process, typeof fetch,typeof require,ctx.a]}',{a:2}),['undefined','undefined','undefined',2]);
  await assert.rejects(sandbox('function evaluate(){for(;;){}}',{}));
});
test('registry persists changes, guards referenced models and built-ins',t=>{
  const dir=mkdtempSync(join(tmpdir(),'modules-'));t.after(()=>rmSync(dir,{recursive:true}));
  const reg=new Extensions(dir),model={type:'model',id:'test',name:'test',script:'function evaluate(){return .8}'};
  reg.change('add',model);reg.change('add',{id:'demo',type:'strategy',name:'demo',model:'test'});
  assert.throws(()=>reg.change('delete',model));assert.throws(()=>reg.change('add',{id:'v4',name:'x'}));
  reg.change('replace',{id:'demo',type:'strategy',name:'demo',params:{breakoutDays:25}});
  reg.change('delete',model);
  assert.equal(new Extensions(dir).get('strategy','demo').params.breakoutDays,25);
  assert.throws(()=>reg.change('add',{type:'venue',id:'test',name:'x',port:80}));
});
test('gateway sends a separate token to loopback only, rejects wrong environment',async()=>{
  const api=adapter({gateway:{port:9000},env:'demo',venue:'example',key:'token',secret:'never'},async(url,o)=>{
    assert.equal(url,'http://127.0.0.1:9000/arbdesk/v1');assert.equal(o.redirect,'error');assert.ok(!JSON.stringify(o).includes('never'));
    return {json:async()=>({venue:'example',env:'live',code:'0',data:[]})};
  });await assert.rejects(api('account/config'));
});
const req={instId:'ETH-USDT-SWAP',side:'buy',clOrdId:'AD01',sz:'0.005',attachAlgoOrds:[{slTriggerPx:'1500',attachAlgoClOrdId:'SL01'}]};
for(const venue of ['binance','bybit'])for(const env of ['demo','live']){
  test(venue+' '+env+' entry, stop and reduce-only exit mapping',async()=>{
    const calls=[];
    const api=adapter({env,venue,key:'example',secret:'test'},async(url,o)=>{
      const data=o.body?JSON.parse(o.body):Object.fromEntries(new URL(url).searchParams);
      calls.push({host:new URL(url).host,path:new URL(url).pathname,data,headers:o.headers});
      return {json:async()=>venue==='bybit'?{retCode:0,result:{orderId:'1',orderLinkId:'AD01'}}:
        url.includes('algoOrder')?{algoId:123,clientAlgoId:'SL01'}:{orderId:1,clientOrderId:'AD01',executedQty:'0.005'}};
    });
    const r=await api('trade/order',req);assert.equal(r[0].clOrdId,'AD01');
    await api('trade/order',{...req,side:'sell',reduceOnly:true,attachAlgoOrds:undefined});
    assert.equal(String(calls.at(-1).data.reduceOnly),'true');
    assert.ok(calls.every(x=>x.host.includes('demo')===(env==='demo')));
    if(venue==='binance'){
      assert.equal(calls.length,3);assert.equal(calls[1].path,'/fapi/v1/algoOrder');
      assert.equal(calls[1].data.triggerPrice,'1500');assert.equal(calls[1].data.reduceOnly,'true');assert.ok(calls[0].data.signature);
    }else{
      assert.equal(calls[0].data.stopLoss,'1500');assert.equal(calls[0].data.slTriggerBy,'MarkPrice');assert.ok(calls[0].headers['X-BAPI-SIGN']);
    }
  });
}
