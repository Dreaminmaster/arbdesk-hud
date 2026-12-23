const TF_SEC={ '1h':3600, '4h':14400, '1d':86400 };
const LOOKBACK={ '1h':72*3600, '4h':14*86400, '1d':90*86400, all:null };
const CLOSED=new Set(['done','closed','trimmed']);

const n=v=>Number.isFinite(+v)?+v:0;
const sec=ms=>Math.floor(n(ms)/1000);

function quoteEquity(snap,quote){
  let free=0;
  for(const w of snap?.wallets||[])free+=n(w.free?.[quote]);
  return free+n(snap?.risk?.totalExposureUsd);
}

function liveUnrealized(snap){
  let u=0;
  for(const p of snap?.positions||[])u+=n(p.signal?.mtm);
  return u;
}

function liveFunding(positions){
  let f=0;
  for(const p of positions||[])f+=n(p.paperFunding)+n(p.fundingActual);
  return f;
}

function jobStamp(j){
  return n(j.ended)||n(j.updated)||n(j.created)||0;
}

function bucketOf(ts,step){
  return Math.floor(ts/step)*step;
}

function mergePoint(map,time,patch){
  const prev=map.get(time)||{time,equity:0,realized:0,unrealized:0,funding:0,fees:0,net:0,drawdown:0};
  map.set(time,{...prev,...patch,time});
}

export function buildPnlHistory({jobs=[],positions=[],snap=null,tf='1h',started=Date.now(),quote='USDT'}={}){
  const key=String(tf||'1h').toLowerCase();
  const step=TF_SEC[key]|| (key==='all'?null:3600);
  const now=Date.now();
  const nowSec=sec(now);
  const closedJobs=jobs.filter(j=>CLOSED.has(j.state)&&Number.isFinite(+j.net));
  const events=[];
  for(const j of jobs){
    const t=jobStamp(j);
    if(!t)continue;
    const realized=CLOSED.has(j.state)?n(j.net):0;
    const funding=n(j.fundingActual)||n(j.paperFunding);
    const fees=n(j.feesEstimated);
    if(!realized&&!funding&&!fees&&!CLOSED.has(j.state)&&j.state!=='opened')continue;
    events.push({t,realized,funding,fees,volume:Math.abs(realized)||Math.abs(n(j.qty)*n(j.entryBuy||j.expected))||1});
  }
  events.sort((a,b)=>a.t-b.t);

  let startMs=started||now;
  for(const e of events)startMs=Math.min(startMs,e.t);
  for(const p of positions)if(p.opened)startMs=Math.min(startMs,n(p.opened));
  if(!Number.isFinite(startMs)||startMs<=0)startMs=now;

  const lookback=Object.hasOwn(LOOKBACK,key)?LOOKBACK[key]:LOOKBACK['1h'];
  const windowStart=lookback?Math.max(startMs,now-lookback*1000):startMs;
  const startSec=sec(windowStart);

  let realized=0,funding=0,fees=0;
  const realizedAt=[];
  for(const e of events){
    if(e.t<windowStart){
      realized+=e.realized;funding+=e.funding;fees+=e.fees;
    }
  }
  const openPos=positions.filter(p=>p.state==='open');
  const unrealized=liveUnrealized(snap);
  const openFunding=liveFunding(openPos);
  const liveFundingTotal=funding+openFunding;
  const liveNet=realized+unrealized+liveFundingTotal;
  const equityNow=quoteEquity(snap,quote);
  const points=new Map();
  mergePoint(points,startSec,{realized,unrealized:0,funding,fees,net:realized+funding,equity:equityNow-(liveNet-(realized+funding)),drawdown:0});

  for(const e of events){
    if(e.t<windowStart)continue;
    realized+=e.realized;funding+=e.funding;fees+=e.fees;
    const t=Math.max(startSec,sec(e.t));
    const net=realized+funding;
    mergePoint(points,t,{realized,unrealized:0,funding,fees,net,equity:equityNow-(liveNet-net)});
    realizedAt.push({t,net,volume:e.volume,funding:e.funding,fees:e.fees,realized:e.realized});
  }

  const liveTime=Math.max(nowSec, ...points.keys());
  mergePoint(points,liveTime,{
    realized,unrealized,funding:liveFundingTotal,fees,net:liveNet,
    equity:equityNow||liveNet,
  });

  let series=[...points.values()].sort((a,b)=>a.time-b.time);
  if(series.length===1){
    const only=series[0];
    series=[{...only,time:Math.max(1,only.time-1)},only];
  }

  let peak=-Infinity,maxDrawdown=0;
  for(const p of series){
    peak=Math.max(peak,p.net);
    p.drawdown=Math.max(0,peak-p.net);
    maxDrawdown=Math.max(maxDrawdown,p.drawdown);
  }

  const bucketStep=step|| (nowSec-startSec>30*86400?86400:nowSec-startSec>3*86400?14400:3600);
  const candles=[];
  if(series.length){
    let cursor=bucketOf(series[0].time,bucketStep);
    const last=bucketOf(series.at(-1).time,bucketStep);
    let idx=0,prevClose=series[0].net;
    while(cursor<=last){
      const end=cursor+bucketStep;
      const open=prevClose;
      let high=open,low=open,close=open,volume=0;
      while(idx<series.length&&series[idx].time<end){
        const v=series[idx].net;
        high=Math.max(high,v);low=Math.min(low,v);close=v;
        idx++;
      }
      for(const e of realizedAt)if(e.t>=cursor&&e.t<end)volume+=e.volume;
      candles.push({time:cursor,open,high,low,close,volume});
      prevClose=close;
      cursor=end;
    }
  }

  const wins=closedJobs.filter(j=>+j.net>0).length;
  const summary={
    totalNet:liveNet,
    realized,
    unrealized,
    funding:liveFundingTotal,
    fees,
    maxDrawdown,
    winRate:closedJobs.length?wins/closedJobs.length:0,
    trades:closedJobs.length,
    equity:equityNow||liveNet,
  };
  return {tf:key==='all'?'all':(TF_SEC[key]?key:'1h'),series,candles,summary,from:startSec,to:liveTime};
}
