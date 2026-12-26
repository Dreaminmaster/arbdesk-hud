/**
 * Strategy Cartridge manager.
 *
 * Persists plugin cartridges under <dataDir>/strategies/ as <id>.json
 * (plus optional relative ./entry.mjs scripts). Factory files are seeded
 * only when missing so user edits survive restarts.
 */

import {
  existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, openSync, fsyncSync, closeSync,
} from 'node:fs';
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {problem} from './exchange.mjs';
import {ensureStrategiesDir, strategiesDir} from './paths.mjs';
import {
  ALLOCATION_MODES,
  DEFAULT_ALLOCATOR_SETTINGS,
  mergeAllocatorSettings,
  validateAllocatorSettings,
} from './allocator.mjs';

export const CARTRIDGE_SCHEMA_VERSION = 1;
export const CARTRIDGE_KINDS = Object.freeze(['funding-arb', 'stat-arb', 'trend-1d', 'custom']);
export const CARTRIDGE_MODES = Object.freeze(['paper', 'live']);
export const BUILTIN_IDS = Object.freeze(['v1-funding-arb', 'v2-stat-arb-6pair', 'v2-trend-1d']);
export const ALLOCATOR_FILENAME = '.allocator.json';
export {ALLOCATION_MODES, DEFAULT_ALLOCATOR_SETTINGS};

const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const SCRIPT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}\.mjs$/;
const JSON_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}\.json$/;

function fail(message) {
  throw problem(message);
}

export function atomicWriteFile(filePath, contents) {
  const dir = dirname(filePath);
  mkdirSync(dir, {recursive: true});
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tmpPath, 'w');
  try {
    writeFileSync(fd, contents, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    if (process.platform !== 'win32') throw err;
    rmSync(filePath, {force: true});
    renameSync(tmpPath, filePath);
  }
}

export function atomicWriteJson(filePath, data) {
  atomicWriteFile(filePath, JSON.stringify(data, null, 2) + '\n');
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export function assertSafeId(id, label = '策略 ID') {
  const value = String(id ?? '').trim();
  if (!value) fail(label + ' 不能为空');
  if (value.includes('..') || value.includes('/') || value.includes('\\') || value.includes('\0')) {
    fail(label + ' 含有非法路径片段');
  }
  if (isAbsolute(value) || value.includes(':')) fail(label + ' 不能是绝对路径');
  if (!ID_RE.test(value)) fail(label + ' 格式无效');
  return value;
}

export function assertSafeFilename(filename, kind = 'json') {
  const raw = String(filename ?? '').trim();
  if (!raw) fail('文件名不能为空');
  if (raw.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes('\0') || isAbsolute(raw)) {
    fail('文件名含有非法路径片段');
  }
  const base = basename(raw);
  if (base !== raw) fail('文件名含有非法路径片段');
  if (kind === 'json' && !JSON_RE.test(base)) fail('策略文件名必须是安全的 .json');
  if (kind === 'mjs' && !SCRIPT_RE.test(base)) fail('策略脚本文件名必须是安全的 .mjs');
  return base;
}

function insideDir(root, target) {
  const resolvedRoot = resolve(root);
  const resolvedTarget = resolve(target);
  const rel = relative(resolvedRoot, resolvedTarget);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel) && !rel.split(sep).includes('..'));
}

export function resolveCartridgePath(dir, id) {
  const safeId = assertSafeId(id);
  const file = resolve(dir, `${safeId}.json`);
  if (!insideDir(dir, file)) fail('策略路径越界');
  return file;
}

export function resolveScriptPath(dir, entry) {
  if (entry == null || entry === '') return null;
  const raw = String(entry).trim();
  if (!raw.startsWith('./') || raw.includes('..') || raw.includes('\\') || raw.includes('\0') || isAbsolute(raw.slice(2))) {
    fail('策略入口必须是 strategies/ 内的相对 ./xxx.mjs');
  }
  const name = assertSafeFilename(raw.slice(2), 'mjs');
  const file = resolve(dir, name);
  if (!insideDir(dir, file)) fail('策略脚本路径越界');
  return file;
}

