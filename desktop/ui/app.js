const SESSION = document.querySelector('meta[name="arbdesk-session"]')?.content || "";
const STRATEGY_LABEL = {
  spot: "跨所现货", cycle: "三角 / 四边", basket: "跨所三角", basis: "期现基差",
  reverse: "反向基差", funding: "资金费率", spread: "双永续价差", calendar: "交割跨期",
};
const MODE_LABEL = { live: "LIVE", paper: "PAPER", demo: "DEMO" };
const STATE_LABEL = {
  running: "在途", done: "完成", opened: "已开仓", closed: "已平仓", empty: "未成交",
  trimmed: "已纠偏", review: "待核", manual: "人工接管", open: "持仓中",
};
const OKX_PRESET = {
  mode: "live",
  venues: ["okx"],
  strategies: ["basis", "funding", "cycle"],
  symbols: ["VVV/USDT", "PROS/USDT", "HYPE/USDT", "TAO/USDT", "UNI/USDT", "LTC/USDT", "BTC/USDT", "ETH/USDT", "SOL/USDT", "ETH/BTC"],
  quote: "USDT",
  size: 20,
  minBps: 5,
  slipBps: 2,
  exitBps: 2,
  rebalanceBps: 10,
  hours: 168,
  cooldown: 30,
  transport: "auto",
  autoFees: true,
  autoSize: true,
  trim: true,
  maxTotalExposureUsd: 45,
  maxVenueExposureUsd: 45,
  maxDailyLossUsd: 5,
  maxTradeLossUsd: 2,
  minDepthMultiple: 2,
  hedgeRetries: 2,
  hedgeSlipBps: 25,
  hedgeMultiLeg: true,
  maxOrderLatencyMs: 3000,
  allowAutoResume: true,
  realisticPaper: true,
};

const desktop = window.arbdeskDesktop || null;
const cartridgeBridge = window.arbdesk || null;
const deskMetrics = window.ArbDeskDeskMetrics || null;
const KIND_LABEL = {
  "funding-arb": "期现套利",
  "stat-arb": "统计套利",
  "trend-1d": "趋势突破",
  custom: "自定义",
};
const BUILTIN_FALLBACK = [
  {
    schemaVersion: 1, id: "v1-funding-arb", name: "OKX 现期资金费率套利", version: "1.0.0",
    kind: "funding-arb", builtin: true, entry: null, enabled: true, mode: "paper", allocationUsd: 45,
    risk: { maxLeverage: 1.0, stopLossPct: 2.0, maxDrawdownPct: 10.0, nativeStopLoss: true },
    params: { minAprPct: 12, holdHours: 168, maxExposureUsd: 45 },
    paramSchema: [
      { key: "minAprPct", label: "最低年化 %", type: "number", min: 0, max: 200, step: 0.1 },
      { key: "holdHours", label: "计划持有小时", type: "number", min: 1, max: 720, step: 1 },
      { key: "maxExposureUsd", label: "最大敞口 USD", type: "number", min: 1, max: 100000, step: 1 },
    ],
  },
  {
    schemaVersion: 1, id: "v2-stat-arb-6pair", name: "OKX 4H 配对统计套利", version: "2.0.0",
    kind: "stat-arb", builtin: true, entry: null, enabled: true, mode: "paper", allocationUsd: 500,
    risk: { maxLeverage: 1.0, stopLossPct: 3.5, maxDrawdownPct: 10.0, nativeStopLoss: true },
    params: { lookbackBars: 180, zEntry: 2.0, zExit: 0.3, zStop: 3.8, cooldownBars: 6, pairBudgetFrac: 0.25 },
    paramSchema: [
      { key: "lookbackBars", label: "回看 K 线数", type: "number", min: 30, max: 500, step: 1 },
      { key: "zEntry", label: "入场 Z", type: "number", min: 0.5, max: 6, step: 0.1 },
      { key: "zExit", label: "出场 Z", type: "number", min: 0, max: 3, step: 0.05 },
      { key: "zStop", label: "止损 Z", type: "number", min: 1, max: 8, step: 0.1 },
      { key: "cooldownBars", label: "冷却 K 线", type: "number", min: 0, max: 48, step: 1 },
      { key: "pairBudgetFrac", label: "单对资金占比", type: "number", min: 0.05, max: 1, step: 0.01 },
    ],
  },
  {
    schemaVersion: 1, id: "v2-trend-1d", name: "OKX 日线波动率趋势", version: "2.0.0",
    kind: "trend-1d", builtin: true, entry: null, enabled: true, mode: "paper", allocationUsd: 500,
    risk: { maxLeverage: 1.0, stopLossPct: 5.0, maxDrawdownPct: 15.0, nativeStopLoss: true },
    params: { breakoutDays: 20, atrPeriod: 14, atrStopMult: 3.0, targetVolPct: 12.5, maxGrossLeverage: 1.0 },
    paramSchema: [
      { key: "breakoutDays", label: "突破天数", type: "number", min: 5, max: 60, step: 1 },
      { key: "atrPeriod", label: "ATR 周期", type: "number", min: 5, max: 50, step: 1 },
      { key: "atrStopMult", label: "ATR 止损倍数", type: "number", min: 0.5, max: 10, step: 0.1 },
      { key: "targetVolPct", label: "目标波动率 %", type: "number", min: 1, max: 50, step: 0.1 },
      { key: "maxGrossLeverage", label: "最大总杠杆", type: "number", min: 0.1, max: 3, step: 0.05 },
    ],
  },
];
const state = {
  meta: null,
  snap: null,
  view: "desk",
  tab: "venues",
  blotter: "positions",
  selectedStrategies: new Set(),
  drawer: null,
  chartMode: "market",
  pnlTf: "1h",
  pnlSeries: "area",
  fitChart: true,
  fitPnl: true,
  mktTf: "15m",
  symbol: "",
  symbolLocked: false,
  selectedId: null,
  entryPrice: null,
  pnl: null,
  candles: null,
  depth: null,
  chart: null,
  pnlChart: null,
  deck: { strategiesDir: "", totalAllocationUsd: 0, cartridges: [], allocator: null, source: "fallback" },
  selectedCartridgeId: null,
  deskSignalId: null,
  inspectorDrafts: {},
  inspectorFocus: false,
};

const $ = (id) => document.getElementById(id);

function detectMac() {
  if (desktop?.isMac || desktop?.platform === "darwin") return true;
  const plat = String(navigator.platform || "");
  const ua = String(navigator.userAgent || "");
  return /Mac|iPhone|iPad|iPod/i.test(plat) || /Mac OS X|Macintosh/i.test(ua);
}

function applyPlatformChrome() {
  document.documentElement.classList.toggle("is-mac", detectMac());
}

function toast(text) {
  const el = $("toast");
  el.hidden = false;
  el.textContent = text;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, 2400);
}

function num(v, d = 2) {
  if (v == null || v === "" || !Number.isFinite(+v)) return "—";
  return (+v).toLocaleString("zh-CN", { minimumFractionDigits: d, maximumFractionDigits: d });
}
function usdt(v, d = 2) {
  const text = num(v, d);
  return text === "—" ? "—" : `${text} USDT`;
}
function qty(v) {
  if (v == null || !Number.isFinite(+v)) return "—";
  const n = +v;
  const d = Math.abs(n) >= 100 ? 2 : Math.abs(n) >= 1 ? 4 : 6;
  return n.toLocaleString("zh-CN", { maximumFractionDigits: d });
}
function ts(v) {
  if (!v) return "—";
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString("zh-CN", { hour12: false });
}
function shortId(id) {
  return id ? String(id).slice(0, 8) : "—";
}
function pnlClass(v) {
  if (!Number.isFinite(+v) || +v === 0) return "";
  return +v > 0 ? "up" : "down";
}
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

async function api(path, { method = "GET", body } = {}) {
  const headers = { "X-ArbDesk": SESSION };
  const opts = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  const type = res.headers.get("content-type") || "";
  const data = type.includes("application/json") ? await res.json() : await res.text();
  if (!res.ok) throw new Error(data?.error || data || `HTTP ${res.status}`);
  return data;
}

function availableBalance(snap) {
  const quote = state.meta?.cfg?.quote || "USDT";
  let total = 0;
  for (const w of snap?.wallets || []) total += +(w.free?.[quote] || 0);
  return total;
}

function legsText(legs = []) {
  return legs.map((l) => `${l.venue} ${l.side === "buy" ? "多" : "空"} ${l.symbol}`).join(" · ");
}

function pairOf(symbol) {
  const raw = String(symbol || "").toUpperCase();
  if (!raw) return "";
  const spot = raw.split(":")[0].replace(/-SWAP$/, "");
  if (spot.includes("/")) return spot;
  if (spot.includes("-")) return spot.replace("-", "/");
  return `${spot}/USDT`;
}

function positionSymbol(p) {
  const leg = (p?.legs || []).find((l) => l.kind === "spot") || p?.legs?.[0];
  return pairOf(leg?.symbol || p?.route || "");
}

function routeSymbol(r) {
  const leg = (r?.legs || []).find((l) => l.kind === "spot") || r?.legs?.[0];
  return pairOf(leg?.symbol || r?.route || "");
}

function bookMid(book) {
  if (!book?.bid || !book?.ask) return null;
  return (+book.bid[0] + +book.ask[0]) / 2;
}

function markForPosition(p) {
  const books = state.snap?.books || [];
  const swap = (p.legs || []).find((l) => l.kind === "swap");
  const spot = (p.legs || []).find((l) => l.kind === "spot") || p.legs?.[0];
  const hit = books.find((b) => b.id === (swap?.id || spot?.id));
  return bookMid(hit) ?? p.entrySell ?? p.entryBuy ?? null;
}

function legsDesk(legs = []) {
  const spot = legs.find((l) => l.kind === "spot");
  const swap = legs.find((l) => l.kind === "swap" || l.kind === "future");
  const left = spot ? `${spot.side === "buy" ? "买" : "卖"} ${spot.symbol}` : "—";
  const right = swap ? `${swap.side === "buy" ? "多" : "空"} ${swap.symbol}` : legsText(legs);
  return `${left} · ${right}`;
}

function v2SpotSymbol(symbol) {
  const raw = String(symbol || "").toUpperCase();
  const base = raw.split("-")[0];
  return base ? `${base}/USDT` : pairOf(raw);
}

function firstActiveSymbol() {
  const liveDesk = deskMetrics?.isLiveDesk?.(state.snap, state.meta) || state.snap?.mode === "live";
  if (!liveDesk) {
    const v2 = state.snap?.v2?.openPositions || [];
    if (v2.length) return v2SpotSymbol(v2[0].symbol);
  }
  const live = state.snap?.positions || [];
  if (live.length) return positionSymbol(live[0]);
  const rows = deskMetrics?.deskPositionRows?.(state.snap, state.meta) || [];
  const cart = rows.find((row) => row.kind === "cartridge");
  if (cart?.position?.symbol) return pairOf(cart.position.symbol);
  return "";
}

function venueLatencyMs() {
  const books = state.snap?.books || [];
  if (!books.length) return null;
  const lags = books.map((b) => Date.now() - (b.at || Date.now())).filter((n) => Number.isFinite(n));
  if (!lags.length) return null;
  return Math.max(0, Math.round(Math.max(...lags)));
}

function setView(view) {
  state.view = view;
  document.querySelectorAll(".nav-item").forEach((btn) => btn.classList.toggle("active", btn.dataset.view === view));
  document.querySelectorAll(".view").forEach((el) => el.classList.toggle("active", el.id === `view-${view}`));
  $("config-bar").classList.toggle("hidden", view !== "accounts");
  if (view === "strategy") renderStrategyDeck();
  if (view === "risk") renderRisk();
  if (view === "accounts") renderAccounts();
}

function setTab(tab) {
  state.tab = tab;
  document.querySelectorAll(".subtab").forEach((btn) => btn.classList.toggle("active", btn.dataset.tab === tab));
  document.querySelectorAll(".tab").forEach((el) => el.classList.toggle("active", el.id === `tab-${tab}`));
}

function setBlotter(name) {
  state.blotter = name;
  document.querySelectorAll(".blotter-tab").forEach((btn) => btn.classList.toggle("active", btn.dataset.blotter === name));
  $("blotter-positions").classList.toggle("hidden", name !== "positions");
  $("blotter-routes").classList.toggle("hidden", name !== "routes");
  $("blotter-jobs").classList.toggle("hidden", name !== "jobs");
}

