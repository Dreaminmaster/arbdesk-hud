// Usage: node scripts/replay-preview.mjs /path/to/ArbStudy
// Reuses the shipped cartridges, runtime allocation, price stop and fill accounting.
// Inputs: [openTime,open,high,low,close,optionalFundingRate,optionalFundingMark].
import {decide} from '../engine/lib/trade-signal.mjs';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import {initPreview} from '../engine/lib/preview.mjs';
import {CartridgeManager} from '../engine/lib/cartridges.mjs';
import {CartridgeRuntime} from '../engine/lib/cartridge-runtime.mjs';
import {resample1d} from '../engine/lib/v2-strategies.mjs';
import {localRisk} from '../engine/lib/local-risk.mjs';
const base=process.argv[2],D=86400000,H=D/6,S=['BTC-USDT-SWAP','ETH-USDT-SWAP'];
const map=fn=>Object.fromEntries(S.map(s=>[s,fn(s)]));
const specs=map(s=>({ctVal:s===S[0]?.01:.1,ctMult:1,lotSz:.01,minSz:.01,state:'live',ctValCcy:s.slice(0,3)}));
const budget=Number(process.env.REPLAY_USDT||54);
assert.ok(budget>0&&budget<=54);
const original=Date.now;
for(const src of ['data','okx']){
  const b=map(s=>JSON.parse(readFileSync(join(base,src,s.slice(0,3)+'.json'))));
  const daily=map(s=>resample1d(b[s])),N=b[S[0]].length;
  const from=src==='data'?Date.UTC(2024,0,1):Date.UTC(2026,9,7);
  const start=b[S[0]][0][0],cache=new Map();
  for(const s of S)assert.ok(b[s].length===N&&b[s].every((r,i)=>r[0]===start+i*H));
  for(const id of ['v4-trend','v5-adaptive'])for(const bp of [8,16]){
    const dir=mkdtempSync(join(tmpdir(),'v4-replay-'));
    try{
      initPreview(dir);
      const manager=new CartridgeManager({dataDir:dir});
      for(const c of manager.list())manager.update(c.id,{enabled:c.id===id});
      manager.update(id,{allocationUsd:budget});
      const cart=manager.get(id);
      manager.list=()=>[cart];
      if(process.argv.includes('--trade'))manager.loadEvaluate=async()=>ctx=>decide({...ctx,symbols:S},ctx.fills,id==='v5-adaptive');
      const rt=new CartridgeRuntime({dataDir:dir,preview:true,manager,
        getAccountEquity:()=>Math.max(0,Math.min(budget,budget+(book.netPnlUsd||0)))});
      const book=rt.books.get(id);
      rt.persistBook=()=>{};
      let now=from,dd=0,quotes={},bars1d={},risk={},cutDays=0,fees=0;
      Date.now=()=>now;
      const closed=[],open={},byYear={};
      const fill=rt.paperFill.bind(rt);
      rt.paperFill=(c,t,q,sp)=>{
        const f=fill(c,t,q,sp);
        if(!f)return f;
        const cost=(bp-8)*f.notional/1e4;
        book.realizedPnlUsd-=cost;book.feesUsd+=cost;
        fees+=cost+f.feeUsd;
        const s=t.symbol;
        if(!open[s])open[s]={qty:f.qty,px:f.px,net:-f.feeUsd-cost};
        else{
          const pos=open[s];
          assert.equal(t.targetContracts,0,'Unsupported scale-in');
          closed.push(pos.net+(f.px-pos.px)*pos.qty*sp[s].ctVal-f.feeUsd-cost);
          delete open[s];
        }
        return f;
      };
      const quote=px=>({ts:now,bid:px*.9999,ask:px*1.0001});
      const mark=()=>{rt.markBook(cart,quotes,specs);dd=Math.max(dd,book.drawdownPct)};
      for(let i=(from-start)/H;i<N;i++){
        const t=b[S[0]][i][0];now=t+1000;
        if(t%D===0){
          bars1d=map(s=>daily[s].slice(Math.max(0,i/6-99),i/6));
          if(!cache.has(t))cache.set(t,map(s=>localRisk(bars1d[s])));
          risk=cache.get(t);
          if(Object.values(risk).some(r=>r?.show&&r.knn>1.5*r.base))cutDays++;
        }
        quotes=map(s=>quote(b[s][i][1]));
        for(const [s,p] of Object.entries(open)){
          const [,,,,,rate,px]=b[s][i];
          if(rate!=null){
            const cash=-p.qty*specs[s].ctVal*px*rate;
            p.net+=cash;book.realizedPnlUsd+=cash;book.fundingUsd=(book.fundingUsd||0)+cash;
          }
        }
        mark();
        const year=new Date(t).getUTCFullYear();
        byYear[year]=book.netPnlUsd;
        const tick=async()=>{
          const v=await rt.evaluateCartridge(cart,{nowMs:now,quotes,bars1d,specs,localRisk:risk});
          assert.ok(!v.lastError,v.lastError);mark();
        };
        await tick();
        const stops={};
        for(const [s,p] of Object.entries(open)){
          const [,o,h,l]=b[s][i],stop=p.px*(p.qty>0?.95:1.05);
          if(p.qty>0?l<=stop:h>=stop)stops[s]=p.qty>0?Math.min(o,stop):Math.max(o,stop);
        }
        if(Object.keys(stops).length){
          now=t+H-1;
          quotes=map(s=>quote(stops[s]??b[s][i][1]));
          await tick();
        }
      }
      now=start+N*H;
      quotes=map(s=>quote(b[s].at(-1)[4]));
      for(const s of Object.keys(open))rt.paperFill(cart,{symbol:s,targetContracts:0,reason:'period end'},quotes,specs);
      mark();
      byYear[new Date(now-1).getUTCFullYear()]=book.netPnlUsd;
      let prev=0;
      for(const year of Object.keys(byYear)){const net=byYear[year];byYear[year]=+(net-prev).toFixed(3);prev=net}
      closed.sort((a,b)=>b-a);
      const sum=xs=>xs.reduce((x,y)=>x+y,0);
      assert.ok(Math.abs(sum(closed)-book.netPnlUsd)<1e-7);
      console.log(JSON.stringify({src,id,bp,budget,byYear,n:closed.length,net:book.netPnlUsd,dd,withoutTop3:sum(closed.slice(3)),fees,funding:book.fundingUsd,cutDays,cuts:book.fills.filter(f=>f.reason.includes('减半')).length}));
    }finally{Date.now=original;rmSync(dir,{recursive:true,force:true})}
  }
}