function num(value, label, {min = -Infinity, max = Infinity, integer = false} = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) fail(label + ' 必须是数字');
  if (n < min || n > max) fail(`${label} 需在 ${min} 到 ${max} 之间`);
  return integer ? Math.floor(n) : n;
}

function bool(value, label) {
  if (typeof value !== 'boolean') fail(label + ' 必须是布尔值');
  return value;
}

function str(value, label, {max = 200} = {}) {
  const s = String(value ?? '').trim();
  if (!s) fail(label + ' 不能为空');
  if (s.length > max) fail(label + ' 过长');
  return s;
}

function validateRisk(risk = {}) {
  if (!risk || typeof risk !== 'object' || Array.isArray(risk)) fail('risk 必须是对象');
  return {
    maxLeverage: num(risk.maxLeverage ?? 1, 'risk.maxLeverage', {min: 0.01, max: 20}),
    stopLossPct: num(risk.stopLossPct ?? 2, 'risk.stopLossPct', {min: 0.01, max: 90}),
    maxDrawdownPct: num(risk.maxDrawdownPct ?? 10, 'risk.maxDrawdownPct', {min: 0.1, max: 100}),
    nativeStopLoss: risk.nativeStopLoss !== false,
  };
}

function validateParamSchema(schema) {
  if (schema == null) return [];
  if (!Array.isArray(schema)) fail('paramSchema 必须是数组');
  return schema.map((row, i) => {
    if (!row || typeof row !== 'object') fail(`paramSchema[${i}] 无效`);
    const item = {
      key: str(row.key, `paramSchema[${i}].key`, {max: 64}),
      label: str(row.label ?? row.key, `paramSchema[${i}].label`, {max: 80}),
      type: str(row.type ?? 'number', `paramSchema[${i}].type`, {max: 24}),
    };
    if (row.min != null) item.min = num(row.min, `${item.key}.min`);
    if (row.max != null) item.max = num(row.max, `${item.key}.max`);
    if (row.step != null) item.step = num(row.step, `${item.key}.step`, {min: 0});
    if (row.options != null) {
      if (!Array.isArray(row.options)) fail(`${item.key}.options 必须是数组`);
      item.options = row.options.map((v) => (typeof v === 'number' ? v : String(v)));
    }
    return item;
  });
}

function validateParams(params, schema) {
  if (params == null) params = {};
  if (typeof params !== 'object' || Array.isArray(params)) fail('params 必须是对象');
  const out = {...params};
  for (const field of schema || []) {
    if (!(field.key in out)) continue;
    const value = out[field.key];
    if (field.type === 'number' || field.type === 'integer') {
      out[field.key] = num(value, field.key, {
        min: field.min ?? -Infinity,
        max: field.max ?? Infinity,
        integer: field.type === 'integer',
      });
    } else if (field.type === 'boolean') {
      out[field.key] = bool(value, field.key);
    } else if (field.type === 'select' && field.options) {
      if (!field.options.map(String).includes(String(value))) fail(`${field.key} 不在可选范围内`);
    }
  }
  return out;
}