function renderHeader() {
  const snap = state.snap;
  const meta = state.meta;
  const mode = snap?.mode || meta?.cfg?.mode;
  const badge = $("mode-badge");
  if (!snap) {
    badge.textContent = "未连接";
    badge.className = "badge off";
  } else {
    badge.textContent = MODE_LABEL[mode] || "未连接";
    badge.className = `badge ${mode || "off"}`;
  }
  const venues = (meta?.cfg?.venues || []).join(" · ") || "—";
  $("venue-line").textContent = venues.toUpperCase();
  const lag = venueLatencyMs();
  $("latency-line").textContent = lag == null ? "— ms" : `${lag} ms`;
  const running = !!snap?.running;
  const link = snap?.link;
  $("run-line").textContent = !snap?.ready ? "连接中" : link === "down" || link === "recovering" ? "重连中" : (running ? "运行中" : "已暂停");
  $("btn-run").textContent = running ? "暂停模拟" : "恢复模拟";
  const kpis = deskMetrics?.deskKpis
    ? deskMetrics.deskKpis(snap, meta)
    : {
        balanceUsd: availableBalance(snap),
        exposureUsd: snap?.risk?.totalExposureUsd,
        pnlUsd: snap?.risk?.dailyPnl,
        positionsCount: (snap?.positions || []).length,
        routesCount: snap?.routeCount || 0,
      };
  $("kpi-balance").textContent = snap ? usdt(kpis.balanceUsd) : "—";
  $("kpi-exposure").textContent = snap ? usdt(kpis.exposureUsd) : "—";
  const pnl = kpis.pnlUsd;
  $("kpi-pnl").textContent = snap ? usdt(pnl, 4) : "—";
  $("kpi-pnl").className = `kpi-value mono ${pnlClass(pnl)}`;
  $("kpi-positions").textContent = String(kpis.positionsCount || 0);
  $("kpi-routes").textContent = String(kpis.routesCount || 0);
  $("scan-line").textContent = snap?.preview ? "合约磁带 · 模拟" : snap ? `扫描 ${snap.scans || 0} · ${snap.elapsed || 0} ms` : "扫描 —";
  $("clock-line").textContent = new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

function emptyRow(cols, text) {
  return `<tr><td class="empty" colspan="${cols}">${text}</td></tr>`;
}

function renderV2PositionRow(p) {
  const symbol = v2SpotSymbol(p.symbol);
  const selected = state.selectedId === `${p.sleeve}:${p.symbol}` ? " selected" : "";
  return `<tr data-kind="v2-position" data-id="${p.sleeve}:${p.symbol}" data-symbol="${symbol}" data-entry="${p.avgPx ?? ""}" class="${selected}">
        <td>${symbol}</td>
        <td>${state.snap?.preview ? esc(p.sleeve) : (p.sleeve === "C" ? "Sleeve C 统计套利" : "Sleeve B 趋势")}</td>
        <td>${p.side === "long" ? "多" : "空"} ${p.symbol || ""}</td>
        <td class="num">${qty(p.qty)}</td>
        <td class="num">${num(Math.abs(+p.qty || 0) * (+p.avgPx || 0) * (p.contractValue ?? 1))} USDT</td>
        <td class="num">${num(p.avgPx, 4)} / ${p.markPx == null ? "—" : num(p.markPx, 4)}</td>
        <td class="num">${p.stopTriggerPx == null ? "—" : num(p.stopTriggerPx, 4)}</td>
        <td class="num ${pnlClass(p.unrealPnlUsd)}">${p.unrealPnlUsd == null ? "—" : `${num(p.unrealPnlUsd, 4)} USDT`}</td>
        <td></td>
      </tr>`;
}

function renderV1PositionRow(p) {
  const notional = (p.qty || 0) * (p.entryBuy || 0);
  const mark = markForPosition(p);
  const funding = p.fundingActual ?? p.paperFunding;
  const mtm = p.signal?.mtm;
  const selected = state.selectedId === p.id ? " selected" : "";
  return `<tr data-kind="position" data-id="${p.id}" data-symbol="${positionSymbol(p)}" data-entry="${p.entryBuy ?? ""}" class="${selected}">
      <td>${positionSymbol(p) || p.route || "—"}</td>
      <td>${STRATEGY_LABEL[p.type] || p.type || "—"}</td>
      <td>${legsDesk(p.legs)}</td>
      <td class="num">${qty(p.qty)}</td>
      <td class="num">${num(notional)} USDT</td>
      <td class="num">${num(p.entryBuy, 4)} / ${mark == null ? "—" : num(mark, 4)}</td>
      <td class="num ${pnlClass(funding)}">${funding == null ? "—" : num(funding, 4)}</td>
      <td class="num ${pnlClass(mtm)}">${mtm == null ? "—" : `${num(mtm, 4)} USDT`}</td>
      <td>
        <button class="btn ghost" data-detail="${p.id}" type="button">详情</button>
        <button class="btn ghost" data-close="${p.id}" type="button">平仓</button>
      </td>
    </tr>`;
}

function renderCartridgePositionRow(cart, p) {
  const symbol = pairOf(p.symbol || p.instId || "");
  const qtyAbs = Math.abs(+p.qty || 0);
  const entry = p.avg ?? p.avgPx ?? p.entryBuy;
  const mark = p.markPx ?? entry;
  const notional = qtyAbs * (+mark || +entry || 0);
  const unreal = p.unrealUsd ?? p.unrealPnlUsd;
  const side = (+p.qty || 0) >= 0 ? "多" : "空";
  const id = `${cart.id}:${p.symbol || p.instId || ""}`;
  const selected = state.selectedId === id ? " selected" : "";
  return `<tr data-kind="cartridge-position" data-id="${esc(id)}" data-symbol="${esc(symbol)}" data-entry="${entry ?? ""}" class="${selected}">
      <td>${esc(symbol || "—")}</td>
      <td>${esc(cart.name || cart.id)}</td>
      <td>${side} ${esc(p.symbol || "")}</td>
      <td class="num">${qty(p.qty)}</td>
      <td class="num">${num(notional)} USDT</td>
      <td class="num">${entry == null ? "—" : num(entry, 4)} / ${mark == null ? "—" : num(mark, 4)}</td>
      <td class="num">—</td>
      <td class="num ${pnlClass(unreal)}">${unreal == null ? "—" : `${num(unreal, 4)} USDT`}</td>
      <td></td>
    </tr>`;
}

function renderPositions() {
  const liveDesk = deskMetrics?.isLiveDesk?.(state.snap, state.meta) || state.snap?.mode === "live";
  if(state.snap?.preview){
    const rows=[...(state.snap.v2?.openPositions||[]).map(renderV2PositionRow),...(state.snap.positions||[]).map(renderV1PositionRow)];
    $("pos-count").textContent=String(rows.length);$("positions-body").innerHTML=rows.join("")||emptyRow(9,"无持仓");return;
  }
  if (!liveDesk && state.snap?.v2?.ready) {
    const v2rows = state.snap.v2.openPositions || [];
    $("pos-count").textContent = String(v2rows.length);
    $("positions-body").innerHTML = v2rows.length ? v2rows.map(renderV2PositionRow).join("") : emptyRow(9, "无持仓");
    return;
  }
  const selectedRows = deskMetrics?.deskPositionRows
    ? deskMetrics.deskPositionRows(state.snap, state.meta)
    : (state.snap?.positions || []).map((p) => ({ kind: "v1", position: p }));
  $("pos-count").textContent = String(selectedRows.length);
  $("positions-body").innerHTML = selectedRows.length ? selectedRows.map((row) => {
    if (row.kind === "v2") return renderV2PositionRow(row.position);
    if (row.kind === "cartridge") return renderCartridgePositionRow(row.cartridge, row.position);
    return renderV1PositionRow(row.position);
  }).join("") : emptyRow(9, "无持仓");
}

function filteredRoutes() {
  const q = $("route-search").value.trim().toUpperCase();
  const strategy = $("route-strategy").value;
  return (state.snap?.rows || []).filter((r) => {
    if (strategy && r.type !== strategy) return false;
    if (!q) return true;
    return `${r.route} ${r.type} ${legsText(r.legs)}`.toUpperCase().includes(q);
  });
}

function renderRoutes() {
  const rows = filteredRoutes();
  $("routes-body").innerHTML = rows.length ? rows.slice(0, 200).map((r) => `<tr data-kind="route" data-key="${r.key}" data-symbol="${routeSymbol(r)}">
    <td>${r.route || "—"}</td>
    <td>${STRATEGY_LABEL[r.type] || r.type || "—"}</td>
    <td>${legsText(r.legs)}</td>
    <td class="num">${num(r.notional)}</td>
    <td class="num">${num(r.gross, 4)}</td>
    <td class="num ${pnlClass(r.net)}">${num(r.net, 4)}</td>
    <td class="num">${num(r.bps, 2)}</td>
    <td>${r.blocked || "可执行"}</td>
  </tr>`).join("") : emptyRow(8, "无路径");
}

function renderJobs() {
  const rows = state.snap?.jobs || [];
  $("jobs-body").innerHTML = rows.length ? rows.map((j) => `<tr data-kind="job" data-id="${j.id}" data-symbol="${pairOf(j.route)}">
    <td>${ts(j.created)}</td>
    <td>${shortId(j.id)}</td>
    <td>${j.route || "—"}</td>
    <td>${STRATEGY_LABEL[j.action] || STRATEGY_LABEL[j.type] || j.action || "—"}</td>
    <td>${STATE_LABEL[j.state] || j.state || "—"}</td>
    <td class="num ${pnlClass(j.net)}">${j.net == null ? "—" : num(j.net, 4)}</td>
    <td class="num">${j.fundingActual == null ? "—" : num(j.fundingActual, 4)}</td>
  </tr>`).join("") : emptyRow(7, "无流水");
}

function walletLines(venue) {
  const rows = (state.snap?.wallets || []).filter((w) => String(w.key).startsWith(venue + "|"));
  if (!rows.length) return `<div class="kv"><span>库存</span><span>—</span></div>`;
  return rows.map((w) => {
    const coins = Object.entries(w.free || {}).filter(([, v]) => +v).slice(0, 8);
    const text = coins.length ? coins.map(([k, v]) => `${k} ${qty(v)}`).join(" · ") : "—";
    return `<div class="kv"><span>${w.key}</span><span>${text}</span></div>`;
  }).join("");
}

function renderAccounts() {
  const nodes = state.snap?.nodes || [];
  $("venue-cards").innerHTML = nodes.length ? nodes.map((n) => {
    const books = (state.snap?.books || []).filter((b) => b.venue === n.id);
    const lag = books.length ? Math.max(...books.map((b) => Date.now() - (b.at || Date.now()))) : null;
    const channel = n.ws > 0 ? "ws" : (n.status === "demo" ? "demo" : "rest");
    return `<article class="card">
      <h3>${String(n.id).toUpperCase()}</h3>
      <div class="kv"><span>状态</span><span>${n.status || "—"}</span></div>
      <div class="kv"><span>行情通道</span><span>${channel}</span></div>
      <div class="kv"><span>延迟</span><span>${lag == null ? "—" : `${Math.max(0, Math.round(lag))} ms`}</span></div>
      <div class="kv"><span>盘口</span><span>${n.fresh || 0} / ${n.available || 0}</span></div>
      ${walletLines(n.id)}
    </article>`;
  }).join("") : `<div class="empty">未连接</div>`;

  const desk = state.meta?.desktop || {};
  const tel = desk.telemetry || {};
  $("telemetry-box").innerHTML = `
    <div class="kv"><span>同步</span><span>${desk.settings?.telemetryEnabled ? "开启" : "关闭"}</span></div>
    <div class="kv"><span>目标</span><span>${desk.settings?.telemetryUrl || "—"}</span></div>
    <div class="kv"><span>最近推送</span><span>${tel.lastAt ? ts(tel.lastAt) : "—"}</span></div>
    <div class="kv"><span>结果</span><span>${tel.lastOk == null ? "—" : tel.lastOk ? "成功" : (tel.lastError || "失败")}</span></div>
  `;
  $("data-dir").textContent = desk.dataDir || "—";
  $("sqlite-path").textContent = desk.sqlitePath || "—";
}

function dirLabel(dir) {
  if (+dir > 0) return { text: "多", cls: "long" };
  if (+dir < 0) return { text: "空", cls: "short" };
  return { text: "平", cls: "" };
}

function zGauge(z) {
  const n = Number.isFinite(+z) ? +z : 0;
  const clamped = Math.max(-4, Math.min(4, n));
  const pct = Math.abs(clamped) / 4 * 50;
  const side = clamped >= 0 ? "pos" : "neg";
  const fill = Math.max(0, Math.min(50, Math.round(pct)));
  return `<div class="z-gauge"><i class="th-l"></i><i class="th-r"></i><i class="mid"></i><i class="fill ${side} z-fill-${fill}"></i></div>`;
}

function v2ModeBadge() {
  const mode = state.snap?.mode || state.meta?.cfg?.mode;
  if (mode === "live") return { text: "LIVE", cls: "live" };
  if (mode === "paper") return { text: "PAPER", cls: "paper" };
  return { text: "DEMO", cls: "demo" };
}

function emptyRuntime() {
  return {
    status: "idle", equityUsd: null, netPnlUsd: null, returnPct: null, drawdownPct: null,
    openPositionsCount: 0, fills: 0, lastEvalAt: null,
    protection: { nativeSlActive: false, lastReconcileAt: null, repairedCount: 0 },
    signals: {},
    effectiveAllocationUsd: null, allocationSource: "fixed", riskMultiplier: 1, skippedMinNotional: [],
  };
}

function inferParamField(key, value) {
  if (typeof value === "boolean") return { key, label: key, type: "boolean" };
  if (typeof value === "number") return { key, label: key, type: "number", step: Number.isInteger(value) ? 1 : 0.1 };
  if (Array.isArray(value)) return { key, label: key, type: "string" };
  return { key, label: key, type: "string" };
}

function paramFieldsFor(cartridge) {
  const schema = Array.isArray(cartridge?.paramSchema) ? cartridge.paramSchema.filter((row) => row?.key) : [];
  const seen = new Set(schema.map((row) => row.key));
  const extras = Object.keys(cartridge?.params || {}).filter((key) => !seen.has(key)).map((key) => inferParamField(key, cartridge.params[key]));
  return [...schema, ...extras];
}

function breakoutTone(breakout) {
  const text = String(breakout || "").toLowerCase();
  if (text === "long_breakout" || text.includes("long_breakout")) return "up";
  if (text === "short_breakout" || text.includes("short_breakout")) return "down";
  return "";
}

function pairSignalRows(signals, v2) {
  if (Array.isArray(signals) && signals.length) {
    return signals.map((row) => ({
      key: row.pair || row.key || row.symbol || "—",
      z: row.z, beta: row.beta, dir: row.dir,
    }));
  }
  const pairs = signals?.pairs || (signals && !signals.breakouts && !signals.symbols && Object.values(signals).some((v) => v && typeof v === "object" && "z" in v) ? signals : null) || v2?.pairs || {};
  return Object.entries(pairs).map(([key, row]) => ({ key, z: row?.z, beta: row?.beta, dir: row?.dir }));
}

function trendSignalRows(signals, v2) {
  if (Array.isArray(signals) && signals.length) {
    return signals.map((row) => ({
      symbol: row.symbol || row.s || "—",
      breakout: row.breakout || "inside",
      dir: row.dir || 0,
    }));
  }
  if (signals?.breakouts && Array.isArray(signals.breakouts)) return trendSignalRows(signals.breakouts, v2);
  const symbols = signals?.symbols || signals;
  if (symbols && typeof symbols === "object" && !Array.isArray(symbols) && Object.values(symbols).some((v) => v && typeof v === "object" && "breakout" in v)) {
    return Object.entries(symbols).map(([symbol, row]) => ({ symbol, breakout: row.breakout || "inside", dir: row.dir || 0 }));
  }
  const sleeve = v2?.sleeves?.B?.symbols;
  if (sleeve) return Object.entries(sleeve).map(([symbol, row]) => ({ symbol, breakout: row.breakout || "inside", dir: row.dir || 0 }));
  return (v2?.bBreakouts || []).map((row) => ({ symbol: row.symbol, breakout: row.breakout, dir: row.dir || 0 }));
}

function renderStatArbSignals(cartridge) {
  const rows = pairSignalRows(cartridge?.runtime?.signals, state.snap?.v2);
  const list = rows.length ? rows : ["ETH/BTC", "SOL/ETH", "ARB/OP", "LTC/BCH", "AAVE/UNI", "AVAX/NEAR"].map((key) => ({ key }));
  return list.map((row) => {
    const dir = dirLabel(row.dir);
    return `<div class="v2-pair">
      <span class="name">${esc(row.key)}</span>
      ${zGauge(row.z)}
      <span class="mono ${pnlClass(row.z)}">${row.z == null ? "—" : num(row.z, 2)}</span>
      <span class="mono muted">${row.beta == null ? "—" : num(row.beta, 2)}</span>
      <span class="dir-badge ${dir.cls}">${dir.text}</span>
    </div>`;
  }).join("");
}

function renderTrendSignals(cartridge) {
  const rows = trendSignalRows(cartridge?.runtime?.signals, state.snap?.v2);
  if (!rows.length) return `<span class="muted">暂无突破信号</span>`;
  return `<div class="v2-breakouts">${rows.map((row) => {
    const tone = breakoutTone(row.breakout);
    const label = String(row.symbol || "").replace("-USDT-SWAP", "");
    return `<span class="bo-chip ${tone}">${esc(pairOf(label) || label)} ${esc(row.breakout || "inside")}</span>`;
  }).join("")}</div>`;
}

function renderSignalTable(headers, rows, formatCell) {
  if (!rows.length) return `<div class="muted">暂无实时信号</div>`;
  return `<table class="signal-table"><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>
      ${rows.map((row) => `<tr>${row.map((cell, i) => `<td>${formatCell ? formatCell(cell, i, headers[i]) : esc(cell ?? "—")}</td>`).join("")}</tr>`).join("")}
    </tbody></table>`;
}

function renderGenericSignals(cartridge) {
  const signals = cartridge?.runtime?.signals;
  if (signals == null || (typeof signals === "object" && !Object.keys(signals).length)) {
    return `<div class="muted">暂无实时信号</div>`;
  }
  if (deskMetrics?.cartridgeSignalTable) {
    const table = deskMetrics.cartridgeSignalTable(cartridge);
    return renderSignalTable(table.headers, table.rows, (cell, _i, header) => {
      if (header === "数量" || header === "现价" || header === "止损" || header === "Z-Score" || header === "Beta") {
        return cell == null || cell === "—" ? "—" : (header === "数量" ? qty(cell) : num(cell, header === "Z-Score" || header === "Beta" ? 2 : 4));
      }
      if (header === "类型") return esc(STRATEGY_LABEL[cell] || cell || "—");
      if (header === "方向") return esc(dirLabel(cell).text);
      return esc(cell ?? "—");
    });
  }
  if (Array.isArray(signals)) {
    return renderSignalTable(["标的", "数量", "类型"], signals.map((row) => [
      pairOf(row.route || row.symbol || row.pair || "") || row.route || row.symbol || "—",
      row.qty ?? row.targetContracts ?? "—",
      STRATEGY_LABEL[row.type] || row.type || row.reason || "—",
    ]));
  }
  if (typeof signals === "object") {
    return Object.entries(signals).map(([key, value]) => {
      const text = value && typeof value === "object" ? JSON.stringify(value) : String(value);
      return `<div class="kv"><span>${esc(key)}</span><b class="mono">${esc(text)}</b></div>`;
    }).join("");
  }
  return `<div class="kv"><span>signal</span><b class="mono">${esc(signals)}</b></div>`;
}

function renderCartridgeSignals(cartridge, { compact = false } = {}) {
  if (!cartridge) return `<div class="muted">选择磁带查看实时信号</div>`;
  if (cartridge.kind === "stat-arb") {
    if (!compact) {
      const table = deskMetrics?.cartridgeSignalTable?.(cartridge);
      if (table?.rows?.length) {
        return `<div class="v2-section-title">Z-Score · ±2.0</div>${renderSignalTable(table.headers, table.rows, (cell, _i, header) => {
          if (header === "Z-Score" || header === "Beta") return cell == null ? "—" : num(cell, 2);
          if (header === "方向") return esc(dirLabel(cell).text);
          return esc(cell ?? "—");
        })}`;
      }
    }
    const body = renderStatArbSignals(cartridge);
    return `<div class="v2-section-title">Z-Score · ±2.0</div>${compact ? `<div class="desk-z-grid">${body}</div>` : body}`;
  }
  if (cartridge.kind === "trend-1d") {
    if (!compact) {
      const table = deskMetrics?.cartridgeSignalTable?.(cartridge);
      if (table?.rows?.length) {
        return `<div class="v2-section-title">1D 突破</div>${renderSignalTable(table.headers, table.rows, (cell, _i, header) => {
          if (header === "现价" || header === "止损") return cell == null ? "—" : num(cell, 4);
          return esc(cell ?? "—");
        })}`;
      }
    }
    return `<div class="v2-section-title">1D 突破</div>${renderTrendSignals(cartridge)}`;
  }
  return renderGenericSignals(cartridge);
}

function protectionMarkup(runtime) {
  const prot = runtime?.protection || {};
  const on = !!prot.nativeSlActive;
  const recon = prot.lastReconcileAt ? ts(prot.lastReconcileAt) : "";
  const repaired = Number.isFinite(+prot.repairedCount) ? ` · 修复 ${prot.repairedCount}` : "";
  return `<span class="protect-badge ${on ? "on" : ""}"><i class="dot"></i>原生止损${recon ? ` · ${esc(recon)}` : ""}${esc(repaired)}</span>`;
}

function runtimeOf(cartridge) {
  return { ...emptyRuntime(), ...(cartridge?.runtime || {}), protection: { ...emptyRuntime().protection, ...(cartridge?.runtime?.protection || {}) } };
}

function cartridgeBadges(cart) {
  const kind = cart?.kind || "custom";
  const kindBadge = `<span class="kind-badge ${esc(kind)}">${esc(KIND_LABEL[kind] || "自定义")}</span>`;
  const srcBadge = cart?.builtin
    ? `<span class="src-badge builtin">出厂</span>`
    : (kind === "custom" ? "" : `<span class="src-badge custom">导入</span>`);
  const mjs = cart?.entry ? `<span class="mjs-badge">${esc(cart.entry)}</span>` : "";
  return `${kindBadge}${srcBadge}${mjs}`;
}

function allocationModeOf(cart) {
  return cart?.allocationMode === "percent" ? "percent" : "fixed";
}

function allocatorOf(payload = state.deck) {
  return payload?.allocator || state.snap?.allocator || {
    accountEquityUsd: null, reserveBufferPct: 5, deployableEquityUsd: null,
    allocatedUsd: null, idleUsd: null, idleCapitalSharing: true, drawdownThrottle: true,
  };
}

function synthesizeFallbackDeck() {
  const snap = state.snap || {};
  const v2 = snap.v2 || state.meta?.v2 || {};
  const incoming = Array.isArray(snap.cartridges) ? snap.cartridges : (Array.isArray(state.meta?.cartridges) ? state.meta.cartridges : null);
  if (incoming?.length) {
    return {
      strategiesDir: snap.strategiesDir || "",
      totalAllocationUsd: incoming.reduce((sum, row) => sum + (+row.allocationUsd || 0), 0),
      cartridges: incoming,
      allocator: snap.allocator || state.meta?.allocator || null,
      source: "state",
    };
  }
  const deskMode = snap.mode === "live" ? "live" : "paper";
  const cartridges = BUILTIN_FALLBACK.map((base) => {
    const runtime = emptyRuntime();
    if (base.kind === "stat-arb") {
      runtime.signals = Object.entries(v2.pairs || {}).map(([pair, row]) => ({
        pair, z: row?.z, dir: row?.dir || 0, beta: row?.beta ?? null,
      }));
      runtime.equityUsd = v2.sleeves?.C?.equity ?? null;
      runtime.netPnlUsd = v2.sleeves?.C?.pnlUsd ?? null;
      runtime.openPositionsCount = (v2.openPositions || []).filter((p) => p.sleeve === "C").length;
      runtime.status = v2.ready ? "running" : "idle";
    } else if (base.kind === "trend-1d") {
      runtime.signals = Object.entries(v2.sleeves?.B?.symbols || {}).map(([symbol, row]) => ({
        symbol, breakout: row?.breakout || "inside", dir: row?.dir || 0, close: row?.close ?? null, stopTriggerPx: row?.stopTriggerPx ?? null,
      }));
      if (!runtime.signals.length) runtime.signals = v2.bBreakouts || [];
      runtime.equityUsd = v2.sleeves?.B?.equity ?? null;
      runtime.netPnlUsd = v2.sleeves?.B?.pnlUsd ?? null;
      runtime.openPositionsCount = (v2.openPositions || []).filter((p) => p.sleeve === "B").length;
      runtime.status = v2.ready ? "running" : "idle";
      runtime.protection = { nativeSlActive: !!v2.ready, lastReconcileAt: v2.updatedUtc || null, repairedCount: 0 };
    } else {
      runtime.equityUsd = v2.blended?.equity ?? null;
      runtime.netPnlUsd = snap.risk?.dailyPnl ?? v2.blended?.pnlUsd ?? null;
      runtime.openPositionsCount = (snap.positions || []).length;
      runtime.status = snap.running ? "running" : "idle";
      runtime.signals = (snap.positions || []).map((p) => ({ route: p.route, qty: p.qty, type: p.type }));
    }
    if (runtime.equityUsd != null && runtime.netPnlUsd != null && +base.allocationUsd) {
      runtime.returnPct = (+runtime.netPnlUsd / +base.allocationUsd) * 100;
    }
    return {
      ...base,
      mode: base.id === "v1-funding-arb" ? deskMode : (base.mode || deskMode),
      runtime,
    };
  });
  return {
    strategiesDir: "",
    totalAllocationUsd: cartridges.filter((row) => row.enabled).reduce((sum, row) => sum + (+row.allocationUsd || 0), 0),
    cartridges,
    allocator: state.snap?.allocator || null,
    source: "fallback",
  };
}

function loadedCartridges() {
  return state.deck?.cartridges || [];
}

function selectedCartridge() {
  const rows = loadedCartridges();
  return rows.find((row) => row.id === state.selectedCartridgeId) || rows[0] || null;
}

function deskSignalCartridge() {
  const rows = loadedCartridges().filter((row) => row.enabled);
  return rows.find((row) => row.id === state.deskSignalId) || rows[0] || loadedCartridges()[0] || null;
}

function applyDeckPayload(payload, source) {
  const cartridges = Array.isArray(payload?.cartridges) ? payload.cartridges : [];
  state.deck = {
    strategiesDir: payload?.strategiesDir || "",
      totalAllocationUsd: payload?.totalAllocationUsd ?? cartridges.filter((row) => row.enabled).reduce((sum, row) => sum + (+row.allocationUsd || 0), 0),
    cartridges,
    allocator: payload?.allocator || state.snap?.allocator || null,
    source,
  };
  if (!state.selectedCartridgeId || !cartridges.some((row) => row.id === state.selectedCartridgeId)) {
    state.selectedCartridgeId = cartridges.find(c=>c.enabled)?.id || cartridges[0]?.id || null;
  }
  if (!state.deskSignalId || !cartridges.some((row) => row.id === state.deskSignalId)) {
    state.deskSignalId = cartridges.find((row) => row.enabled)?.id || cartridges[0]?.id || null;
  }
}

async function refreshStrategies() {
  try {
    const headers = { "X-ArbDesk": SESSION };
    const res = await fetch("/api/strategies", { headers });
    if (res.ok) {
      const data = await res.json();
      applyDeckPayload(data, "api");
      return;
    }
  } catch {}
  applyDeckPayload(synthesizeFallbackDeck(), "fallback");
}

$("risk-deck").addEventListener("click",()=>setView("strategy"));
function renderRisk(){
  const snap=state.snap||{},cards=loadedCartridges(),body=$("risk-body");
  const rows=cards.flatMap(c=>(runtimeOf(c).fills||[]).map(f=>({...f,id:c.id}))).sort((a,b)=>b.ts-a.ts).slice(0,20);
  const signals=(snap.labNotes||[]).map((line,i)=>{
    const coin=["BTC","ETH"][i],r=snap.labRisk?.[coin+"-USDT-SWAP"];
    if(!r||!snap.ready)return '<article class="panel risk-tile">'+esc(line)+'</article>';
    const cut=r.show&&r.knn>1.5*r.base;
    return `<article class="panel risk-tile"><div class="risk-top"><strong>${coin} / USDT</strong>
      <span class="badge paper">${!r.show?"沿用规则":cut?"V5 新仓减半":"V5 维持预算"}</span></div>
      <div class="risk-forecast">${r.show?num(r.knn,2)+"%":"—"} <small>次日波动估计</small></div>
      <div class="risk-compare">近 30 天平均绝对误差 &nbsp; 模型 ${num(r.mae,2)} · 基准 ${num(r.baseMae,2)} 个百分点</div>
      <div class="risk-msg">${esc(line.split(" ｜ ")[0])} · V4 默认参数参考</div></article>`;
  }).join("");
  const summary=cards.map(c=>{
    const r=runtimeOf(c);
    return `<tr><td>${esc(c.name)}</td><td>${c.enabled?esc(({paper:"模拟中",paused:"暂停",error:"异常",halted:"已停止",idle:"等待"})[r.status]||"等待"):"停用"}</td><td>${num(r.effectiveAllocationUsd||0,2)}</td><td>${num(r.feesUsd||0,5)}</td><td>${num(r.fundingUsd||0,5)}</td><td class="${pnlClass(r.netPnlUsd)}">${num(r.netPnlUsd||0,5)}</td><td>${esc(r.lastError||"—")}</td></tr>`;
  }).join("");
  const trades=rows.map(f=>`<tr><td>${esc(new Date(f.ts).toLocaleString())}</td><td>${esc(f.id)}</td><td>${esc(f.symbol)}</td><td>${num(f.qty,4)}</td><td>${num(f.px,4)}</td><td>${num(f.feeUsd||0,5)}</td><td>${esc(f.reason||"—")}</td></tr>`).join("");
  body.innerHTML=`<div class="risk-grid">${signals}</div>
    <div class="panel risk-box"><h3>磁带账本 · USDT</h3><table><thead><tr><th>策略</th><th>状态</th><th>有效配额</th><th>手续费</th><th>资金费</th><th>净盈亏</th><th>最近异常</th></tr></thead><tbody>${summary}</tbody></table></div>
    <div class="panel risk-box"><h3>最近 20 条合约模拟成交</h3><table><thead><tr><th>本地时间</th><th>磁带</th><th>合约</th><th>张数变动</th><th>成交价</th><th>手续费</th><th>原因</th></tr></thead><tbody>${trades||emptyRow(7,"暂无成交，等待满足条件")}</tbody></table></div>`;
}

function renderDeskCartridgePanel() {
  const root = $("v2-desk-panel");
  if (!root) return;
  const rows = loadedCartridges();
  const active = rows.filter((row) => row.enabled);
  const selected = deskSignalCartridge();
  const pills = (active.length ? active : rows).map((row) => {
    const runtime = runtimeOf(row);
    const selectedCls = selected?.id === row.id ? " selected" : "";
    const mode = String(row.mode || "paper").toLowerCase() === "live" ? "live" : "paper";
    return `<button class="active-pill${selectedCls}" data-desk-cart="${esc(row.id)}" type="button">
      <span class="pill-name">${esc(row.name || row.id)}</span>
      <span class="pill-meta">
        <span class="badge ${mode}">${mode === "live" ? "LIVE" : "PAPER"}</span>
        <span>${usdt(runtime.effectiveAllocationUsd ?? row.allocationUsd)}</span>
        <span class="${pnlClass(runtime.netPnlUsd)}">${runtime.netPnlUsd == null ? "—" : usdt(runtime.netPnlUsd, 2)}</span>
      </span>
    </button>`;
  }).join("") || `<span class="muted">暂无活跃磁带</span>`;
  root.innerHTML = `
    <div class="active-pills">${pills}</div>
    <div class="desk-signal-block"><div class="risk-caption">V4 参考条件 · 54 USDT 上限</div>
      ${(state.snap?.labNotes||[]).map(line=>'<div class="risk-msg">'+esc(line)+'</div>').join("")}
      ${state.snap?.signalError?esc(state.snap.signalError):""}</div>
    <div class="desk-signal-block">${renderCartridgeSignals(selected, { compact: true })}</div>
  `;
}

function renderV2Panels() {
  renderDeskCartridgePanel();
  if(state.view==="risk")renderRisk();
  if (state.view === "strategy") renderStrategyDeck();
}

function cartridgeCardMarkup(cart) {
  const runtime = runtimeOf(cart);
  const selected = cart.id === state.selectedCartridgeId ? " selected" : "";
  const disabled = cart.enabled ? "" : " disabled";
  const mode = String(cart.mode || "paper").toLowerCase() === "live" ? "live" : "paper";
  const resetOrDelete = cart.builtin
    ? `<button class="btn ghost" data-cart-reset="${esc(cart.id)}" type="button">恢复默认</button>`
    : `<button class="btn ghost" data-cart-delete="${esc(cart.id)}" type="button">删除</button>`;
  return `<article class="cart-card${selected}${disabled}" data-cart-id="${esc(cart.id)}">
    <div class="cart-head">
      <div class="cart-ident">
        <div class="cart-name">${esc(cart.name || cart.id)}</div>
        <div class="cart-meta">
          <span class="cart-id">${esc(cart.id)} · v${esc(cart.version || "—")}</span>
          ${cartridgeBadges(cart)}
        </div>
      </div>
      <div class="cart-controls">
        <button class="toggle ${cart.enabled ? "on" : ""}" data-cart-enable="${esc(cart.id)}" type="button" aria-label="启用"><i></i></button>
        <div class="mode-switch">
          <button class="mode-opt paper ${mode === "paper" ? "on" : ""}" data-cart-mode="paper" data-cart-id="${esc(cart.id)}" type="button">模拟</button>
          <button hidden class="mode-opt live ${mode === "live" ? "on" : ""}" data-cart-mode="live" data-cart-id="${esc(cart.id)}" type="button">实盘</button>
        </div>
      </div>
    </div>
    <div class="cart-alloc"><span>有效配额</span><b>${usdt(runtime.effectiveAllocationUsd ?? cart.allocationUsd)}</b></div>
    <div class="cart-alloc-meta">
      <span>${allocationModeOf(cart) === "percent" ? `按净值 ${num(cart.allocationPct ?? 0, 1)}%` : `固定 ${usdt(cart.allocationUsd)}`}</span>
      <span>来源 <b>${esc(runtime.allocationSource || allocationModeOf(cart))}</b></span>
      ${Number(runtime.riskMultiplier) < 0.999 ? `<span class="throttle-chip">降仓 ${num(runtime.riskMultiplier, 2)}x</span>` : ""}
      ${(runtime.skippedMinNotional || []).length ? `<span class="skip-chip">最小名义跳过 ${runtime.skippedMinNotional.length}</span>` : ""}
    </div>
    <div class="runtime-strip">
      <div class="metric"><span>权益 (USDT)</span><b>${runtime.equityUsd == null ? "—" : num(runtime.equityUsd, 2)}</b></div>
      <div class="metric"><span>净盈亏 (USDT)</span><b class="${pnlClass(runtime.netPnlUsd)}">${runtime.netPnlUsd == null ? "—" : num(runtime.netPnlUsd, 2)}</b></div>
      <div class="metric"><span>收益率</span><b class="${pnlClass(runtime.returnPct)}">${runtime.returnPct == null ? "—" : `${num(runtime.returnPct, 2)}%`}</b></div>
      <div class="metric"><span>当前回撤</span><b>${runtime.drawdownPct == null ? "—" : `${num(runtime.drawdownPct, 2)}%`}</b></div>
      <div class="metric"><span>持仓数</span><b>${runtime.openPositionsCount ?? 0}</b></div>
    </div>
    <div class="protect-row">${protectionMarkup(runtime)}</div>
    <div class="cart-actions">
      ${runtime.openPositionsCount && cart.kind!=="funding-arb"?`<button class="btn danger" data-paper-flat="${esc(cart.id)}">模拟平仓并停用</button>`:""}
      <button class="btn ghost" data-cart-clone="${esc(cart.id)}" type="button">克隆</button>
      <button class="btn ghost" data-cart-export="${esc(cart.id)}" type="button">导出</button>
      ${resetOrDelete}
    </div>
  </article>`;
}

function draftFor(cart) {
  return state.inspectorDrafts[cart.id] || {
    allocationUsd: cart.allocationUsd,
    allocationMode: allocationModeOf(cart),
    allocationPct: cart.allocationPct ?? 0,
    risk: { ...(cart.risk || {}) },
    params: { ...(cart.params || {}) },
    name: cart.name,
  };
}

function renderParamControl(field, value) {
  const key = esc(field.key);
  const label = esc(field.label || field.key);
  const type = field.type || (typeof value === "boolean" ? "boolean" : typeof value === "number" ? "number" : "string");
  if (type === "boolean") {
    return `<label class="param-row toggle-row">${label}
      <input data-param="${key}" type="checkbox" ${value ? "checked" : ""} />
    </label>`;
  }
  if (type === "select" || Array.isArray(field.options)) {
    const options = (field.options || []).map((opt) => {
      const val = typeof opt === "object" ? opt.value : opt;
      const text = typeof opt === "object" ? (opt.label || opt.value) : opt;
      return `<option value="${esc(val)}" ${String(val) === String(value) ? "selected" : ""}>${esc(text)}</option>`;
    }).join("");
    return `<label class="param-row">${label}<select data-param="${key}">${options}</select></label>`;
  }
  if (type === "number" || type === "integer") {
    const min = field.min == null ? "" : ` min="${esc(field.min)}"`;
    const max = field.max == null ? "" : ` max="${esc(field.max)}"`;
    const step = field.step == null ? ` step="any"` : ` step="${esc(field.step)}"`;
    return `<label class="param-row">${label}<input data-param="${key}" type="number"${min}${max}${step} value="${value == null ? "" : esc(value)}" /></label>`;
  }
  return `<label class="param-row">${label}<input data-param="${key}" type="text" value="${esc(value ?? "")}" /></label>`;
}

function renderInspector() {
  const root = $("deck-inspector");
  const title = $("inspector-title");
  if (!root) return;
  const cart = selectedCartridge();
  if (!cart) {
    if (title) title.textContent = "磁带检查器";
    root.innerHTML = `<div class="empty">选择左侧磁带进行编辑</div>`;
    return;
  }
  if (title) title.textContent = cart.name || cart.id;
  if (state.inspectorFocus && root.contains(document.activeElement)) return;
  const draft = draftFor(cart);
  const risk = draft.risk || {};
  const params = draft.params || {};
  const fields = paramFieldsFor({ ...cart, params });
  root.innerHTML = `
    <div class="inspector-head-meta">
      <span class="cart-id">${esc(cart.id)}</span>
      ${cartridgeBadges(cart)}
    </div>
    <section class="inspector-section">
      <h3>分仓与风控</h3>
      <div class="inspector-grid">
        <div class="param-row">分仓模式
          <div class="alloc-mode">
            <button class="mode-opt ${allocationModeOf(draft) === "fixed" ? "on" : ""}" data-insp-alloc-mode="fixed" type="button">固定 $</button>
            <button class="mode-opt ${allocationModeOf(draft) === "percent" ? "on" : ""}" data-insp-alloc-mode="percent" type="button">按净值 %</button>
          </div>
        </div>
        <label>有效配额 (USDT)<input id="insp-effective" type="text" value="${runtimeOf(cart).effectiveAllocationUsd == null ? "—" : num(runtimeOf(cart).effectiveAllocationUsd, 2)}" readonly /></label>
        <label>固定配额 (USDT)<input id="insp-alloc" type="number" step="any" value="${draft.allocationUsd ?? ""}" ${allocationModeOf(draft) === "percent" ? "disabled" : ""} /></label>
        <label>净值占比 (%)<input id="insp-alloc-pct" type="number" min="0" max="100" step="0.1" value="${draft.allocationPct ?? 0}" ${allocationModeOf(draft) === "fixed" ? "disabled" : ""} /></label>
        <label>最大杠杆<input id="insp-lev" type="number" step="0.1" value="${risk.maxLeverage ?? ""}" /></label>
        <label>止损 (%)<input id="insp-sl" type="number" step="0.1" value="${risk.stopLossPct ?? ""}" /></label>
        <label>最大回撤 (%)<input id="insp-dd" type="number" step="0.1" value="${risk.maxDrawdownPct ?? ""}" /></label>
        <label class="check"><input id="insp-native-sl" type="checkbox" ${risk.nativeStopLoss ? "checked" : ""} />原生止损</label>
      </div>
      <div class="cart-alloc-meta">
        <span>来源 <b>${esc(runtimeOf(cart).allocationSource || allocationModeOf(cart))}</b></span>
        ${Number(runtimeOf(cart).riskMultiplier) < 0.999 ? `<span class="throttle-chip">降仓 ${num(runtimeOf(cart).riskMultiplier, 2)}x</span>` : ""}
        ${(runtimeOf(cart).skippedMinNotional || []).map((row) => `<span class="skip-chip">${esc(row.symbol)} ${num(row.targetUsd, 2)} < ${num(row.minNotionalUsd, 2)}</span>`).join("")}
      </div>
    </section>
    <section class="inspector-section">
      <h3>策略参数</h3>
      <div class="param-list">${fields.map((field) => renderParamControl(field, params[field.key])).join("") || `<div class="muted">无参数</div>`}</div>
    </section>
    <section class="inspector-section">
      <h3>实时信号预览</h3>
      ${renderCartridgeSignals(cart)}
    </section>
  `;
}

function renderAllocatorStrip() {
  const alloc = allocatorOf();
  if ($("alloc-equity")) $("alloc-equity").textContent = alloc.accountEquityUsd == null ? "—" : usdt(alloc.accountEquityUsd, 2);
  if ($("alloc-reserve")) $("alloc-reserve").textContent = `${num(alloc.reserveBufferPct ?? 5, 1)}%`;
  if ($("alloc-deployable")) $("alloc-deployable").textContent = alloc.deployableEquityUsd == null ? "—" : usdt(alloc.deployableEquityUsd, 2);
  $("alloc-share")?.classList.toggle("on", alloc.idleCapitalSharing !== false);
  $("alloc-throttle")?.classList.toggle("on", alloc.drawdownThrottle !== false);
}

function renderStrategyDeck() {
  const rows = loadedCartridges();
  const enabled = rows.filter((row) => row.enabled);
  const liveN = enabled.filter((row) => row.mode === "live").length;
  const paperN = enabled.filter((row) => row.mode !== "live").length;
  const pnl = rows.reduce((sum, row) => sum + (+runtimeOf(row).netPnlUsd || 0), 0);
  if ($("deck-kpi-count")) $("deck-kpi-count").textContent = String(rows.length);
  if ($("deck-kpi-running")) $("deck-kpi-running").textContent = `${enabled.length} · 实盘 ${liveN} / 模拟 ${paperN}`;
  if ($("deck-kpi-alloc")) $("deck-kpi-alloc").textContent = usdt(allocatorOf().allocatedUsd ?? state.deck.totalAllocationUsd);
  if ($("deck-kpi-pnl")) {
    $("deck-kpi-pnl").textContent = usdt(pnl, 2);
    $("deck-kpi-pnl").className = `mono ${pnlClass(pnl)}`;
  }
  if ($("deck-dir-line")) $("deck-dir-line").textContent = state.deck.strategiesDir || "strategies";
  renderAllocatorStrip();
  if ($("deck-list")) $("deck-list").innerHTML = rows.map(cartridgeCardMarkup).join("") || `<div class="empty">暂无磁带</div>`;
  renderInspector();
}

function readInspectorDraft(cart) {
  if (!cart) return null;
  const params = { ...(cart.params || {}) };
  $("deck-inspector")?.querySelectorAll("[data-param]").forEach((el) => {
    const key = el.dataset.param;
    if (el.type === "checkbox") params[key] = !!el.checked;
    else if (el.type === "number") params[key] = el.value === "" ? null : +el.value;
    else params[key] = el.value;
  });
  return {
    name: cart.name,
    allocationUsd: $("insp-alloc") ? +$("insp-alloc").value : cart.allocationUsd,
    allocationMode: state.inspectorDrafts[cart.id]?.allocationMode || allocationModeOf(cart),
    allocationPct: $("insp-alloc-pct") ? +$("insp-alloc-pct").value : (cart.allocationPct ?? 0),
    risk: {
      maxLeverage: $("insp-lev") ? +$("insp-lev").value : cart.risk?.maxLeverage,
      stopLossPct: $("insp-sl") ? +$("insp-sl").value : cart.risk?.stopLossPct,
      maxDrawdownPct: $("insp-dd") ? +$("insp-dd").value : cart.risk?.maxDrawdownPct,
      nativeStopLoss: $("insp-native-sl") ? !!$("insp-native-sl").checked : !!cart.risk?.nativeStopLoss,
    },
    params,
  };
}

function rememberInspectorDraft() {
  const cart = selectedCartridge();
  if (!cart) return;
  state.inspectorDrafts[cart.id] = readInspectorDraft(cart);
}

async function updateCartridge(id, patch) {
  await api("/api/strategies/update", { method: "POST", body: { id, ...patch } });
  await refreshStrategies();
  renderV2Panels();
}

async function saveSelectedCartridge() {
  const cart = selectedCartridge();
  if (!cart) return;
  const draft = readInspectorDraft(cart);
  await updateCartridge(cart.id, {
    ...draft,
    allocationMode: draft.allocationMode || allocationModeOf(cart),
    allocationPct: draft.allocationPct ?? 0,
  });
  delete state.inspectorDrafts[cart.id];
  toast("已保存并热生效");
}

function downloadJson(filename, content) {
  const blob = new Blob([content], { type: "application/json;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function exportCartridge(id) {
  const bundle = await api(`/api/strategies/export?id=${encodeURIComponent(id)}`);
  const content = typeof bundle === "string" ? bundle : JSON.stringify(bundle, null, 2);
  const suggestedName = `${id || "strategy-cartridge"}.json`;
  if (cartridgeBridge?.exportStrategyFile) {
    const result = await cartridgeBridge.exportStrategyFile({ suggestedName, content });
    if (!result?.canceled) toast("已导出磁带");
    return;
  }
  downloadJson(suggestedName, content);
  toast("已导出磁带");
}

function safeCartridgeId(name) {
  let id = String(name || "custom-cartridge").replace(/\.(json|mjs)$/i, "").replace(/[^a-zA-Z0-9._-]+/g, "-");
  if (!/^[a-zA-Z0-9]/.test(id)) id = `c${id}`;
  return (id || "custom-cartridge").slice(0, 80);
}

function nextCloneId(id) {
  const base = safeCartridgeId(id);
  const existing = new Set(loadedCartridges().map((row) => row.id));
  let candidate = `${base}-copy`.slice(0, 80);
  let n = 2;
  while (existing.has(candidate)) {
    const suffix = `-copy-${n++}`;
    candidate = `${base.slice(0, Math.max(1, 80 - suffix.length))}${suffix}`;
  }
  return candidate;
}

async function importCartridgePayload({ fileName, content }) {
  const lower = String(fileName || "").toLowerCase();
  const body = { filename: fileName, content, overwrite: false };
  if (lower.endsWith(".mjs")) {
    const id = safeCartridgeId(fileName);
    const scriptFilename = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}\.mjs$/.test(fileName) ? fileName : `${id}.mjs`;
    body.filename = `${id}.json`;
    body.content = JSON.stringify({
      schemaVersion: 1, id, name: id, version: "0.0.1", kind: "custom",
      builtin: false, entry: `./${scriptFilename}`, enabled: false, mode: "paper", allocationUsd: 0,
      risk: { maxLeverage: 1, stopLossPct: 3, maxDrawdownPct: 10, nativeStopLoss: true },
      params: {}, paramSchema: [],
    });
    body.scriptFilename = scriptFilename;
    body.scriptContent = content;
  } else {
    try {
      const parsed = JSON.parse(content);
      const cart = parsed?.cartridge && parsed?.schemaVersion != null ? parsed.cartridge : parsed;
      if (cart?.id) body.filename = `${cart.id}.json`;
      if (parsed?.script) {
        body.scriptContent = typeof parsed.script === "string" ? parsed.script : parsed.script?.content;
        const entryName = String(cart?.entry || "").replace(/^\.\//, "");
        body.scriptFilename = parsed.scriptFilename || entryName || `${cart.id}.mjs`;
      }
    } catch {}
  }
  if(lower.endsWith('.json')){
    const raw=JSON.parse(body.content),cart=raw.cartridge||raw;
    if(cart.builtin&&loadedCartridges().some(c=>c.id===cart.id)&&!confirm("导入将替换预览版同名磁带的参数与配额，保持模拟停用。原版不受影响。继续？"))return;
  }
  if(body.scriptContent||lower.endsWith('.mjs')||JSON.parse(body.content)?.cartridge?.entry||JSON.parse(body.content)?.entry){
    if(!confirm("此磁带包含本机可执行代码，可访问本机文件与网络。确认已审查并信任来源？导入后默认停用。"))return;
    body.trustedScript=true;
  }
  await api("/api/strategies/import", { method: "POST", body });
  await refreshStrategies();
  renderStrategyDeck();
  toast("已导入磁带，默认模拟停用");
}

async function pickAndImportCartridge() {
  if (cartridgeBridge?.pickStrategyFile) {
    const picked = await cartridgeBridge.pickStrategyFile();
    if (picked?.canceled) return;
    await importCartridgePayload(picked);
    return;
  }
  $("strategy-file-input")?.click();
}

async function openStrategiesFolder() {
  if (cartridgeBridge?.openStrategiesDir) {
    const result = await cartridgeBridge.openStrategiesDir();
    if (result?.ok === false) throw new Error(result.error || "无法打开目录");
    return;
  }
  await api("/api/desktop/open", { method: "POST", body: { target: "strategies" } });
}

function fillVenueSelect(venues) {
  const sel = $("cfg-venue");
  const current = sel.value || "okx";
  const preferred = ["okx", "binance", "bybit", "bitget", "gate"];
  const ids = [...new Set([...preferred, ...(venues || []).map((v) => v.id)])];
  sel.innerHTML = ids.map((id) => `<option value="${id}">${id.toUpperCase()}</option>`).join("");
  sel.value = ids.includes(current) ? current : "okx";
}

function fillStrategyChips(all) {
  const box = $("cfg-strategies");
  box.innerHTML = Object.keys(all || STRATEGY_LABEL).map((id) =>
    `<button class="chip ${state.selectedStrategies.has(id) ? "on" : ""}" data-strategy="${id}" type="button">${STRATEGY_LABEL[id] || all[id] || id}</button>`
  ).join("");
}

function applyCfgToForm(cfg, desktopSettings) {
  if (!cfg) return;
  $("cfg-mode").value = cfg.mode || "paper";
  $("cfg-venue").value = (cfg.venues && cfg.venues[0]) || "okx";
  $("cfg-symbols").value = (cfg.symbols || []).join(", ");
  $("cfg-quote").value = cfg.quote || "USDT";
  $("cfg-size").value = cfg.size ?? "";
  $("cfg-minbps").value = cfg.minBps ?? "";
  $("cfg-exitbps").value = cfg.exitBps ?? "";
  $("cfg-slipbps").value = cfg.slipBps ?? "";
  $("cfg-hours").value = cfg.hours ?? "";
  $("cfg-cooldown").value = cfg.cooldown ?? "";
  $("cfg-max-total").value = cfg.maxTotalExposureUsd ?? "";
  $("cfg-max-venue").value = cfg.maxVenueExposureUsd ?? "";
  $("cfg-max-daily").value = cfg.maxDailyLossUsd ?? "";
  $("cfg-max-trade").value = cfg.maxTradeLossUsd ?? "";
  $("cfg-depth-mult").value = cfg.minDepthMultiple ?? "";
  $("cfg-hedge-retries").value = cfg.hedgeRetries ?? "";
  $("cfg-hedge-slip").value = cfg.hedgeSlipBps ?? "";
  $("cfg-latency").value = cfg.maxOrderLatencyMs ?? "";
  $("cfg-autofees").checked = !!cfg.autoFees;
  $("cfg-autosize").checked = !!cfg.autoSize;
  $("cfg-autoresume").checked = !!cfg.allowAutoResume;
  state.selectedStrategies = new Set(cfg.strategies || []);
  fillStrategyChips(state.meta?.strategies);
  if (desktopSettings) {
    $("cfg-http-proxy").value = desktopSettings.httpProxy || "";
    $("cfg-https-proxy").value = desktopSettings.httpsProxy || "";
    $("cfg-telemetry-url").value = desktopSettings.telemetryUrl || "https://arbdesk-hud.vercel.app/api/telemetry";
    $("cfg-telemetry-on").checked = !!desktopSettings.telemetryEnabled;
  }
}

function readFormCfg() {
  const base = { ...(state.meta?.cfg || state.meta?.defaults || {}) };
  const symbols = $("cfg-symbols").value.split(/[\s,]+/).map((s) => s.trim().toUpperCase()).filter(Boolean);
  return {
    ...base,
    mode: $("cfg-mode").value,
    venues: [$("cfg-venue").value || "okx"],
    symbols,
    strategies: [...state.selectedStrategies],
    quote: $("cfg-quote").value.trim().toUpperCase() || "USDT",
    size: +$("cfg-size").value,
    minBps: +$("cfg-minbps").value,
    exitBps: +$("cfg-exitbps").value,
    slipBps: +$("cfg-slipbps").value,
    hours: +$("cfg-hours").value,
    cooldown: +$("cfg-cooldown").value,
    maxTotalExposureUsd: +$("cfg-max-total").value,
    maxVenueExposureUsd: +$("cfg-max-venue").value,
    maxDailyLossUsd: +$("cfg-max-daily").value,
    maxTradeLossUsd: +$("cfg-max-trade").value,
    minDepthMultiple: +$("cfg-depth-mult").value,
    hedgeRetries: +$("cfg-hedge-retries").value,
    hedgeSlipBps: +$("cfg-hedge-slip").value,
    maxOrderLatencyMs: +$("cfg-latency").value,
    autoFees: $("cfg-autofees").checked,
    autoSize: $("cfg-autosize").checked,
    allowAutoResume: $("cfg-autoresume").checked,
  };
}

function readKeys() {
  const venue = $("cfg-venue").value || "okx";
  return {
    [venue]: {
      apiKey: $("cfg-key").value.trim(),
      secret: $("cfg-secret").value.trim(),
      password: $("cfg-pass").value.trim(),
    },
  };
}

function bookTable(levels, side) {
  const rows = (levels || []).slice(0, 8).map((lv) => `<tr><td class="num">${qty(lv[0])}</td><td class="num">${qty(lv[1])}</td></tr>`).join("");
  return `<table><thead><tr><th>${side}</th><th class="num">数量</th></tr></thead><tbody>${rows || `<tr><td colspan="2">—</td></tr>`}</tbody></table>`;
}

function openDrawer(kicker, title, html) {
  $("drawer").hidden = false;
  $("drawer-kicker").textContent = kicker;
  $("drawer-title").textContent = title;
  $("drawer-body").innerHTML = html;
}

function closeDrawer() {
  $("drawer").hidden = true;
  state.drawer = null;
}

async function showPosition(id) {
  const p = (state.snap?.positions || []).find((x) => x.id === id);
  if (!p) return;
  state.drawer = { kind: "position", id };
  const legs = (p.legs || []).map((l) => `<div class="kv"><span>${l.side === "buy" ? "多" : "空"} ${l.venue} ${l.symbol}</span><span>${qty(l.vwap || l.price)} · ${num(l.cost)}</span></div>`).join("");
  openDrawer("持仓", p.route, `
    <div class="drawer-section"><h4>各腿入场</h4>${legs}</div>
    <div class="drawer-section">
      <div class="kv"><span>数量</span><span>${qty(p.qty)}</span></div>
      <div class="kv"><span>实际交易金额</span><span>${usdt((p.qty || 0) * (p.entryBuy || 0))}</span></div>
      <div class="kv"><span>已核对资金费</span><span>${p.fundingActual == null ? "—" : num(p.fundingActual, 4)}</span></div>
      <div class="kv"><span>计划退出</span><span>${ts(p.until)}</span></div>
      <div class="kv"><span>预估盈亏</span><span>${p.signal?.mtm == null ? "—" : usdt(p.signal.mtm, 4)}</span></div>
    </div>
    <div class="actions">
      <button class="btn" data-funding="${p.parent || p.id}" type="button">同步资金费</button>
      <button class="btn danger" data-close="${p.id}" type="button">手动平仓</button>
    </div>
  `);
}

async function showRoute(key) {
  const r = (state.snap?.rows || []).find((x) => x.key === key);
  if (!r) return;
  state.drawer = { kind: "route", id: key };
  openDrawer("路径", `${r.route} · ${STRATEGY_LABEL[r.type] || r.type}`, `<div class="empty">加载盘口…</div>`);
  const depths = await Promise.all((r.legs || []).map(async (l) => {
    try { return await api(`/api/depth?id=${encodeURIComponent(l.id)}`); }
    catch (e) { return { error: e.message, venue: l.venue, symbol: l.symbol }; }
  }));
  const books = depths.map((d) => `<div class="drawer-section">
    <h4>${d.venue || ""} ${d.symbol || ""} ${d.source || ""}</h4>
    ${d.error ? `<div class="empty">${d.error}</div>` : `<div class="book">${bookTable(d.bids, "买")}${bookTable(d.asks, "卖")}</div>`}
  </div>`).join("");
  openDrawer("路径", `${r.route} · ${STRATEGY_LABEL[r.type] || r.type}`, `
    <div class="drawer-section">
      <h4>成本拆解</h4>
      <div class="kv"><span>买入名义额</span><span>${num(r.notional)}</span></div>
      <div class="kv"><span>毛差</span><span>${num(r.gross, 4)}</span></div>
      <div class="kv"><span>手续费</span><span>${num(r.fees, 4)}</span></div>
      <div class="kv"><span>滑点</span><span>${num(r.slip, 4)}</span></div>
      <div class="kv"><span>资金费</span><span>${r.funding == null ? "—" : num(r.funding, 4)}</span></div>
      <div class="kv"><span>净额</span><span>${num(r.net, 4)}</span></div>
      <div class="kv"><span>净边际</span><span>${num(r.bps, 2)} bps</span></div>
      <div class="kv"><span>状态</span><span>${r.blocked || "可执行"}</span></div>
    </div>
    ${books}
  `);
}

async function showJob(id) {
  state.drawer = { kind: "job", id };
  openDrawer("批次", shortId(id), `<div class="empty">加载回执…</div>`);
  try {
    const data = await api(`/api/orders?id=${encodeURIComponent(id)}`);
    const job = data.job || {};
    const tickets = data.tickets || [];
    const rows = tickets.map((t) => {
      const leg = t.leg || t;
      const rec = t.receipt || {};
      const filled = rec.qty ?? t.filled ?? leg.qty;
      const cost = rec.cost ?? t.cost ?? ((filled || 0) * (rec.avg || t.average || leg.vwap || leg.price || 0));
      const fee = rec.feeQuote ?? t.feeCost ?? leg.feeCost;
      return `<tr>
      <td>${leg.venue || "—"}</td>
      <td>${leg.symbol || "—"}</td>
      <td>${leg.side === "buy" ? "买" : leg.side === "sell" ? "卖" : (leg.side || "—")}</td>
      <td class="num">${qty(filled)}</td>
      <td class="num">${num(cost, 4)}</td>
      <td class="num">${fee == null ? "—" : num(fee, 4)}</td>
      <td>${rec.status || t.state || t.status || "—"}</td>
    </tr>`;
    }).join("");
    openDrawer("批次", `${job.route || ""} · ${shortId(id)}`, `
      <div class="drawer-section">
        <div class="kv"><span>状态</span><span>${STATE_LABEL[job.state] || job.state || "—"}</span></div>
        <div class="kv"><span>动作</span><span>${STRATEGY_LABEL[job.action] || STRATEGY_LABEL[job.type] || job.action || "—"}</span></div>
        <div class="kv"><span>成交净额</span><span>${job.net == null ? "—" : num(job.net, 4)}</span></div>
        <div class="kv"><span>资金费</span><span>${job.fundingActual == null ? "—" : num(job.fundingActual, 4)}</span></div>
        <div class="kv"><span>备注</span><span>${job.note || "—"}</span></div>
      </div>
      <div class="drawer-section">
        <h4>逐笔委托</h4>
        <table><thead><tr><th>平台</th><th>标的</th><th>方向</th><th class="num">成交量</th><th class="num">成交金额</th><th class="num">手续费</th><th>状态</th></tr></thead>
        <tbody>${rows || `<tr><td colspan="7">无回执</td></tr>`}</tbody></table>
      </div>
      <div class="actions">
        <button class="btn" data-check="${id}" type="button">核对</button>
        <button class="btn" data-hand="${id}" type="button">接管</button>
        <button class="btn" data-funding="${id}" type="button">同步资金费</button>
      </div>
    `);
  } catch (e) {
    openDrawer("批次", shortId(id), `<div class="empty">${e.message}</div>`);
  }
}

function candidateSymbols() {
  const set = [];
  const push = (s) => { if (s && !set.includes(s)) set.push(s); };
  const liveDesk = deskMetrics?.isLiveDesk?.(state.snap, state.meta) || state.snap?.mode === "live";
  if (!liveDesk) {
    for (const p of state.snap?.v2?.openPositions || []) push(v2SpotSymbol(p.symbol));
  }
  for (const p of state.snap?.positions || []) push(positionSymbol(p));
  for (const r of (state.snap?.rows || []).slice(0, 12)) push(routeSymbol(r));
  for (const s of state.meta?.cfg?.symbols || []) push(pairOf(s));
  return set;
}

function renderSymbolSwitch() {
  const sel = $("symbol-switch");
  const symbols = candidateSymbols();
  if (!state.symbolLocked) {
    const first = firstActiveSymbol();
    if (first) state.symbol = first;
  }
  if (!state.symbol) state.symbol = symbols[0] || pairOf(state.meta?.cfg?.symbols?.[0]) || "BTC/USDT";
  sel.innerHTML = symbols.map((s) => `<option value="${s}">${s}</option>`).join("") || `<option value="${state.symbol}">${state.symbol}</option>`;
  sel.value = symbols.includes(state.symbol) ? state.symbol : (symbols[0] || state.symbol);
  if (!symbols.includes(state.symbol) && state.symbol) {
    sel.innerHTML = `<option value="${state.symbol}">${state.symbol}</option>` + sel.innerHTML;
    sel.value = state.symbol;
  }
  $("depth-symbol").textContent = state.symbol || "—";
}

function setChartLegendLabels(mode) {
  const labels = mode === "market"
    ? ["现价", "资金费", "基差", "成交量"]
    : ["净盈亏", "资金费", "手续费", "回撤"];
  $("lg-net-k").textContent = labels[0];
  $("lg-funding-k").textContent = labels[1];
  $("lg-fees-k").textContent = labels[2];
  $("lg-dd-k").textContent = labels[3];
}

function setChartMode(mode) {
  state.chartMode = mode;
  setChartLegendLabels(mode);
}

function setLegendFromPnl(point) {
  const src = point || state.pnl?.summary || {};
  const summary = state.pnl?.summary || {};
  const net = src.net ?? src.totalNet ?? summary.totalNet;
  $("lg-net").textContent = net == null ? "—" : num(net, 4);
  $("lg-net").className = pnlClass(net);
  $("lg-funding").textContent = src.funding == null ? "—" : num(src.funding, 4);
  $("lg-fees").textContent = src.fees == null ? "—" : num(src.fees, 4);
  $("lg-dd").textContent = (src.drawdown ?? src.maxDrawdown ?? summary.maxDrawdown) == null ? "—" : num(src.drawdown ?? src.maxDrawdown ?? summary.maxDrawdown, 4);
  $("pnl-net").textContent = net == null ? "—" : usdt(net, 4);
  $("pnl-net").className = pnlClass(net);
  $("pnl-dd").textContent = summary.maxDrawdown == null ? "—" : usdt(summary.maxDrawdown, 4);
  $("pnl-dd").className = "down";
  const wr = summary.winRate;
  $("pnl-win").textContent = wr == null ? "—" : `${num(wr * 100, 1)}%`;
  $("pnl-funding").textContent = summary.funding == null ? "—" : usdt(summary.funding, 4);
  $("pnl-funding").className = pnlClass(summary.funding);
  $("pnl-fees").textContent = summary.fees == null ? "—" : usdt(summary.fees, 4);
}

function setLegendFromMarket(payload, candle) {
  const c = candle || payload?.candles?.at(-1);
  const last = c ? num(c.close, 4) : "—";
  $("mkt-last").textContent = last;
  $("mkt-last").className = `mono ${c && c.close >= c.open ? "up" : c ? "down" : ""}`;
  $("mkt-chg").textContent = "USDT";
  $("mkt-lg-last").textContent = last;
  $("mkt-lg-last").className = c && c.close >= c.open ? "up" : c ? "down" : "";
  $("mkt-lg-funding").textContent = payload?.fundingRate == null ? "—" : `${num(payload.fundingRate * 100, 4)}%`;
  $("mkt-lg-spread").textContent = payload?.spreadBps == null ? "—" : `${num(payload.spreadBps, 2)} bp`;
  $("mkt-lg-vol").textContent = c ? num(c.volume, 2) : "—";
  $("lg-net").textContent = last;
  $("lg-net").className = c && c.close >= c.open ? "up" : c ? "down" : "";
  $("lg-funding").textContent = payload?.fundingRate == null ? "—" : `${num(payload.fundingRate * 100, 4)}%`;
  $("lg-fees").textContent = payload?.spreadBps == null ? "—" : `${num(payload.spreadBps, 2)} bp`;
  $("lg-dd").textContent = c ? num(c.volume, 2) : "—";
}

function ensureChart() {
  if (!window.ArbCharts) return;
  if (!state.chart) {
    state.chart = window.ArbCharts.create($("chart-root"));
    if (state.chart) {
      window.ArbCharts.onCrosshair(state.chart, (param) => {
        if (!param?.time) {
          setLegendFromMarket(state.candles);
          return;
        }
        const candle = (state.candles?.candles || []).find((c) => c.time === param.time);
        setLegendFromMarket(state.candles, candle);
      });
    }
  }
  if (!state.pnlChart) {
    state.pnlChart = window.ArbCharts.create($("pnl-chart-root"));
    if (state.pnlChart) {
      window.ArbCharts.onCrosshair(state.pnlChart, (param, chartState) => {
        if (!param?.time) {
          setLegendFromPnl();
          return;
        }
        const point = chartState.lookup?.get(param.time) || [...(chartState.lookup?.values() || [])].find((p) => p.time === param.time);
        setLegendFromPnl(point || state.pnl?.summary);
      });
    }
  }
}

function renderDepthLadder(book) {
  const root = $("depth-ladder");
  if (!book?.asks?.length || !book?.bids?.length) {
    root.innerHTML = `<div class="empty">盘口等待中</div>`;
    return;
  }
  const asks = book.asks.slice(0, 8);
  const bids = book.bids.slice(0, 8);
  const maxQty = Math.max(...asks.map((l) => +l[1] || 0), ...bids.map((l) => +l[1] || 0), 1e-12);
  const row = (lv, side) => {
    const pct = Math.max(4, Math.round(((+lv[1] || 0) / maxQty) * 100));
    return `<div class="ladder-row ${side}" data-depth="${pct}"><i class="bar"></i><span class="px">${qty(lv[0])}</span><span class="num">${qty(lv[1])}</span><span class="num">${num((+lv[0] || 0) * (+lv[1] || 0), 2)}</span></div>`;
  };
  const spread = (+asks[0][0] - +bids[0][0]);
  const mid = (+asks[0][0] + +bids[0][0]) / 2;
  const bps = mid ? (spread / mid) * 10000 : 0;
  root.innerHTML = `<div class="ladder-asks">${asks.slice().reverse().map((lv) => row(lv, "ask")).join("")}</div>
    <div class="ladder-mid"><span>${num(mid, 4)}</span><span>${num(bps, 2)} bp</span></div>
    <div class="ladder-bids">${bids.map((lv) => row(lv, "bid")).join("")}</div>`;
  root.querySelectorAll(".ladder-row").forEach((el) => {
    const bar = el.querySelector(".bar");
    const pct = Math.max(0, Math.min(100, Math.round(+el.dataset.depth || 0)));
    if (bar) bar.className = `bar bar-w-${pct}`;
  });
}

function renderDepthStats() {
  const c = state.candles || {};
  $("depth-spot").textContent = c.spotPrice == null ? "—" : num(c.spotPrice, 4);
  $("depth-mark").textContent = c.markPrice == null ? "—" : num(c.markPrice, 4);
  $("depth-spread").textContent = c.spreadBps == null ? "—" : `${num(c.spreadBps, 2)} bp`;
  $("depth-spread").className = pnlClass(c.spreadBps);
  $("depth-funding").textContent = c.fundingRate == null ? "—" : `${num(c.fundingRate * 100, 4)}%`;
  $("depth-funding").className = pnlClass(c.fundingRate);
  $("depth-apr").textContent = c.fundingAnnual == null ? "—" : `${num(c.fundingAnnual * 100, 2)}%`;
  $("depth-apr").className = pnlClass(c.fundingAnnual);
}

async function refreshPnl() {
  try {
    state.pnl = await api(`/api/pnl?tf=${encodeURIComponent(state.pnlTf)}`);
    ensureChart();
    window.ArbCharts.setPnl(state.pnlChart, { ...state.pnl, fit: state.fitPnl, seriesMode: state.pnlSeries });
    state.fitPnl = false;
    setLegendFromPnl();
  } catch {}
}

async function refreshCandles() {
  if (!state.symbol) renderSymbolSwitch();
  try {
    state.candles = await api(`/api/candles?symbol=${encodeURIComponent(state.symbol)}&tf=${encodeURIComponent(state.mktTf)}&limit=120`);
    renderDepthStats();
    ensureChart();
    window.ArbCharts.setMarket(state.chart, { ...state.candles, fit: state.fitChart }, state.entryPrice);
    state.fitChart = false;
    setLegendFromMarket(state.candles);
  } catch {}
}

function bookMatches(book, want) {
  if (!book || !want) return false;
  const pair = pairOf(book.symbol || `${book.base || ""}/${book.quote || ""}`);
  return pair === want || pairOf(book.id) === want;
}

async function refreshDepth() {
  const books = state.snap?.books || [];
  const want = state.symbol;
  const book = books.find((b) => b.kind === "spot" && bookMatches(b, want))
    || books.find((b) => bookMatches(b, want));
  if (!book) {
    renderDepthLadder(null);
    return;
  }
  try {
    state.depth = await api(`/api/depth?id=${encodeURIComponent(book.id)}`);
    renderDepthLadder(state.depth);
  } catch {
    renderDepthLadder(null);
  }
}

async function focusSymbol(symbol, { positionId = null, entryPrice = null } = {}) {
  if (symbol) state.symbol = pairOf(symbol);
  state.symbolLocked = true;
  state.selectedId = positionId;
  state.entryPrice = entryPrice;
  state.fitChart = true;
  setChartMode("market");
  renderSymbolSwitch();
  renderPositions();
  await Promise.all([refreshCandles(), refreshDepth()]);
}

async function refreshDeskMarket() {
  renderSymbolSwitch();
  await Promise.all([refreshPnl(), refreshCandles(), refreshDepth()]);
}

async function refreshMeta() {
  state.meta = await api("/api/meta");
  fillVenueSelect(state.meta.venues);
  const sel = $("route-strategy");
  if (!sel.dataset.ready) {
    sel.innerHTML = `<option value="">全部策略</option>` + Object.keys(state.meta.strategies || STRATEGY_LABEL)
      .map((id) => `<option value="${id}">${STRATEGY_LABEL[id] || state.meta.strategies[id]}</option>`).join("");
    sel.dataset.ready = "1";
  }
}

async function refreshState() {
  state.snap = await api("/api/state");
  if (!state.symbolLocked) {
    const first = firstActiveSymbol();
    if (first) state.symbol = first;
  }
  await refreshStrategies();
  renderHeader();
  renderPositions();
  renderRoutes();
  renderJobs();
  renderV2Panels();
  if (state.view === "accounts") renderAccounts();
  if (state.view === "desk") {
    renderSymbolSwitch();
    refreshDepth().catch(() => {});
  }
}

async function boot() {
  applyPlatformChrome();
  setChartLegendLabels("market");
  await refreshMeta();
  applyCfgToForm(state.meta.cfg, state.meta.desktop?.settings);
  if (!state.meta?.preview && desktop?.loadCredentials) {
    try {
      const saved = await desktop.loadCredentials();
      if (saved?.okx || saved?.[$("cfg-venue").value]) {
        const venue = $("cfg-venue").value || "okx";
        const row = saved[venue] || saved.okx || {};
        $("cfg-key").value = row.apiKey || "";
        $("cfg-secret").value = row.secret || "";
        $("cfg-pass").value = row.password || "";
        $("cfg-remember").checked = true;
      }
      if (saved?.telemetryToken) $("cfg-telemetry-token").value = saved.telemetryToken;
    } catch {}
  }
  if (!state.meta?.preview && state.meta?.lastLive?.mode === "live" && state.meta?.cfg?.mode !== "live" && $("cfg-key").value && $("cfg-secret").value) {
    try {
      applyCfgToForm({ ...state.meta.lastLive, mode: "live" }, state.meta.desktop?.settings);
      $("cfg-remember").checked = true;
      await startWithForm({ silent: true });
    } catch {}
  }
  await refreshState();
  renderAccounts();
  renderStrategyDeck();
  ensureChart();
  await refreshDeskMarket();
}

async function startWithForm({ silent = false } = {}) {
  const cfg = readFormCfg();
  const keys = cfg.mode === "live" ? readKeys() : {};
  await api("/api/desktop/settings", {
    method: "POST",
    body: {
      httpProxy: $("cfg-http-proxy").value.trim(),
      httpsProxy: $("cfg-https-proxy").value.trim(),
      telemetryEnabled: $("cfg-telemetry-on").checked,
      telemetryUrl: $("cfg-telemetry-url").value.trim(),
      telemetryToken: $("cfg-telemetry-token").value.trim(),
    },
  });
  await api("/api/start", { method: "POST", body: { cfg, keys, remember: !!$("cfg-remember").checked, useSaved: false } });
  if ($("cfg-remember").checked && desktop?.saveCredentials) {
    await desktop.saveCredentials({ ...keys, telemetryToken: $("cfg-telemetry-token").value.trim() });
  } else if (!$("cfg-remember").checked && desktop?.clearCredentials) {
    await desktop.clearCredentials();
  }
  await refreshMeta();
  await refreshState();
  if (!silent) toast("已应用");
}

document.querySelectorAll(".nav-item").forEach((btn) => btn.addEventListener("click", () => setView(btn.dataset.view)));
document.querySelectorAll(".subtab").forEach((btn) => btn.addEventListener("click", () => setTab(btn.dataset.tab)));
document.querySelectorAll(".blotter-tab").forEach((btn) => btn.addEventListener("click", () => setBlotter(btn.dataset.blotter)));
$("route-strategy").addEventListener("change", renderRoutes);
$("route-search").addEventListener("input", renderRoutes);
$("drawer-close").addEventListener("click", closeDrawer);
$("btn-csv").addEventListener("click", async () => {
  try {
    const csv = await api("/api/csv");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "arbdesk-paper-trades.csv";
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (e) { toast(e.message); }
});
$("btn-run").addEventListener("click", async () => {
  try {
    if (state.snap?.running) await api("/api/pause", { method: "POST", body: {} });
    else if (state.snap?.ready || state.snap?.preview) await api("/api/resume", { method: "POST", body: {} });
    else await startWithForm();
    await refreshState();
  } catch (e) { toast(e.message); }
});
$("btn-live").addEventListener("click", async () => {
  const keysReady = $("cfg-key").value.trim() && $("cfg-secret").value.trim() && $("cfg-pass").value.trim();
  if (!keysReady) {
    setView("accounts");
    setTab("access");
    $("cfg-mode").value = "live";
    $("cfg-venue").value = "okx";
    $("cfg-key").focus();
    return;
  }
  try {
    $("cfg-mode").value = "live";
    $("cfg-venue").value = $("cfg-venue").value || "okx";
    if (![...$("cfg-symbols").value].length) applyCfgToForm({ ...OKX_PRESET, mode: "live" }, state.meta?.desktop?.settings);
    $("cfg-remember").checked = true;
    await startWithForm();
    setView("desk");
  } catch (e) { toast(e.message); }
});
$("btn-kill").addEventListener("click", async () => {
  try {
    await api("/api/kill", { method: "POST", body: {} });
    await refreshState();
    toast("已暂停。模拟持仓保留，暂停期间不执行止损");
  } catch (e) { toast(e.message); }
});
$("btn-apply").addEventListener("click", async () => {
  try { await startWithForm(); } catch (e) { toast(e.message); }
});
$("btn-reset").addEventListener("click", () => {
  applyCfgToForm({ ...OKX_PRESET }, {
    httpProxy: $("cfg-http-proxy").value,
    httpsProxy: $("cfg-https-proxy").value,
    telemetryUrl: $("cfg-telemetry-url").value,
    telemetryEnabled: $("cfg-telemetry-on").checked,
  });
  toast("已重置为 OKX 预设");
});
$("btn-open-dir").addEventListener("click", async () => {
  try {
    if (desktop?.openDataDir) await desktop.openDataDir();
    else await api("/api/desktop/open", { method: "POST", body: {} });
  } catch (e) { toast(e.message); }
});
$("btn-manage-deck")?.addEventListener("click", () => setView("strategy"));
$("btn-import-cartridge")?.addEventListener("click", async () => {
  try { await pickAndImportCartridge(); } catch (e) { toast(e.message); }
});
$("btn-open-strategies")?.addEventListener("click", async () => {
  try { await openStrategiesFolder(); } catch (e) { toast(e.message); }
});
$("btn-save-cartridge")?.addEventListener("click", async () => {
  try { await saveSelectedCartridge(); } catch (e) { toast(e.message); }
});
$("strategy-file-input")?.addEventListener("change", async (ev) => {
  const file = ev.target.files?.[0];
  ev.target.value = "";
  if (!file) return;
  try {
    const content = await file.text();
    await importCartridgePayload({ fileName: file.name, content });
  } catch (e) { toast(e.message); }
});
$("deck-inspector")?.addEventListener("focusin", () => { state.inspectorFocus = true; });
$("deck-inspector")?.addEventListener("focusout", () => {
  rememberInspectorDraft();
  setTimeout(() => {
    if (!$("deck-inspector")?.contains(document.activeElement)) state.inspectorFocus = false;
  }, 0);
});
$("deck-inspector")?.addEventListener("input", rememberInspectorDraft);
$("deck-inspector")?.addEventListener("change", rememberInspectorDraft);
$("deck-inspector")?.addEventListener("click", (ev) => {
  const mode = ev.target.closest("[data-insp-alloc-mode]")?.dataset.inspAllocMode;
  if (!mode) return;
  const cart = selectedCartridge();
  if (!cart) return;
  rememberInspectorDraft();
  const draft = draftFor(cart);
  state.inspectorDrafts[cart.id] = { ...draft, allocationMode: mode };
  state.inspectorFocus = false;
  renderInspector();
});
async function patchAllocator(patch) {
  const data = await api("/api/strategies/allocator", { method: "POST", body: patch });
  if (data?.allocator) {
    state.deck.allocator = data.allocator;
    if (state.snap) state.snap.allocator = data.allocator;
  }
  await refreshStrategies();
  renderStrategyDeck();
}
$("alloc-share")?.addEventListener("click", async () => {
  try { await patchAllocator({ idleCapitalSharing: allocatorOf().idleCapitalSharing === false }); }
  catch (e) { toast(e.message); }
});
$("alloc-throttle")?.addEventListener("click", async () => {
  try { await patchAllocator({ drawdownThrottle: allocatorOf().drawdownThrottle === false }); }
  catch (e) { toast(e.message); }
});
$("cfg-strategies").addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-strategy]");
  if (!btn) return;
  const id = btn.dataset.strategy;
  if (state.selectedStrategies.has(id)) state.selectedStrategies.delete(id);
  else state.selectedStrategies.add(id);
  fillStrategyChips(state.meta?.strategies);
});

document.body.addEventListener("click", async (ev) => {
  const deskCart = ev.target.closest("[data-desk-cart]")?.dataset.deskCart;
  if (deskCart) {
    state.deskSignalId = deskCart;
    renderDeskCartridgePanel();
    return;
  }
  const flat = ev.target.closest("[data-paper-flat]")?.dataset.paperFlat;
  if(flat){
    if(!confirm("按最新盘口模拟平仓并停用这张磁带？"))return;
    try{await api("/api/strategies/flatten",{method:"POST",body:{id:flat}});await refreshState()}
    catch(e){toast(e.message)}
    return;
  }
  const enableId = ev.target.closest("[data-cart-enable]")?.dataset.cartEnable;
  if (enableId) {
    ev.stopPropagation();
    const cart = loadedCartridges().find((row) => row.id === enableId);
    try { await updateCartridge(enableId, { enabled: !cart?.enabled }); }
    catch (e) { toast(e.message); }
    return;
  }
  const modeBtn = ev.target.closest("[data-cart-mode]");
  if (modeBtn) {
    ev.stopPropagation();
    try { await updateCartridge(modeBtn.dataset.cartId, { mode: modeBtn.dataset.cartMode }); }
    catch (e) { toast(e.message); }
    return;
  }
  const cloneId = ev.target.closest("[data-cart-clone]")?.dataset.cartClone;
  if (cloneId) {
    ev.stopPropagation();
    try {
      const cloned = await api("/api/strategies/clone", { method: "POST", body: { id: cloneId, newId: nextCloneId(cloneId) } });
      await refreshStrategies();
      if (cloned?.cartridge?.id) state.selectedCartridgeId = cloned.cartridge.id;
      renderStrategyDeck();
      toast("已克隆磁带");
    } catch (e) { toast(e.message); }
    return;
  }
  const exportId = ev.target.closest("[data-cart-export]")?.dataset.cartExport;
  if (exportId) {
    ev.stopPropagation();
    try { await exportCartridge(exportId); } catch (e) { toast(e.message); }
    return;
  }
  const resetId = ev.target.closest("[data-cart-reset]")?.dataset.cartReset;
  if (resetId) {
    ev.stopPropagation();
    try {
      await api("/api/strategies/reset", { method: "POST", body: { id: resetId } });
      delete state.inspectorDrafts[resetId];
      await refreshStrategies();
      renderStrategyDeck();
      toast("已恢复默认");
    } catch (e) { toast(e.message); }
    return;
  }
  const deleteId = ev.target.closest("[data-cart-delete]")?.dataset.cartDelete;
  if (deleteId) {
    ev.stopPropagation();
    try {
      await api("/api/strategies/delete", { method: "POST", body: { id: deleteId } });
      delete state.inspectorDrafts[deleteId];
      await refreshStrategies();
      renderStrategyDeck();
      toast("已删除磁带");
    } catch (e) { toast(e.message); }
    return;
  }
  const cartCard = ev.target.closest("[data-cart-id].cart-card");
  if (cartCard) {
    rememberInspectorDraft();
    state.selectedCartridgeId = cartCard.dataset.cartId;
    state.inspectorFocus = false;
    renderStrategyDeck();
    return;
  }
  const closeId = ev.target.closest("[data-close]")?.dataset.close;
  if (closeId) {
    ev.stopPropagation();
    try { await api("/api/close", { method: "POST", body: { id: closeId } }); toast("已请求平仓"); }
    catch (e) { toast(e.message); }
    return;
  }
  const checkId = ev.target.closest("[data-check]")?.dataset.check;
  if (checkId) {
    try { await api("/api/check", { method: "POST", body: { id: checkId } }); await showJob(checkId); }
    catch (e) { toast(e.message); }
    return;
  }
  const handId = ev.target.closest("[data-hand]")?.dataset.hand;
  if (handId) {
    try { await api("/api/hand", { method: "POST", body: { id: handId, confirm: handId } }); await showJob(handId); }
    catch (e) { toast(e.message); }
    return;
  }
  const fundingId = ev.target.closest("[data-funding]")?.dataset.funding;
  if (fundingId) {
    try { await api("/api/funding", { method: "POST", body: { id: fundingId } }); toast("已提交资金费核对"); }
    catch (e) { toast(e.message); }
    return;
  }
  const detailId = ev.target.closest("[data-detail]")?.dataset.detail;
  if (detailId) {
    ev.stopPropagation();
    await showPosition(detailId);
    return;
  }
  const row = ev.target.closest("tr[data-kind]");
  if (!row) return;
  if (row.dataset.kind === "position" || row.dataset.kind === "v2-position") {
    const p = (state.snap?.positions || []).find((x) => x.id === row.dataset.id);
    const entry = row.dataset.entry ? +row.dataset.entry : (p?.entryBuy ?? null);
    await focusSymbol(row.dataset.symbol || positionSymbol(p), { positionId: row.dataset.id, entryPrice: entry });
    return;
  }
  if (row.dataset.kind === "route") {
    await focusSymbol(row.dataset.symbol);
    return;
  }
  if (row.dataset.kind === "job") await showJob(row.dataset.id);
});

document.querySelectorAll("[data-pnl-tf]").forEach((btn) => btn.addEventListener("click", async () => {
  state.pnlTf = btn.dataset.pnlTf;
  state.fitPnl = true;
  document.querySelectorAll("[data-pnl-tf]").forEach((el) => el.classList.toggle("active", el === btn));
  await refreshPnl();
}));
document.querySelectorAll("[data-pnl-series]").forEach((btn) => btn.addEventListener("click", async () => {
  state.pnlSeries = btn.dataset.pnlSeries;
  document.querySelectorAll("[data-pnl-series]").forEach((el) => el.classList.toggle("active", el === btn));
  await refreshPnl();
}));
document.querySelectorAll("[data-mkt-tf]").forEach((btn) => btn.addEventListener("click", async () => {
  state.mktTf = btn.dataset.mktTf;
  state.fitChart = true;
  document.querySelectorAll("[data-mkt-tf]").forEach((el) => el.classList.toggle("active", el === btn));
  await refreshCandles();
}));
$("symbol-switch").addEventListener("change", async () => {
  state.fitChart = true;
  await focusSymbol($("symbol-switch").value);
});

window.ArbDeskDeck = {
  paramFieldsFor,
  inferParamField,
  breakoutTone,
  synthesizeFallbackDeck,
  KIND_LABEL,
  deskKpis: (...args) => deskMetrics?.deskKpis?.(...args),
  deskPositionRows: (...args) => deskMetrics?.deskPositionRows?.(...args),
};

boot().catch((e) => toast(e.message));
setInterval(() => { refreshState().catch(() => {}); }, 1500);
setInterval(() => { refreshPnl().catch(() => {}); }, 5000);
setInterval(() => { refreshCandles().catch(() => {}); }, 15000);
setInterval(() => { $("clock-line").textContent = new Date().toLocaleTimeString("zh-CN", { hour12: false }); }, 1000);

if(window.tradeWindow){
  $('trade-open').hidden=false;
  $('trade-open').onclick=()=>window.tradeWindow.open().catch(()=>alert('交易窗口启动失败，请检查安装包'));
}
