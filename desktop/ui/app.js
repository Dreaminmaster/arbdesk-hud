const SESSION = document.querySelector('meta[name="arbdesk-session"]')?.content || "";
const STRATEGY_LABEL = {
  spot: "跨所现货", cycle: "三角 / 四边", basket: "跨所三角", basis: "期现基差",
  reverse: "反向基差", funding: "资金费率", spread: "双永续价差", calendar: "交割跨期",
};
const MODE_LABEL = { live: "实盘", paper: "行情", demo: "演示" };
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
const state = {
  meta: null,
  snap: null,
  view: "desk",
  tab: "access",
  selectedStrategies: new Set(),
  drawer: null,
  chartMode: "pnl",
  pnlTf: "1h",
  pnlSeries: "area",
  fitChart: true,
  mktTf: "15m",
  symbol: "",
  selectedId: null,
  entryPrice: null,
  pnl: null,
  candles: null,
  depth: null,
  chart: null,
};

const $ = (id) => document.getElementById(id);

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
  const spot = raw.split(":")[0];
  return spot.includes("/") ? spot : `${spot}/USDT`;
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

function setView(view) {
  state.view = view;
  document.querySelectorAll(".nav-item").forEach((btn) => btn.classList.toggle("active", btn.dataset.view === view));
  document.querySelectorAll(".view").forEach((el) => el.classList.toggle("active", el.id === `view-${view}`));
  $("config-bar").classList.toggle("hidden", view !== "config");
}