export function validateCartridge(input, {partial = false} = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('策略卡带必须是对象');
  const src = cloneJson(input);
  if (!partial || src.schemaVersion != null) {
    const ver = Number(src.schemaVersion ?? CARTRIDGE_SCHEMA_VERSION);
    if (ver !== CARTRIDGE_SCHEMA_VERSION) fail('不支持的 schemaVersion');
    src.schemaVersion = CARTRIDGE_SCHEMA_VERSION;
  }
  if (!partial || src.id != null) src.id = assertSafeId(src.id);
  if (!partial || src.name != null) src.name = str(src.name, 'name', {max: 80});
  if (!partial || src.version != null) src.version = str(src.version ?? '1.0.0', 'version', {max: 32});
  if (!partial || src.kind != null) {
    src.kind = str(src.kind, 'kind', {max: 32});
    if (!CARTRIDGE_KINDS.includes(src.kind)) fail('kind 必须是 funding-arb | stat-arb | trend-1d | custom');
  }
  if (!partial || src.builtin != null) src.builtin = !!src.builtin;
  if (!partial || src.entry !== undefined) {
    if (src.entry == null || src.entry === '') src.entry = null;
    else {
      const entry = String(src.entry).trim();
      resolveScriptPath('/tmp/strategies-validate', entry.startsWith('./') ? entry : `./${entry}`);
      src.entry = entry.startsWith('./') ? entry : `./${entry}`;
    }
  }
  if (!partial || src.description != null) src.description = String(src.description ?? '').slice(0, 500);
  if (!partial || src.enabled != null) src.enabled = src.enabled !== false;
  if (!partial || src.mode != null) {
    src.mode = String(src.mode || 'paper');
    if (!CARTRIDGE_MODES.includes(src.mode)) fail('mode 必须是 paper 或 live');
  }
  if (!partial || src.allocationUsd != null) src.allocationUsd = num(src.allocationUsd ?? 0, 'allocationUsd', {min: 0, max: 1e9});
  if (!partial || src.allocationMode != null) {
    src.allocationMode = String(src.allocationMode || 'fixed');
    if (!ALLOCATION_MODES.includes(src.allocationMode)) fail('allocationMode 必须是 fixed 或 percent');
  }
  if (!partial || src.allocationPct != null) src.allocationPct = num(src.allocationPct ?? 0, 'allocationPct', {min: 0, max: 100});
  if (!partial || src.risk != null) src.risk = validateRisk(src.risk || {});
  if (!partial || src.paramSchema != null) src.paramSchema = validateParamSchema(src.paramSchema);
  if (!partial || src.params != null) src.params = validateParams(src.params || {}, src.paramSchema || []);
  return src;
}

function schemaNumber(key, label, min, max, step) {
  return {key, label, type: 'number', min, max, step};
}

export function factoryCartridge(id, {liveMode = false} = {}) {
  if (id === 'v1-funding-arb') {
    return validateCartridge({
      schemaVersion: 1,
      id: 'v1-funding-arb',
      name: 'OKX 现期资金费率套利',
      version: '1.0.0',
      kind: 'funding-arb',
      builtin: true,
      entry: null,
      description: 'OKX 现货多头 + 永续空头的资金费率套利。默认跟随全局实盘/模拟模式。',
      enabled: true,
      mode: liveMode ? 'live' : 'paper',
      allocationUsd: 45,
      risk: {maxLeverage: 1.0, stopLossPct: 2.0, maxDrawdownPct: 10.0, nativeStopLoss: true},
      params: {minAprPct: 12, holdHours: 168, maxExposureUsd: 45},
      paramSchema: [
        schemaNumber('minAprPct', '最低年化 %', 0, 200, 0.1),
        schemaNumber('holdHours', '计划持有小时', 1, 720, 1),
        schemaNumber('maxExposureUsd', '最大敞口 USD', 1, 100000, 1),
      ],
    });
  }
  if (id === 'v2-stat-arb-6pair') {
    return validateCartridge({
      schemaVersion: 1,
      id: 'v2-stat-arb-6pair',
      name: 'OKX 4H 配对统计套利',
      version: '2.0.0',
      kind: 'stat-arb',
      builtin: true,
      entry: null,
      description: 'OKX 4H 六对 OLS 配对统计套利（Sleeve C）。默认模拟运行，信号在实盘模式下持续输出。',
      enabled: true,
      mode: 'paper',
      allocationUsd: 500,
      risk: {maxLeverage: 1.0, stopLossPct: 3.5, maxDrawdownPct: 10.0, nativeStopLoss: true},
      params: {lookbackBars: 180, zEntry: 2.0, zExit: 0.3, zStop: 3.8, cooldownBars: 6, pairBudgetFrac: 0.25},
      paramSchema: [
        schemaNumber('lookbackBars', '回看 K 线数', 30, 500, 1),
        schemaNumber('zEntry', '入场 Z', 0.5, 6, 0.1),
        schemaNumber('zExit', '出场 Z', 0, 3, 0.05),
        schemaNumber('zStop', '止损 Z', 1, 8, 0.1),
        schemaNumber('cooldownBars', '冷却 K 线', 0, 48, 1),
        schemaNumber('pairBudgetFrac', '单对资金占比', 0.05, 1, 0.01),
      ],
    });
  }
  if (id === 'v2-trend-1d') {
    return validateCartridge({
      schemaVersion: 1,
      id: 'v2-trend-1d',
      name: 'OKX 日线波动率趋势',
      version: '2.0.0',
      kind: 'trend-1d',
      builtin: true,
      entry: null,
      description: 'OKX 日线 Donchian 突破 + ATR 追踪止损（Sleeve B）。默认模拟运行，信号在实盘模式下持续输出。',
      enabled: true,
      mode: 'paper',
      allocationUsd: 500,
      risk: {maxLeverage: 1.0, stopLossPct: 5.0, maxDrawdownPct: 15.0, nativeStopLoss: true},
      params: {breakoutDays: 20, atrPeriod: 14, atrStopMult: 3.0, targetVolPct: 12.5, maxGrossLeverage: 1.0},
      paramSchema: [
        schemaNumber('breakoutDays', '突破天数', 5, 60, 1),
        schemaNumber('atrPeriod', 'ATR 周期', 5, 50, 1),
        schemaNumber('atrStopMult', 'ATR 止损倍数', 0.5, 10, 0.1),
        schemaNumber('targetVolPct', '目标波动率 %', 1, 50, 0.1),
        schemaNumber('maxGrossLeverage', '最大总杠杆', 0.1, 3, 0.05),
      ],
    });
  }
  fail('未知的内置策略: ' + id);
}

