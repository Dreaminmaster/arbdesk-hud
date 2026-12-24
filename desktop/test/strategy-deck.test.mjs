import {readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {basename} from 'node:path';
import vm from 'node:vm';

const __dirname=dirname(fileURLToPath(import.meta.url));
const desktop=join(__dirname,'..');

function assert(cond,message){
  if(!cond)throw new Error(message);
}

function read(rel){
  return readFileSync(join(desktop,rel),'utf8');
}

function loadSanitize(){
  const src=read('electron/main.mjs');
  const match=src.match(/function sanitizeSuggestedName\([\s\S]*?\n\}/);
  assert(match,'sanitizeSuggestedName missing from main.mjs');
  const sandbox={basename,module:{exports:{}}};
  vm.runInNewContext(`${match[0]}; module.exports = sanitizeSuggestedName;`,sandbox);
  return sandbox.module.exports;
}

function testIpcContract(){
  const main=read('electron/main.mjs');
  const preload=read('electron/preload.cjs');
  assert(main.includes("titleBarStyle:process.platform==='darwin'?'hiddenInset':'default'"),'mac titleBarStyle contract missing');
  assert(main.includes('trafficLightPosition:{x:14,y:16}'),'trafficLightPosition contract missing');
  assert(preload.includes("platform:process.platform"),'platform exposure missing');
  assert(preload.includes("isMac:process.platform==='darwin'"),'isMac exposure missing');
  assert(preload.includes("exposeInMainWorld('arbdesk'"),'window.arbdesk missing');
  assert(preload.includes('openStrategiesDir:'),'openStrategiesDir missing');
  assert(preload.includes('pickStrategyFile:'),'pickStrategyFile missing');
  assert(preload.includes('exportStrategyFile:'),'exportStrategyFile missing');
  assert(!/exposeInMainWorld\('arbdesk'[\s\S]*\bfs\b/.test(preload),'raw fs must not be exposed');
  assert(!preload.includes('require(\'fs\')')&&!preload.includes('require("fs")'),'preload must not require fs');
  assert(main.includes("ipcMain.handle('arbdesk:open-strategies-dir'"),'open strategies handler missing');
  assert(main.includes("ipcMain.handle('arbdesk:pick-strategy-file'"),'pick strategy handler missing');
  assert(main.includes("ipcMain.handle('arbdesk:export-strategy-file'"),'export strategy handler missing');
  assert(main.includes("path.join(dataDir(), 'strategies')")||main.includes("join(dataDir(),'strategies')"),'strategies dir helper missing');
  assert(main.includes("filters:[{name:'Strategy Cartridge',extensions:['json','mjs']}]"),'open dialog filters missing');
  assert(main.includes("filters:[{name:'Strategy Cartridge JSON',extensions:['json']}]"),'save dialog filters missing');
  assert(main.includes('STRATEGY_FILE_MAX_BYTES=2*1024*1024')||main.includes('2 * 1024 * 1024'),'2MB limit missing');
  assert(main.includes(".tmp"),'atomic tmp write missing');
  assert(main.includes('renameSync'),'atomic rename missing');
}

function testSanitize(){
  const sanitize=loadSanitize();
  assert(sanitize('sleeve.json')==='sleeve.json','plain name should pass');
  assert(sanitize('../../etc/passwd')==='passwd','path traversal should collapse to basename');
  assert(sanitize('foo/bar\\baz.json')==='baz.json','windows separators should strip');
  assert(sanitize('')==='strategy-cartridge.json','empty name fallback');
  assert(sanitize('..')==='strategy-cartridge.json','dotdot fallback');
  assert(sanitize(null)==='strategy-cartridge.json','null fallback');
}

function testUiContract(){
  const html=read('ui/index.html');
  const app=read('ui/app.js');
  const css=read('ui/styles.css');
  assert(html.includes('策略磁带'),'strategy deck tab missing');
  assert(html.includes('账户总净值')&&html.includes('安全缓冲')&&html.includes('可分配资金'),'allocator strip missing');
  assert(html.includes('闲置资金自动调度')&&html.includes('回撤自动降仓'),'allocator toggles missing');
  assert(html.includes('活跃磁带与实时信号'),'workbench cartridge panel title missing');
  assert(html.includes('导入磁带')&&html.includes('打开本地目录'),'deck action buttons missing');
  assert(html.includes('保存并热生效'),'hot save button missing');
  assert(html.includes('id="strategy-file-input"'),'browser file fallback missing');
  assert(app.includes('/api/strategies'),'UI must call /api/strategies');
  assert(app.includes('/api/strategies/update'),'UI must call update');
  assert(app.includes('/api/strategies/import'),'UI must call import');
  assert(app.includes('/api/strategies/export'),'UI must call export');
  assert(app.includes('/api/strategies/allocator'),'UI must call allocator settings');
  assert(app.includes('effectiveAllocationUsd'),'UI must show effective allocation');
  assert(app.includes('按净值 %')&&app.includes('固定 $'),'allocation mode switch missing');
  assert(!app.includes('src-badge ${cart.builtin ? "builtin" : "custom"}">${cart.builtin ? "出厂" : "自定义"}'),'duplicate 自定义 badge must be removed');
  assert(app.includes('window.arbdesk')||app.includes('cartridgeBridge'),'UI must use window.arbdesk bridge');
  assert(app.includes('pickStrategyFile'),'UI import must use pickStrategyFile');
  assert(app.includes('openStrategiesDir'),'UI must open strategies dir');
  assert(app.includes('exportStrategyFile'),'UI export must use exportStrategyFile');
  assert(app.includes('synthesizeFallbackDeck'),'404 fallback missing');
  assert(app.includes('nextCloneId'),'clone must send a unique newId');
  assert(app.includes('entry: `./${scriptFilename}`')||app.includes("./${scriptFilename}"),'mjs import must use ./entry');
  assert(app.includes('minAprPct')&&app.includes('breakoutDays'),'fallback cartridges must match factory params');
  assert(app.includes('paramFieldsFor'),'data-driven params missing');
  assert(app.includes('long_breakout')||app.includes('breakoutTone'),'trend breakout coloring missing');
  assert(css.includes('#0ecb81')||css.includes('#0ECB81'),'green token missing');
  assert(css.includes('#f6465d')||css.includes('#F6465D'),'red token missing');
  assert(css.includes('html.is-mac .topbar { padding-left: 84px; }'),'mac 84px padding missing');
  assert(css.includes('.bo-chip.up { color: #0ECB81'),'long_breakout green chip missing');
  assert(css.includes('.bo-chip.down { color: #F6465D'),'short_breakout red chip missing');
  assert(!app.includes('style="width:'),'z-gauge must not use inline styles under CSP');
  assert(css.includes('.z-fill-25')&&css.includes('.bar-w-50'),'CSP-safe width classes missing');
  assert(html.includes('desk-metrics.js'),'live desk metrics helper missing');
  assert(css.includes('#btn-csv')&&css.includes('white-space: nowrap'),'CSV button must stay on one line');
}

function inferParamField(key,value){
  if(typeof value==='boolean')return {key,label:key,type:'boolean'};
  if(typeof value==='number')return {key,label:key,type:'number',step:Number.isInteger(value)?1:0.1};
  return {key,label:key,type:'string'};
}

function paramFieldsFor(cartridge){
  const schema=Array.isArray(cartridge?.paramSchema)?cartridge.paramSchema.filter((row)=>row?.key):[];
  const seen=new Set(schema.map((row)=>row.key));
  const extras=Object.keys(cartridge?.params||{}).filter((key)=>!seen.has(key)).map((key)=>inferParamField(key,cartridge.params[key]));
  return [...schema,...extras];
}

function breakoutTone(breakout){
  const text=String(breakout||'').toLowerCase();
  if(text==='long_breakout'||text.includes('long_breakout'))return 'up';
  if(text==='short_breakout'||text.includes('short_breakout'))return 'down';
  return '';
}

function testCartridgeHelpers(){
  const fields=paramFieldsFor({
    paramSchema:[{key:'zEntry',label:'入场 Z 阈值',type:'number',min:1,max:4,step:0.1}],
    params:{zEntry:2,customFlag:true,note:'alpha',lookback:12},
  });
  assert(fields.length===4,'schema + inferred params expected');
  assert(fields[0].label==='入场 Z 阈值','schema label must win');
  assert(fields.find((f)=>f.key==='customFlag')?.type==='boolean','boolean inference missing');
  assert(fields.find((f)=>f.key==='lookback')?.type==='number','number inference missing');
  assert(fields.find((f)=>f.key==='note')?.type==='string','string inference missing');
  assert(breakoutTone('long_breakout')==='up','long_breakout must be green/up');
  assert(breakoutTone('short_breakout')==='down','short_breakout must be red/down');
  assert(breakoutTone('inside')==='','inside must stay neutral');
}

testIpcContract();
testSanitize();
testUiContract();
testCartridgeHelpers();
console.log('strategy deck tests ok');
