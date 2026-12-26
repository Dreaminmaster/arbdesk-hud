import {randomUUID} from 'node:crypto';
import {existsSync,readFileSync,writeFileSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {Extensions,customTargets,fingerprint,sandbox} from './extensions.mjs';
import {adapter as apiFor} from './venues.mjs';
import {marketFor} from './okx-trade.mjs';
import {fresh,validSize,intent,settle} from './verified-orders.mjs';
import {decide} from './trade-signal.mjs';

const symbols=['BTC-USDT-SWAP','ETH-USDT-SWAP'];
const check=(ok,msg)=>{if(!ok)throw Error(msg)};
const number=v=>v!==''&&v!=null&&Number.isFinite(+v);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const one=a=>{check(a?.length===1,'交易所 返回记录不完整');return a[0]};
const nowDay=()=>Math.floor(Date.now()/86400000);
export class Broker {
  constructor(dir,make=apiFor,market=marketFor,delay=sleep){
    this.library=new Extensions(dir);
    Object.assign(this,{dir,make,market,delay,armed:false,busy:false,msg:'未连接'});
  }
  save(){
    const tmp=this.file+'.tmp';
    writeFileSync(tmp,JSON.stringify(this.b),{mode:0o600,flush:true});
    renameSync(tmp,this.file);
  }
  pause(msg='已暂停自动委托，持仓和交易所止损保留'){
    this.armed=false;this.epoch=(this.epoch||0)+1;this.msg=msg;
  }
  status(){
    return {venue:this.venue,model:this.model?.id,stopPct:this.plugin?.stopLossPct,env:this.env,uid:this.uid,armed:this.armed,busy:this.busy,msg:this.msg,eq:this.eq,free:this.free,
      checked:this.checked,dayChange:this.b&&this.eq!=null?this.eq-this.b.start:null,plan:this.plan,limit:this.limit,
      details:this.details,positions:this.positions,orders:this.b?.fills.slice(-8).reverse(),pending:this.b?.pending?.body.clOrdId,signal:this.signal};
  }
  async run(action,d={}){
    if(action==='pause'){this.pause();return this.status()}
    if(action==='status'||this.busy)return this.status();
    this.busy=true;
    const epoch=this.epoch;
    try{
      if(action==='connect'){
        check(!this.uid,'请先断开原账户');
        check(!this.armed,'请先暂停');
        this.uid=this.api=this.b=this.checked=this.eq=this.free=this.positions=this.signal=null;
        const plugin=this.library.get('strategy',d.plan),venue=d.venue||'okx';
        const profile=this.library.get('venue',venue),model=this.library.get('model',d.model||plugin.model);
        const version=fingerprint(plugin,model,profile);
        check(!d.selection||fingerprint(...d.selection)===version,'模块已在其他窗口修改，请重新打开管理面板并核对');
        check(['demo','live'].includes(d.env)&&Number.isFinite(d.limit)&&d.limit>0&&d.limit<=plugin.allocationUsd,'预算超过磁带上限或环境无效');
        d={...d,venue,gateway:profile.port?profile:null};
        const api=this.make(d),cfg=one(await api('account/config'));
        check(/^\d{1,40}$/.test(cfg.uid)&&cfg.posMode==='net_mode','请使用交易所单向持仓模式');
        const perms=String(cfg.perm).split(',').map(x=>x.trim());
        check(perms.includes('trade')&&perms.every(p=>['read_only','trade'].includes(p)),'API 需要交易权限，禁止提现权限');
        const file=join(this.dir,'orders-'+(venue==='okx'?'':venue+'-')+d.env+'-'+cfg.uid+'.json');
        check(!this.claim||this.claim(file),'该交易所账户已由另一窗口连接');
        const b=existsSync(file)?JSON.parse(readFileSync(file,'utf8')):
          {positions:{},fills:[],realizedPnlUsd:0,stops:{},day:null};
        Object.assign(this,{api,file,b,plugin,model,venue,version,uid:cfg.uid,env:d.env,plan:d.plan,limit:d.limit,feed:this.market(api)});
      }
      check(this.api,'请先连接账户');
      if(action==='arm')check(this.checked&&d.confirm===(this.env==='live'?'确认实盘':'确认模拟')&&d.uid===this.uid,'请核对账户并输入确认词');
      const closing=action==='close';
      const previous=closing?this.positions?.[0]:null;
      if(closing)check(d.confirm==='确认平仓'&&d.uid===this.uid&&!this.armed,'须先暂停并确认平仓');
      await this.inspect(closing);
      if(action==='arm'){
        check(this.epoch===epoch,'已取消启动');
        check(!this.b.review,'上次委托异常，请核对后再确认');
        this.armed=true;
      }
      if(action==='ack'){
        check(!this.armed&&!this.positions.length&&!this.b.pending,'请先核对并清空持仓、挂单');
        delete this.b.review;this.save();
      }
      if(this.b.review&&!closing)throw Error(this.b.review);
      if(this.armed||closing){
        const s=this.positions[0]?.instId;
        check(!closing||(s&&s===previous?.instId&&this.positions[0].qty===previous.qty),'仓位发生变化，请重新核对');
        const row=closing?{symbol:s,targetContracts:0,reason:'手动平仓'}:this.targets.find(t=>t.targetContracts!==+(this.b.positions[t.symbol]?.qty||0));
        if(row&&this.epoch===epoch){
          await this.order(row,epoch,closing);
          await this.inspect();
          check(!this.b.review,this.b.review);
          check(closing||!row.targetContracts||this.b.positions[row.symbol],'未核实新仓，请核对交易所');
        }
      }
      if(this.epoch!==epoch)return {...this.status(),busy:false};
      this.msg=this.armed?'自动委托已开启，每 20 秒检查一次':closing?'请核对剩余仓位和止损单':'已连接，自动委托暂停';
    }catch(e){
      this.pause((this.b?.pending?'委托待核对，禁止重发。':'')+e.message);
    }finally{this.busy=false}
    return this.status();
  }
  async reconcile(){
    const p=this.b.pending;
    if(!p)return;
    for(let i=0;i<5;i++){
      if(i)await this.delay(700);
      const {instId,clOrdId}=p.body;
      const row=one(await this.api('trade/order',{instId,clOrdId}));
      settle(this.b,this.b.plan||this.plan,row);
      this.save();
      if(!this.b.pending)return;
    }
    throw Error('订单尚未完成，检查成交和止损');
  }
  async inspect(closing=false){
    this.checked=null;this.details=[];this.signal=null;
    await this.reconcile();
    const api=this.api,b=this.b;
    const [bal,all,orders,stops,lever]=await Promise.all([
      api('account/balance',{ccy:'USDT'}),api('account/positions',{instType:'SWAP'}),
      api('trade/orders-pending',{instType:'SWAP'}),api('trade/orders-algo-pending',{instType:'SWAP',ordType:'conditional'}),
      api('account/leverage-info',{instId:symbols.join(','),mgnMode:'isolated'})]);
    check(all.length<100&&stops.length<100&&!orders.length&&all.every(p=>number(p.pos)),'存在挂单或持仓快照不完整');
    const cash=one(one(bal).details.filter(x=>x.ccy==='USDT'));
    check(number(cash.eq)&&number(cash.availBal),'USDT 余额异常');
    this.eq=+cash.eq;this.free=+cash.availBal;
    const pos=all.filter(p=>+p.pos);
    this.positions=pos.map(p=>({instId:p.instId,qty:+p.pos,avg:p.avgPx,upl:p.upl,stop:null}));
    check(new Set(pos.map(p=>p.instId)).size===pos.length,'重复仓位');
    for(const p of pos){
      const local=b.positions[p.instId];
      check(symbols.includes(p.instId)&&local&&p.posSide==='net'&&p.mgnMode==='isolated'&&+p.lever===1&&
        Math.abs(local.qty-p.pos)<1e-9&&Math.abs(local.avg/p.avgPx-1)<.0001&&(!local.posId||local.posId===p.posId)&&p.posId,
        '有外部仓位或账本不符，请到交易所核对');
      local.posId=p.posId;
    }
    for(const s of Object.keys(b.positions))if(!pos.some(p=>p.instId===s)){
      b.fills.push({symbol:s,ts:Date.now(),qty:-b.positions[s].qty,reason:'价格止损',state:'交易所仓位消失，成交以交易所为准'});
      delete b.positions[s];delete b.stops[s];
      b.review='仓位已在交易所关闭，请在交易所核实后确认';
    }
    if(b.day!==nowDay()){b.day=nowDay();b.start=this.eq}
    this.save();
    const used=new Set();
    this.unprotected=[];
    for(const p of pos){
      const meta=b.stops[p.instId];
      const sl=stops.find(a=>meta&&a.instId===p.instId&&(a.algoClOrdId===meta.id||(this.venue==='bybit'&&a.positionStop===true))&&a.state==='live'&&
        a.side===(+p.pos>0?'sell':'buy')&&+a.sz===Math.abs(+p.pos)&&+a.slTriggerPx===meta.price&&
        a.slTriggerPxType==='mark'&&+a.slOrdPx===-1&&a.tdMode==='isolated'&&String(a.reduceOnly)==='true');
      if(!sl){this.unprotected.push(p.instId);continue}
      this.positions.find(x=>x.instId===p.instId).stop=meta.price;used.add(sl);
    }
    if(closing){
      await this.feed.step();
      return;
    }
    check(!this.unprotected.length,'未确认交易所止损，立即到交易所检查持仓及止损');
    check(used.size===stops.length,'请先核对交易所遗留或外部条件单');
    for(const s of symbols)check(lever.some(x=>x.instId===s&&x.mgnMode==='isolated'&&+x.lever===1),'请在交易所将 BTC 和 ETH 永续逐仓杠杆均设为 1 倍');
    check(!pos.length||b.plan===this.plan&&b.limit===this.limit&&(!b.version||b.version===this.version),'有仓位，请按原策略和预算连接 '+b.plan+' / '+b.limit+' / '+(b.model||'默认模型'));
    // Let the exchange publish its confirmed candle before computing a new daily signal.
    if(Date.now()%86400000<30000){
      this.targets=[];this.checked=Date.now();
      this.signal='等待 UTC 新日线确认，暂不发单';
      return;
    }
    await this.feed.step();
    const m=this.feed.marketSnapshot();
    const positions=Object.entries(b.positions).map(([symbol,p])=>({symbol,...p}));
    const plugin=this.plugin,stop=plugin.stopLossPct;
    const ctx={...m,symbols,report:(symbol,text)=>this.details.push(symbol.slice(0,3)+' · '+text),localRisk:m.risk,nowMs:Date.now(),
      equityUsd:Math.min(this.eq,this.limit),positions,costsIncluded:true,
      fills:b.fills.slice(-500).map(({symbol,ts,qty,px,reason,feeUsd})=>({symbol,ts,qty,px,reason,feeUsd})),
      cartridge:{kind:'custom',id:this.plan,mode:this.env,allocationUsd:this.limit,risk:{stopLossPct:stop},params:plugin.params}};
    const rows=plugin.script?await customTargets(plugin,ctx):decide(ctx,b.fills,this.model.id==='knn');
    const factor=this.model.script?await sandbox(this.model.script,ctx):1;
    check(Number.isFinite(factor)&&factor>=0&&factor<=1,'模型须返回 0 到 1 的新仓比例');
    for(const pos of positions){
      const q=m.quotes[pos.symbol],dir=Math.sign(pos.qty);
      if(dir*((dir>0?q.bid:q.ask)/pos.avg-1)<=-stop/100+1e-12){
        const item=rows.find(x=>x.symbol===pos.symbol);
        if(item)Object.assign(item,{targetContracts:0,reason:'价格止损'});
        else rows.push({symbol:pos.symbol,targetContracts:0,reason:'价格止损'});
      }
    }
    this.targets=rows.filter(t=>{
      if(!t.targetContracts)return !!b.positions[t.symbol];
      if(b.positions[t.symbol])return false;
      const spec=m.specs[t.symbol],q=m.quotes[t.symbol];
      const cut=plugin.script&&this.model.id==='knn'&&m.risk?.[t.symbol]?.show&&m.risk[t.symbol].knn>1.5*m.risk[t.symbol].base;
      const scale=cut ? .5 : factor;
      const rejected=why=>{this.details.push(t.symbol+' · '+why);return false};
      if(!scale)return rejected('本地模型暂停新仓');
      const raw=t.targetContracts;
      t.targetContracts=Math.sign(raw)*Number((Math.floor(Math.abs(raw)*scale/spec.lotSz+1e-9)*spec.lotSz).toFixed(10));
      if(!validSize(Math.abs(t.targetContracts),spec))return rejected('低于最小数量或步长无效');
      if(b.fills.some(f=>f.symbol===t.symbol&&Math.floor(f.ts/86400000)===nowDay()))return rejected('当日已有成交');
      if((q.ask-q.bid)/q.bid>.00051)return rejected('价差过大');
      const size=Math.abs(t.targetContracts)*q.ask*spec.ctMult*spec.ctVal;
      if(Math.abs(t.targetContracts)*q.bid*spec.ctMult*spec.ctVal<(spec.minCost||0))return rejected('最低名义金额 '+spec.minCost+' U');
      if(size>ctx.equityUsd*.35+1e-8)return rejected('超过单币 35% 上限');
      if(size>this.free*.9){this.details.push(t.symbol+' · 可用余额不足');return false}
      this.details.push(t.symbol+' · 估计名义金额 '+size.toFixed(2)+' U，按单边 8 基点估算往返成本 '+(size*.0016).toFixed(4)+' U，未含资金费');
      return true;
    });
    if(this.eq<=b.start-this.limit*.03){b.blocked=b.day;this.save()}
    this.targets.sort((a,b)=>Number(a.targetContracts!==0)-Number(b.targetContracts!==0));
    this.locked=b.blocked===b.day;
    this.signal=this.targets.map(t=>t.symbol+' '+t.reason+' '+t.targetContracts+' 张').join(' · ')||(plugin.script?'暂无可执行信号':'暂无可执行信号，UTC 00:00–01:00 检查开仓');
    if(this.locked){this.targets=this.targets.filter(t=>t.targetContracts===0);this.signal='当日账户权益降幅达到预算的 3%，仅允许退出'}
    this.checked=Date.now();
  }
  async order(row,epoch,closing){
    const b=this.b,s=row.symbol,old=b.positions[s],qty=row.targetContracts-(old?.qty||0);
    const m=this.feed.marketSnapshot(),spec=m.specs[s],q=m.quotes[s];
    check(symbols.includes(s)&&validSize(Math.abs(qty),spec)&&fresh(q)&&Date.now()-q.ts<12000,'盘口或数量无效');
    const body={instId:s,tdMode:'isolated',posSide:'net',side:qty>0?'buy':'sell',sz:String(Math.abs(qty)),ordType:'market'};
    if(old){
      check(row.targetContracts===0,'禁止加仓和反转');body.reduceOnly=true;
    }else{
      const cost=Math.abs(qty)*q.ask*spec.ctMult*spec.ctVal;
      check(!closing&&!this.locked&&cost<=Math.min(this.limit*.35,this.free*.9)&&(this.plugin.script||Date.now()%86400000<3600000),'余额、交易时段或风险预算不满足');
      const tick=spec.tickSz;
      const rate=this.plugin.stopLossPct/100;
      const price=+((qty>0?Math.ceil(q.ask*(1-rate)/tick):Math.floor(q.bid*(1+rate)/tick))*tick).toFixed(10);
      check(price>0&&(qty>0?price<q.bid:price>q.ask),'止损价格异常');
      const id='SL'+randomUUID().replaceAll('-','').slice(0,28);
      body.attachAlgoOrds=[{attachAlgoClOrdId:id,slTriggerPx:String(price),slOrdPx:'-1',slTriggerPxType:'mark'}];
      b.stops[s]={id,price};b.plan=this.plan;b.limit=this.limit;b.model=this.model.id;b.version=this.version;b.venue=this.venue;
    }
    check(this.epoch===epoch&&(this.armed||closing)&&!b.pending,'已暂停或已有待核订单');
    b.pending=intent(body,old,spec,row.reason);this.save();
    let ack;
    try{ack=one(await this.api('trade/order',b.pending.body))}
    catch(e){
      if(e.rejected){delete b.pending;b.review=e.message;this.save()}
      throw e;
    }
    check(ack.sCode==='0'&&ack.ordId&&ack.clOrdId===b.pending.body.clOrdId,'委托回执不符');
    b.pending.ordId=ack.ordId;this.save();
    await this.delay(900);
    await this.reconcile();
    await this.delay(1200);
  }
}
