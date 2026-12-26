import {existsSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {V2PaperEngine,OkxPublicClient,buildPnlCandles} from './v2-paper-engine.mjs';

const TF_MS={'1h':3600_000,'4h':14400_000,'1d':86400_000};

export function paperStateDir(dataDir){
  return join(dataDir,'v2-paper');
}

export function bBreakoutsFromHud(hud){
  const symbols=hud?.sleeves?.B?.symbols||{};
  return Object.entries(symbols)
    .filter(([,v])=>v?.breakout&&v.breakout!=='inside')
    .map(([symbol,v])=>({symbol,breakout:v.breakout,dir:v.dir||0,close:v.close??null}));
}

export function v2StatusFromHud(hud,{active=false,ready=false,lastError=null}={}){
  if(!hud){
    return {
      active,ready:false,lastError,
      equityHistory:[],pnlCandles:[],sleeves:null,pairs:{},bBreakouts:[],liveSpreadsBps:null,
      openPositions:[],blended:null,
    };
  }
  return {
    active,
    ready:true,
    lastError,
    mode:hud.mode,
    updatedUtc:hud.updatedUtc,
    updatedMs:hud.updatedMs,
    currentBars:hud.currentBars===true,
    capital:hud.capital,
    blended:hud.blended,
    equityHistory:hud.equityHistory||[],
    pnlCandles:hud.pnlCandles||[],
    sleeves:hud.sleeves||null,
    pairs:hud.sleeves?.C?.pairs||{},
    bBreakouts:bBreakoutsFromHud(hud),
    liveSpreadsBps:hud.liveSpreadsBps||null,
    openPositions:hud.openPositions||[],
  };
}

function resamplePnlCandles(equityHistory,tf){
  const key=String(tf||'1h').toLowerCase();
  if(key==='1h'||!equityHistory?.length)return buildPnlCandles(equityHistory||[]);
  if(key==='all'){
    const span=(equityHistory.at(-1).tsMs||0)-(equityHistory[0].tsMs||0);
    const bucket=span>30*86400_000?86400_000:span>3*86400_000?14400_000:3600_000;
    return buildPnlCandles(equityHistory,bucket);
  }
  return buildPnlCandles(equityHistory,TF_MS[key]||3600_000);
}

export function v2PnlPayload(status,tf='1h'){
  const history=status?.equityHistory||[];
  const series=history.map((pt)=>({
    time:pt.time,
    equity:pt.equity,
    net:pt.pnlUsd,
    realized:0,
    unrealized:pt.pnlUsd,
    funding:0,
    fees:0,
    drawdown:0,
  }));
  if(series.length===1){
    const only=series[0];
    series.unshift({...only,time:Math.max(1,only.time-1)});
  }
  let peak=-Infinity,maxDrawdown=0;
  for(const p of series){
    peak=Math.max(peak,p.net);
    p.drawdown=Math.max(0,peak-p.net);
    maxDrawdown=Math.max(maxDrawdown,p.drawdown);
  }
  const candles=resamplePnlCandles(history,tf).map((c)=>({
    time:c.time,open:c.open,high:c.high,low:c.low,close:c.close,
  }));
  const blended=status?.blended||{};
  const sleeveC=status?.sleeves?.C||{};
  const sleeveB=status?.sleeves?.B||{};
  const last=history.at(-1);
  return {
    tf:String(tf||'1h').toLowerCase(),
    series,
    candles,
    summary:{
      totalNet:blended.pnlUsd??last?.pnlUsd??0,
      realized:(sleeveC.realizedUsd||0)+(sleeveB.realizedUsd||0),
      unrealized:(sleeveC.unrealizedUsd||0)+(sleeveB.unrealizedUsd||0),
      funding:(sleeveC.fundingUsd||0)+(sleeveB.fundingUsd||0),
      fees:(sleeveC.feesUsd||0)+(sleeveB.feesUsd||0),
      maxDrawdown,
      winRate:0,
      trades:(sleeveC.nFills||0)+(sleeveB.nFills||0),
      equity:blended.equity??last?.equity??status?.capital??0,
    },
    from:series[0]?.time||null,
    to:series.at(-1)?.time||null,
    equityHistory:history,
    pnlCandles:status?.pnlCandles||candles,
    sleeves:status?.sleeves||null,
    pairs:status?.pairs||{},
    bBreakouts:status?.bBreakouts||[],
    liveSpreadsBps:status?.liveSpreadsBps||null,
    openPositions:status?.openPositions||[],
    blended:status?.blended||null,
    mode:status?.mode||null,
  };
}

export class V2PaperRuntime {
  constructor({dataDir,intervalMs=15000,client=null,engineFactory=null}={}){
    if(!dataDir)throw new Error('dataDir is required');
    this.dataDir=dataDir;
    this.stateDir=paperStateDir(dataDir);
    this.intervalMs=intervalMs;
    this.client=client||new OkxPublicClient();
    this.engineFactory=engineFactory||((opts)=>new V2PaperEngine(opts));
    this.engine=null;
    this.hud=null;
    this.lastError=null;
    this.active=false;
    this.looping=false;
    this.stopped=true;
    this.stepping=false;
  }

  loadPersistedStatus(){
    const path=join(this.stateDir,'paper-status.json');
    if(!existsSync(path))return null;
    try{return JSON.parse(readFileSync(path,'utf8'))}catch{return null}
  }

  status(){
    return v2StatusFromHud(this.hud,{active:this.active,ready:!!this.hud,lastError:this.lastError});
  }

  pnl(tf='1h'){
    return v2PnlPayload(this.status(),tf);
  }

  market(){
    return this.engine?.marketSnapshot?.()||{quotes:{},bars4h:{},bars1d:{},specs:{}};
  }

  applyCartridgeParams(params={}){
    this.engine?.applyStrategyParams?.(params);
  }

  async start(){
    if(!this.stopped&&this.looping){
      this.active=true;
      return;
    }
    this.stopped=false;
    this.active=true;
    // Never route a previous process's HUD into the execution loop.
    this.hud=null;
    this.engine=this.engineFactory({stateDir:this.stateDir,client:this.client});
    if(!this.looping)void this.loop();
  }

  setRunning(on){
    this.active=!!on;
  }

  async loop(){
    this.looping=true;
    while(!this.stopped){
      if(this.active&&!this.stepping){
        this.stepping=true;
        try{
          this.hud=await this.engine.step();
          this.lastError=null;
        }catch(e){
          this.lastError=e?.message||String(e);
        }finally{
          this.stepping=false;
        }
      }
      const until=Date.now()+this.intervalMs;
      while(!this.stopped&&Date.now()<until){
        await new Promise((r)=>setTimeout(r,200));
      }
    }
    this.looping=false;
  }

  async stop(){
    this.active=false;
    this.stopped=true;
    const until=Date.now()+5000;
    while((this.looping||this.stepping)&&Date.now()<until){
      await new Promise((r)=>setTimeout(r,50));
    }
    this.engine=null;
  }
}
