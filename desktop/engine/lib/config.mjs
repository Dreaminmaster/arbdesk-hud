import { catalog, problem } from './exchange.mjs';
import { finite } from './numbers.mjs';

export const strategies={
  spot:'跨所现货',cycle:'三角 / 四边',basket:'跨所三角',basis:'现货买入 · 合约卖出',reverse:'库存卖出 · 合约买入',
  funding:'资金费率',spread:'双永续价差',calendar:'交割 / 跨期'
};
export const defaults={
  mode:'paper',venues:['okx'],symbols:['BTC/USDT','ETH/USDT','SOL/USDT','VVV/USDT','HYPE/USDT','TAO/USDT','UNI/USDT','LTC/USDT','ETH/BTC'],
  quote:'USDT',strategies:['basis','funding','cycle','reverse','calendar'],size:100,minBps:5,slipBps:1,exitBps:2,rebalanceBps:10,carryBps:0,
  hours:24,maxAge:5000,maxSkew:2000,cooldown:15,transport:'auto',refresh:3500,fees:{},trim:true,
  autoFees:true,autoSize:true,discover:0,sweep:0,confirmed:[],
  maxTotalExposureUsd:1000,maxVenueExposureUsd:500,maxDailyLossUsd:50,maxTradeLossUsd:10,
  minDepthMultiple:2,hedgeRetries:2,hedgeSlipBps:25,hedgeMultiLeg:true,
  maxOrderLatencyMs:3000,allowAutoResume:true,realisticPaper:true
};
export const derivatives=c=>c.strategies.some(k=>!['cycle','spot','basket'].includes(k));
const strlist=x=>Array.isArray(x)?[...new Set(x.map(v=>String(v).trim()).filter(Boolean))]:[];
function value(x,l,h,label) {
  if(!finite(x)||+x<l||+x>h)throw problem(label+'需在 '+l+' 到 '+h+' 之间');
  return +x;
}
export function config(input={}) {
  const x={...defaults,...input},out={};
  if(!['demo','paper','live'].includes(x.mode))throw problem('请选择运行模式');
  out.mode=x.mode;
  if(!['auto','rest','ws'].includes(x.transport))throw problem('行情源无效');
  out.transport=x.transport;
  out.strategies=strlist(x.strategies);
  if(!out.strategies.length||out.strategies.some(k=>!Object.hasOwn(strategies,k)))throw problem('至少选择一个有效策略');
  out.venues=strlist(x.venues);
  const ids=new Set(catalog().filter(d=>x.mode!=='live'||d.trade.length).map(d=>d.id));
  if(!out.venues.length||out.venues.some(v=>!ids.has(v)))throw problem('请检查平台选择，实盘需要有下单适配的平台');
  out.symbols=strlist(x.symbols).map(v=>v.toUpperCase());
  if(!out.symbols.length||out.symbols.some(v=>!(/^[A-Z0-9._-]{1,32}\/[A-Z0-9._-]{1,32}$/.test(v))||v.split('/')[0]===v.split('/')[1]))throw problem('请输入 BTC/USDT 这样的现货格式，合约会自动匹配');
  out.quote=String(x.quote).trim().toUpperCase();
  out.confirmed=strlist(x.confirmed).map(x=>x.toUpperCase());
  if(out.confirmed.some(v=>!/^[A-Z0-9_.-]{1,32}$/.test(v)))throw problem('请填写有效币种代码');
  if(!out.symbols.some(s=>s.endsWith('/'+out.quote)))throw problem('币对需包含所选计价币');
  for (const [key,min,max,label] of [
    ['size',1e-12,1e15,'单笔名义金额'],['minBps',out.mode==='live'?0:-10000,1e7,'入场阈值'],['exitBps',-10000,1e7,'平仓价差'],
    ['slipBps',0,9999,'每腿滑点'],['rebalanceBps',0,1e6,'调仓费用'],['carryBps',0,1e7,'年化持仓成本'],
    ['hours',0.001,87600,'持仓小时数'],['maxAge',1,86400000,'行情有效期'],['maxSkew',0,86400000,'盘口时间差'],
    ['cooldown',0,86400,'同路径间隔'],['refresh',250,3600000,'轮询间隔'],
    ['maxTotalExposureUsd',1e-12,1e15,'总敞口上限'],['maxVenueExposureUsd',1e-12,1e15,'单平台敞口上限'],
    ['maxDailyLossUsd',0,1e15,'每日最大亏损'],['maxTradeLossUsd',0,1e15,'单笔最大亏损'],
    ['minDepthMultiple',1,1000,'最小深度倍数'],['hedgeSlipBps',0,500,'纠偏最大滑点'],
    ['maxOrderLatencyMs',100,60000,'委托延迟上限']
  ])out[key]=value(x[key],min,max,label);
  out.fees={};out.trim=!!x.trim;out.autoFees=!!x.autoFees;out.autoSize=!!x.autoSize;
  out.hedgeMultiLeg=!!x.hedgeMultiLeg;out.allowAutoResume=!!x.allowAutoResume;out.realisticPaper=!!x.realisticPaper;
  out.discover=Math.floor(value(x.discover,0,10000,'扩展现货数量'));
  out.sweep=Math.floor(value(x.sweep,0,10000,'循环复核币对数'));
  out.hedgeRetries=Math.floor(value(x.hedgeRetries,0,5,'单腿纠偏重试次数'));
  for(const v of out.venues) {
    for(const kind of ['spot','contract']){
      const q=x.fees?.[v]?.[kind]; if(q==null||q==='')continue;
      (out.fees[v]??={})[kind]=value(q,0,9999,'费率');
    }
  }
  return out;
}
export function credentials(cfg,raw) {
  if(cfg.mode!=='live')return {};
  const result={};
  for(const id of cfg.venues) {
    const p=catalog().find(x=>x.id===id), entry=raw?.[id]||{};
    const row={};
    for(const k of ['apiKey','secret',...(p.password?['password']:[])]) {
      if(typeof entry[k]!=='string'||entry[k].trim()===''||entry[k].length>8192)throw problem(id+' 的 API 信息不完整');
      row[k]=entry[k].trim();
    }
    result[id]=row;
  }
  return result;
}
