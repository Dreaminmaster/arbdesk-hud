const INTERVAL_MS=60_000;
const MAX_AGE_MS=90_000;

export function buildTelemetrySnapshot(desk){
  const snap=desk.engine?.snapshot();
  if(!snap)return null;
  return {
    at:new Date().toISOString(),
    mode:snap.mode,
    running:snap.running,
    ready:snap.ready,
    locked:!!desk.engine?.exec?.locked?.(),
    routeCount:snap.routeCount,
    positionsCount:snap.positions?.length||0,
    jobsCount:snap.jobs?.length||0,
    risk:snap.risk,
    venues:snap.nodes,
    topRoutes:(snap.rows||[]).slice(0,5).map(r=>({
      type:r.type,route:r.route,bps:+Number(r.bps||0).toFixed(2),
      net:+Number(r.net||0).toFixed(4),
      worstNet:r.worstNet!=null?+Number(r.worstNet).toFixed(4):null,
      blocked:r.blocked||null,
    })),
    recentJobs:(snap.jobs||[]).slice(0,8).map(j=>({
      id:j.id,state:j.state,type:j.type,route:j.route,net:j.net,note:j.note,
      action:j.action,created:j.created,ended:j.ended,qty:j.qty,quote:j.quote,
    })),
    positions:snap.positions||[],
  };
}

export function createTelemetryPusher({getDesk,getConfig,log=()=>{}}){
  const state={enabled:false,lastAt:null,lastOk:null,lastError:null,lastStatus:null,timer:null};

  async function push(){
    const cfg=getConfig();
    state.enabled=!!cfg.telemetryEnabled;
    if(!cfg.telemetryEnabled||!cfg.telemetryUrl||!cfg.telemetryToken)return;
    const desk=getDesk();
    const snap=buildTelemetrySnapshot(desk);
    if(!snap)return;
    const at=Date.parse(snap.at);
    const age=Number.isFinite(at)?Date.now()-at:Infinity;
    if(age>MAX_AGE_MS){
      state.lastError='snapshot stale';
      return;
    }
    try{
      const res=await fetch(cfg.telemetryUrl,{
        method:'POST',
        headers:{'Content-Type':'application/json',Authorization:`Bearer ${cfg.telemetryToken}`},
        body:JSON.stringify(snap),
        signal:AbortSignal.timeout(20_000),
      });
      state.lastAt=new Date().toISOString();
      state.lastStatus=res.status;
      state.lastOk=res.ok;
      if(!res.ok){
        let info='';
        try{const j=await res.json();info=j?.error||''}catch{}
        state.lastError=info||`HTTP ${res.status}`;
        log('warn',`telemetry ${res.status} ${state.lastError}`);
      }else{
        state.lastError=null;
      }
    }catch(e){
      state.lastAt=new Date().toISOString();
      state.lastOk=false;
      state.lastError=e.name||e.message||String(e);
      log('warn','telemetry '+state.lastError);
    }
  }

  function start(){
    if(state.timer)return;
    void push();
    state.timer=setInterval(()=>void push(),INTERVAL_MS);
    if(state.timer.unref)state.timer.unref();
  }

  function stop(){
    if(state.timer)clearInterval(state.timer);
    state.timer=null;
  }

  return {state,push,start,stop};
}
