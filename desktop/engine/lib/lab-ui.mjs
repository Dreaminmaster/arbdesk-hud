// Apply only to the in-memory HTTP response. The original UI on disk is untouched.
export function labUi(rel,source){
  if(rel==='index.html')return source.replace('<title>ArbDesk</title>','<title>ArbDesk V3.1 · 独立模拟</title>')
    .replace('可用余额','模拟权益').replace('净盈亏','累计净盈亏').replace('class="brand-name">ArbDesk','class="brand-name">V3.1 模拟');
  if(rel!=='app.js')return source;
  return source.replace('p.sleeve === "C" ? "Sleeve C 统计套利" : "Sleeve B 趋势"',
      'p.sleeve === "V3" ? "V3 独立模拟" : (p.sleeve === "C" ? "Sleeve C 统计套利" : "Sleeve B 趋势")')
    .replace('Math.abs(+p.qty || 0) * (+p.avgPx || 0)','Math.abs(+p.qty || 0) * (+p.avgPx || 0) * (p.contractValue ?? 1)')
    .replace('<div class="desk-signal-block">','<div class="desk-signal-block"><b>本地风险观察 · 不参与下单</b>${(state.snap?.labNotes || []).map(line=>\x27<span>\x27+esc(line)+\x27</span>\x27).join("")}');
}