function parseJsonContent(content, label = '策略内容') {
  if (content && typeof content === 'object') return content;
  if (typeof content !== 'string' || !content.trim()) fail(label + ' 不能为空');
  try {
    return JSON.parse(content);
  } catch {
    fail(label + ' 不是有效 JSON');
  }
}

export class CartridgeManager {
  constructor({dataDir, liveMode = false, onChange = null} = {}) {
    if (!dataDir) throw new Error('dataDir is required');
    this.dataDir = dataDir;
    this.dir = ensureStrategiesDir(dataDir);
    this.liveMode = !!liveMode;
    this.onChange = onChange;
    this.moduleCache = new Map();
    this.allocator = {...DEFAULT_ALLOCATOR_SETTINGS};
    this.seed(this.liveMode);
    this.loadAllocatorSettings();
  }

  allocatorPath() {
    return join(this.strategiesDir(), ALLOCATOR_FILENAME);
  }

  loadAllocatorSettings() {
    const file = this.allocatorPath();
    if (!existsSync(file)) {
      this.allocator = {...DEFAULT_ALLOCATOR_SETTINGS};
      return this.allocator;
    }
    try {
      this.allocator = validateAllocatorSettings(JSON.parse(readFileSync(file, 'utf8')));
    } catch {
      this.allocator = {...DEFAULT_ALLOCATOR_SETTINGS};
    }
    return this.allocator;
  }

  allocatorSettings() {
    return {...(this.allocator || DEFAULT_ALLOCATOR_SETTINGS)};
  }

  updateAllocatorSettings(patch = {}) {
    const saved = mergeAllocatorSettings(this.allocatorSettings(), patch);
    atomicWriteJson(this.allocatorPath(), saved);
    this.allocator = saved;
    this.emit(null, 'allocator');
    return saved;
  }

  strategiesDir() {
    return this.dir || strategiesDir(this.dataDir);
  }

  seed(liveMode = this.liveMode) {
    this.dir = ensureStrategiesDir(this.dataDir);
    this.liveMode = !!liveMode;
    for (const id of BUILTIN_IDS) {
      const file = resolveCartridgePath(this.dir, id);
      if (!existsSync(file)) atomicWriteJson(file, factoryCartridge(id, {liveMode: this.liveMode}));
    }
    return this.list();
  }