function setTab(tab) {
  state.tab = tab;
  document.querySelectorAll(".subtab").forEach((btn) => btn.classList.toggle("active", btn.dataset.tab === tab));
  document.querySelectorAll(".tab").forEach((el) => el.classList.toggle("active", el.id === `tab-${tab}`));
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
  const running = !!snap?.running;
  const link = snap?.link;
  $("run-line").textContent = !snap?.ready ? "连接中" : link === "down" || link === "recovering" ? "重连中" : (running ? "运行中" : "已暂停");
  $("btn-run").textContent = running ? "暂停" : "启动";
  const v2 = snap?.v2?.ready ? snap.v2 : null;
  const bal = v2?.blended?.equity ?? availableBalance(snap);
  $("kpi-balance").textContent = snap ? num(bal) : "—";
  $("kpi-exposure").textContent = snap ? num(v2?.blended?.grossUsd ?? snap.risk?.totalExposureUsd) : "—";
  const pnl = v2?.blended?.pnlUsd ?? snap?.risk?.dailyPnl;
  $("kpi-pnl").textContent = snap ? num(pnl) : "—";
  $("kpi-pnl").className = `kpi-value ${pnlClass(pnl)}`;
  $("kpi-positions").textContent = String((v2?.openPositions || snap?.positions || []).length);
  $("kpi-routes").textContent = String(v2 ? Object.keys(v2.pairs || {}).length : (snap?.routeCount || 0));
  $("scan-line").textContent = snap ? `扫描 ${snap.scans || 0} · ${snap.elapsed || 0} ms` : "扫描 —";
  $("clock-line").textContent = new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

function emptyRow(cols, text) {
  return `<tr><td class="empty" colspan="${cols}">${text}</td></tr>`;
}

function v2SpotSymbol(symbol) {
  const raw = String(symbol || "").toUpperCase();
  const base = raw.split("-")[0];
  return base ? `${base}/USDT` : pairOf(raw);
}

function renderPositions() {
  const v2rows = state.snap?.v2?.ready ? (state.snap.v2.openPositions || []) : null;
  if (v2rows) {
    $("pos-count").textContent = String(v2rows.length);
    $("positions-body").innerHTML = v2rows.length ? v2rows.map((p) => {
      const symbol = v2SpotSymbol(p.symbol);
      const selected = state.selectedId === `${p.sleeve}:${p.symbol}` ? " selected" : "";
      return `<tr data-kind="v2-position" data-id="${p.sleeve}:${p.symbol}" data-symbol="${symbol}" class="${selected}">
        <td>${p.symbol || "—"}</td>
        <td>${p.sleeve === "C" ? "Sleeve C 统计套利" : "Sleeve B 趋势"}</td>
        <td>${p.side === "long" ? "多" : "空"} ${p.symbol || ""}</td>
        <td class="num">${qty(p.qty)}</td>
        <td class="num">${num(Math.abs(+p.qty || 0) * (+p.avgPx || 0))}</td>
        <td class="num">${num(p.avgPx, 4)} / ${p.markPx == null ? "—" : num(p.markPx, 4)}</td>
        <td class="num">${p.stopTriggerPx == null ? "—" : num(p.stopTriggerPx, 4)}</td>
        <td class="num ${pnlClass(p.unrealPnlUsd)}">${p.unrealPnlUsd == null ? "—" : num(p.unrealPnlUsd, 4)}</td>
        <td></td>
      </tr>`;
    }).join("") : emptyRow(9, "无持仓");
    return;
  }
  const rows = state.snap?.positions || [];
  $("pos-count").textContent = String(rows.length);
  $("positions-body").innerHTML = rows.length ? rows.map((p) => {
    const notional = (p.qty || 0) * (p.entryBuy || 0);
    const mark = markForPosition(p);
    const funding = p.fundingActual ?? p.paperFunding;
    const mtm = p.signal?.mtm;
    const selected = state.selectedId === p.id ? " selected" : "";
    return `<tr data-kind="position" data-id="${p.id}" data-symbol="${positionSymbol(p)}" class="${selected}">
      <td>${positionSymbol(p) || p.route || "—"}</td>
      <td>${STRATEGY_LABEL[p.type] || p.type || "—"}</td>
      <td>${legsDesk(p.legs)}</td>
      <td class="num">${qty(p.qty)}</td>
      <td class="num">${num(notional)}</td>
      <td class="num">${num(p.entryBuy, 4)} / ${mark == null ? "—" : num(mark, 4)}</td>
      <td class="num ${pnlClass(funding)}">${funding == null ? "—" : num(funding, 4)}</td>
      <td class="num ${pnlClass(mtm)}">${mtm == null ? "—" : num(mtm, 4)}</td>
      <td>
        <button class="btn ghost" data-detail="${p.id}" type="button">详情</button>
        <button class="btn ghost" data-close="${p.id}" type="button">平仓</button>
      </td>
    </tr>`;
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
      <div class="kv"><span>实际交易金额</span><span>${num((p.qty || 0) * (p.entryBuy || 0))}</span></div>
      <div class="kv"><span>已核对资金费</span><span>${p.fundingActual == null ? "—" : num(p.fundingActual, 4)}</span></div>
      <div class="kv"><span>计划退出</span><span>${ts(p.until)}</span></div>
      <div class="kv"><span>预估盈亏</span><span>${p.signal?.mtm == null ? "—" : num(p.signal.mtm, 4)}</span></div>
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
  for (const p of state.snap?.v2?.openPositions || []) push(v2SpotSymbol(p.symbol));
  for (const p of state.snap?.positions || []) push(positionSymbol(p));
  for (const r of (state.snap?.rows || []).slice(0, 12)) push(routeSymbol(r));
  for (const s of state.meta?.cfg?.symbols || []) push(pairOf(s));
  return set;
}

function renderSymbolSwitch() {
  const sel = $("symbol-switch");
  const symbols = candidateSymbols();
  if (!state.symbol) state.symbol = (symbols.includes("BTC/USDT") ? "BTC/USDT" : symbols[0]) || pairOf(state.meta?.cfg?.symbols?.[0]) || "BTC/USDT";
  const current = sel.value;
  sel.innerHTML = symbols.map((s) => `<option value="${s}">${s}</option>`).join("") || `<option value="${state.symbol}">${state.symbol}</option>`;
  sel.value = symbols.includes(state.symbol) ? state.symbol : (symbols[0] || state.symbol);
  if (current && current !== sel.value) sel.value = state.symbol;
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
  document.querySelectorAll(".chart-tab").forEach((btn) => btn.classList.toggle("active", btn.dataset.chart === mode));
  $("pnl-tfs").classList.toggle("hidden", mode !== "pnl");
  $("pnl-series").classList.toggle("hidden", mode !== "pnl");
  $("mkt-tfs").classList.toggle("hidden", mode !== "market");
  setChartLegendLabels(mode);
  state.fitChart = true;
}

function setLegendFromPnl(point) {
  const src = point || state.pnl?.summary || {};
  const net = src.net ?? src.totalNet;
  $("lg-net").textContent = net == null ? "—" : num(net, 4);
  $("lg-net").className = pnlClass(net);
  $("lg-funding").textContent = src.funding == null ? "—" : num(src.funding, 4);
  $("lg-fees").textContent = src.fees == null ? "—" : num(src.fees, 4);
  $("lg-dd").textContent = (src.drawdown ?? src.maxDrawdown) == null ? "—" : num(src.drawdown ?? src.maxDrawdown, 4);
}

function setLegendFromMarket(payload, candle) {
  const c = candle || payload?.candles?.at(-1);
  $("lg-net").textContent = c ? num(c.close, 4) : "—";
  $("lg-net").className = c && c.close >= c.open ? "up" : c ? "down" : "";
  $("lg-funding").textContent = payload?.fundingRate == null ? "—" : `${num(payload.fundingRate * 100, 4)}%`;
  $("lg-fees").textContent = payload?.spreadBps == null ? "—" : `${num(payload.spreadBps, 2)} bp`;
  $("lg-dd").textContent = c ? num(c.volume, 2) : "—";
}

function ensureChart() {
  if (state.chart || !window.ArbCharts) return;
  state.chart = window.ArbCharts.create($("chart-root"));
  if (!state.chart) return;
  window.ArbCharts.onCrosshair(state.chart, (param, chartState) => {
    if (!param?.time) {
      if (state.chartMode === "pnl") setLegendFromPnl();
      else setLegendFromMarket(state.candles);
      return;
    }
    if (state.chartMode === "pnl") {
      const point = chartState.lookup?.get(param.time) || [...(chartState.lookup?.values() || [])].find((p) => p.time === param.time);
      setLegendFromPnl(point || state.pnl?.summary);
    } else {
      const candle = (state.candles?.candles || []).find((c) => c.time === param.time);
      setLegendFromMarket(state.candles, candle);
    }
  });
}

function renderDepthLadder(book) {
  const root = $("depth-ladder");
  if (!book?.asks?.length || !book?.bids?.length) {
    root.innerHTML = `<div class="empty">盘口等待中</div>`;
    return;
  }
  const asks = book.asks.slice(0, 12);
  const bids = book.bids.slice(0, 12);
  const maxQty = Math.max(...asks.map((l) => +l[1] || 0), ...bids.map((l) => +l[1] || 0), 1e-12);
  const row = (lv, side) => {
    const pct = Math.max(4, Math.round(((+lv[1] || 0) / maxQty) * 100));
    return `<div class="ladder-row ${side}" data-depth="${pct}"><i class="bar"></i><span class="px">${qty(lv[0])}</span><span class="num">${qty(lv[1])}</span><span class="num">${num((+lv[0] || 0) * (+lv[1] || 0), 2)}</span></div>`;
  };
  const spread = (+asks[0][0] - +bids[0][0]);
  const mid = (+asks[0][0] + +bids[0][0]) / 2;
  const bps = mid ? (spread / mid) * 10000 : 0;
  root.innerHTML = `${asks.slice().reverse().map((lv) => row(lv, "ask")).join("")}
    <div class="ladder-mid"><span>${num(mid, 4)}</span><span>${num(bps, 2)} bp</span></div>
    ${bids.map((lv) => row(lv, "bid")).join("")}`;
  root.querySelectorAll(".ladder-row").forEach((el) => {
    const bar = el.querySelector(".bar");
    if (bar) bar.style.width = `${el.dataset.depth}%`;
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
    if (state.chartMode === "pnl") {
      ensureChart();
      window.ArbCharts.setPnl(state.chart, { ...state.pnl, fit: state.fitChart, seriesMode: state.pnlSeries });
      state.fitChart = false;
      setLegendFromPnl();
    }
  } catch {}
}

async function refreshCandles() {
  if (!state.symbol) renderSymbolSwitch();
  try {
    state.candles = await api(`/api/candles?symbol=${encodeURIComponent(state.symbol)}&tf=${encodeURIComponent(state.mktTf)}&limit=120`);
    renderDepthStats();
    if (state.chartMode === "market") {
      ensureChart();
      window.ArbCharts.setMarket(state.chart, { ...state.candles, fit: state.fitChart }, state.entryPrice);
      state.fitChart = false;
      setLegendFromMarket(state.candles);
    }
  } catch {}
}

async function refreshDepth() {
  const books = state.snap?.books || [];
  const want = state.symbol;
  const book = books.find((b) => b.kind === "spot" && pairOf(b.symbol) === want)
    || books.find((b) => pairOf(b.symbol) === want)
    || books[0];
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

async function focusSymbol(symbol, { positionId = null, entryPrice = null, market = true } = {}) {
  if (symbol) state.symbol = pairOf(symbol);
  state.selectedId = positionId;
  state.entryPrice = entryPrice;
  state.fitChart = true;
  if (market) setChartMode("market");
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
  renderHeader();
  renderPositions();
  renderRoutes();
  renderJobs();
  if (state.view === "accounts") renderAccounts();
  if (state.view === "desk") {
    renderSymbolSwitch();
    refreshDepth().catch(() => {});
  }
}

async function boot() {
  await refreshMeta();
  applyCfgToForm(state.meta.cfg, state.meta.desktop?.settings);
  if (desktop?.loadCredentials) {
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
  if (state.meta?.lastLive?.mode === "live" && state.meta?.cfg?.mode !== "live" && $("cfg-key").value && $("cfg-secret").value) {
    try {
      applyCfgToForm({ ...state.meta.lastLive, mode: "live" }, state.meta.desktop?.settings);
      $("cfg-remember").checked = true;
      await startWithForm({ silent: true });
    } catch {}
  }
  await refreshState();
  renderAccounts();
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

document.querySelectorAll(".nav-item").forEach((btn) => btn.addEventListener("click", () => {
  setView(btn.dataset.view);
  if (btn.dataset.view === "accounts") renderAccounts();
}));
document.querySelectorAll(".subtab").forEach((btn) => btn.addEventListener("click", () => setTab(btn.dataset.tab)));
$("route-strategy").addEventListener("change", renderRoutes);
$("route-search").addEventListener("input", renderRoutes);
$("drawer-close").addEventListener("click", closeDrawer);
$("btn-csv").addEventListener("click", async () => {
  try {
    const csv = await api("/api/csv");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "arbdesk-jobs.csv";
    a.click();
    URL.revokeObjectURL(a.href);
  } catch (e) { toast(e.message); }
});
$("btn-run").addEventListener("click", async () => {
  try {
    if (state.snap?.running) await api("/api/pause", { method: "POST", body: {} });
    else if (state.snap?.ready) await api("/api/resume", { method: "POST", body: {} });
    else await startWithForm();
    await refreshState();
  } catch (e) { toast(e.message); }
});
$("btn-live").addEventListener("click", async () => {
  const keysReady = $("cfg-key").value.trim() && $("cfg-secret").value.trim() && $("cfg-pass").value.trim();
  if (!keysReady) {
    setView("config");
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
    toast("已紧急停止");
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
$("cfg-strategies").addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-strategy]");
  if (!btn) return;
  const id = btn.dataset.strategy;
  if (state.selectedStrategies.has(id)) state.selectedStrategies.delete(id);
  else state.selectedStrategies.add(id);
  fillStrategyChips(state.meta?.strategies);
});

document.body.addEventListener("click", async (ev) => {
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
    await focusSymbol(row.dataset.symbol || positionSymbol(p), { positionId: row.dataset.id, entryPrice: p?.entryBuy, market: true });
    return;
  }
  if (row.dataset.kind === "route") {
    await focusSymbol(row.dataset.symbol, { market: true });
    return;
  }
  if (row.dataset.kind === "job") await showJob(row.dataset.id);
});

document.querySelectorAll(".chart-tab").forEach((btn) => btn.addEventListener("click", async () => {
  setChartMode(btn.dataset.chart);
  if (state.chartMode === "pnl") await refreshPnl();
  else await refreshCandles();
}));
document.querySelectorAll("[data-pnl-tf]").forEach((btn) => btn.addEventListener("click", async () => {
  state.pnlTf = btn.dataset.pnlTf;
  state.fitChart = true;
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
  await focusSymbol($("symbol-switch").value, { market: state.chartMode === "market" });
});

boot().catch((e) => toast(e.message));
setInterval(() => { refreshState().catch(() => {}); }, 1500);
setInterval(() => { refreshPnl().catch(() => {}); }, 5000);
setInterval(() => { refreshCandles().catch(() => {}); }, 15000);
setInterval(() => { $("clock-line").textContent = new Date().toLocaleTimeString("zh-CN", { hour12: false }); }, 1000);