  readFile(id) {
    const file = resolveCartridgePath(this.dir, id);
    if (!existsSync(file)) fail('找不到策略卡带: ' + id);
    let raw;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      fail('策略卡带 JSON 损坏: ' + id);
    }
    const cart = validateCartridge(raw);
    if (cart.id !== id) fail('策略卡带 ID 与文件名不一致');
    return cart;
  }

  writeCartridge(cart) {
    const valid = validateCartridge(cart);
    atomicWriteJson(resolveCartridgePath(this.dir, valid.id), valid);
    return valid;
  }

  list() {
    this.dir = ensureStrategiesDir(this.dataDir);
    if (!existsSync(this.dir)) return [];
    const out = [];
    for (const name of readdirSync(this.dir)) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const id = name.slice(0, -5);
      try {
        out.push(this.readFile(id));
      } catch {
        // Skip unreadable files rather than breaking the desk.
      }
    }
    out.sort((a, b) => {
      const ai = BUILTIN_IDS.indexOf(a.id);
      const bi = BUILTIN_IDS.indexOf(b.id);
      if (ai !== -1 || bi !== -1) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
      return a.id.localeCompare(b.id);
    });
    return out;
  }

  get(id) {
    return this.readFile(assertSafeId(id));
  }

  update(id, patch = {}) {
    const current = this.get(id);
    const next = {...current};
    const src = patch && typeof patch === 'object' ? patch : {};
    if (src.name != null) next.name = src.name;
    if (src.enabled != null) next.enabled = !!src.enabled;
    if (src.mode != null) next.mode = src.mode;
    if (src.allocationUsd != null) next.allocationUsd = src.allocationUsd;
    if (src.allocationMode != null) next.allocationMode = src.allocationMode;
    if (src.allocationPct != null) next.allocationPct = src.allocationPct;
    if (src.risk != null) next.risk = {...current.risk, ...src.risk};
    if (src.params != null) next.params = {...current.params, ...src.params};
    if (src.description != null) next.description = src.description;
    const saved = this.writeCartridge(next);
    this.emit(saved, 'update');
    return saved;
  }

  importCartridge({filename, content, scriptFilename, scriptContent, overwrite = false} = {}) {
    const parsed = parseJsonContent(content);
    const bundle = parsed && parsed.cartridge && parsed.schemaVersion != null ? parsed : null;
    const rawCart = bundle ? bundle.cartridge : parsed;
    const cart = validateCartridge({...rawCart, builtin: false});
    const jsonName = filename ? assertSafeFilename(filename, 'json') : `${cart.id}.json`;
    if (jsonName !== `${cart.id}.json`) fail('文件名必须与策略 ID 一致');
    const dest = resolveCartridgePath(this.dir, cart.id);
    if (existsSync(dest) && !overwrite) fail('策略卡带已存在，如需覆盖请设置 overwrite: true');
    if (BUILTIN_IDS.includes(cart.id) && existsSync(dest) && !overwrite) fail('不能覆盖内置策略，除非 overwrite: true');

    let scriptName = null;
    let scriptBody = scriptContent ?? bundle?.script ?? null;
    if (scriptFilename) scriptName = assertSafeFilename(scriptFilename, 'mjs');
    else if (cart.entry) scriptName = assertSafeFilename(String(cart.entry).replace(/^\.\//, ''), 'mjs');
    if (scriptBody != null && scriptBody !== '') {
      if (!scriptName) fail('导入脚本时必须提供 scriptFilename 或 cartridge.entry');
      if (typeof scriptBody !== 'string') fail('scriptContent 必须是字符串');
      if (scriptBody.length > 200000) fail('策略脚本过大');
      cart.entry = `./${scriptName}`;
      cart.kind = cart.kind === 'funding-arb' || cart.kind === 'stat-arb' || cart.kind === 'trend-1d' ? cart.kind : 'custom';
      const scriptPath = resolveScriptPath(this.dir, cart.entry);
      if (existsSync(scriptPath) && !overwrite) fail('策略脚本已存在，如需覆盖请设置 overwrite: true');
      atomicWriteFile(scriptPath, scriptBody.endsWith('\n') ? scriptBody : scriptBody + '\n');
    }
    cart.builtin = false;
    const saved = this.writeCartridge(cart);
    this.moduleCache.delete(saved.id);
    this.emit(saved, 'import');
    return saved;
  }

  exportCartridge(id) {
    const cartridge = this.get(id);
    let script = null;
    if (cartridge.entry) {
      const scriptPath = resolveScriptPath(this.dir, cartridge.entry);
      if (scriptPath && existsSync(scriptPath)) script = readFileSync(scriptPath, 'utf8');
    }
    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      cartridge,
      script,
    };
  }

  clone(id, {newId, name} = {}) {
    const source = this.get(id);
    const clonedId = assertSafeId(newId, '新策略 ID');
    if (this.exists(clonedId)) fail('目标策略 ID 已存在');
    const next = validateCartridge({
      ...cloneJson(source),
      id: clonedId,
      name: name ? str(name, 'name', {max: 80}) : `${source.name} 副本`,
      builtin: false,
      enabled: false,
      mode: 'paper',
      kind: source.kind === 'custom' || source.entry ? 'custom' : source.kind,
    });
    if (source.entry) {
      const srcPath = resolveScriptPath(this.dir, source.entry);
      if (srcPath && existsSync(srcPath)) {
        const destName = `${clonedId}.mjs`;
        const destPath = resolveScriptPath(this.dir, `./${destName}`);
        atomicWriteFile(destPath, readFileSync(srcPath, 'utf8'));
        next.entry = `./${destName}`;
        next.kind = 'custom';
      }
    }
    const saved = this.writeCartridge(next);
    this.emit(saved, 'clone');
    return saved;
  }

  remove(id) {
    const cart = this.get(id);
    if (cart.builtin || BUILTIN_IDS.includes(cart.id)) fail('不能删除内置策略卡带');
    const file = resolveCartridgePath(this.dir, cart.id);
    rmSync(file, {force: true});
    if (cart.entry) {
      const scriptPath = resolveScriptPath(this.dir, cart.entry);
      const shared = this.list().some((row) => row.entry && resolveScriptPath(this.dir, row.entry) === scriptPath);
      if (scriptPath && existsSync(scriptPath) && !shared) rmSync(scriptPath, {force: true});
    }
    this.moduleCache.delete(cart.id);
    this.emit(cart, 'delete');
    return {ok: true, id: cart.id};
  }

  reset(id) {
    const safeId = assertSafeId(id);
    if (!BUILTIN_IDS.includes(safeId)) fail('只能重置内置策略卡带');
    const saved = this.writeCartridge(factoryCartridge(safeId, {liveMode: this.liveMode}));
    this.moduleCache.delete(safeId);
    this.emit(saved, 'reset');
    return saved;
  }

  exists(id) {
    try {
      return existsSync(resolveCartridgePath(this.dir, id));
    } catch {
      return false;
    }
  }

  totalAllocationUsd({enabledOnly = true} = {}) {
    return this.list()
      .filter((c) => !enabledOnly || c.enabled)
      .reduce((sum, c) => sum + Number(c.allocationUsd || 0), 0);
  }

  snapshot() {
    const cartridges = this.list();
    return {
      strategiesDir: this.dir,
      totalAllocationUsd: this.totalAllocationUsd({enabledOnly: true}),
      allocator: this.allocatorSettings(),
      cartridges,
    };
  }

  async loadEvaluate(cartridge) {
    if (!cartridge?.entry) return null;
    const scriptPath = resolveScriptPath(this.dir, cartridge.entry);
    if (!scriptPath || !existsSync(scriptPath)) fail('找不到策略脚本: ' + cartridge.entry);
    if(process.env.ARBDESK_TRADE_BUILD==='1'){
      const script=readFileSync(scriptPath,'utf8').trim();
      if(!['v4-trend','v5-adaptive'].some(id=>script===JSON.parse(readFileSync(new URL('../presets/'+id+'.json',import.meta.url),'utf8')).script.trim()))
        fail('交易版仅可执行随附的两种脚本，其他脚本请在独立模拟版中测试');
      const mod=await import('data:text/javascript;base64,'+Buffer.from(script).toString('base64'));
      return mod.evaluate;
    }
    const st = statSync(scriptPath);
    const cached = this.moduleCache.get(cartridge.id);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.path === scriptPath) return cached.evaluate;
    const href = pathToFileURL(scriptPath).href + `?t=${st.mtimeMs}`;
    const mod = await import(href);
    if (typeof mod.evaluate !== 'function') fail('自定义策略必须 export async function evaluate(ctx)');
    this.moduleCache.set(cartridge.id, {mtimeMs: st.mtimeMs, path: scriptPath, evaluate: mod.evaluate});
    return mod.evaluate;
  }

  emit(cartridge, reason) {
    try {
      this.onChange?.(cartridge, reason);
    } catch {
      // Hot-apply listeners must never break persistence.
    }
  }
}

export function createCartridgeManager(opts) {
  return new CartridgeManager(opts);
}
