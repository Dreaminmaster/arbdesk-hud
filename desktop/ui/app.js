const SESSION = document.querySelector('meta[name="arbdesk-session"]')?.content || "";
const STRATEGY_LABEL = {
  spot: "跨所现货", cycle: "三角 / 四边", basket: "跨所三角", basis: "期现基差",
  reverse: "反向基差", funding: "资金费率", spread: "双永续价差", calendar: "交割跨期",
};
const MODE_LABEL = { live: "实盘", paper: "模拟", demo: "演示" };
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
  allowAutoResume: false,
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
  $("run-line").textContent = snap?.ready ? (running ? "运行中" : "已暂停") : "连接中";
  $("btn-run").textContent = running ? "暂停" : "启动";
  const bal = availableBalance(snap);
  $("kpi-balance").textContent = snap ? num(bal) : "—";
  $("kpi-exposure").textContent = snap ? num(snap.risk?.totalExposureUsd) : "—";
  const pnl = snap?.risk?.dailyPnl;
  $("kpi-pnl").textContent = snap ? num(pnl) : "—";
  $("kpi-pnl").className = `kpi-value ${pnlClass(pnl)}`;
  $("kpi-positions").textContent = String(snap?.positions?.length || 0);
  $("kpi-routes").textContent = String(snap?.routeCount || 0);
  $("scan-line").textContent = snap ? `扫描 ${snap.scans || 0} · ${snap.elapsed || 0} ms` : "扫描 —";
  $("clock-line").textContent = new Date().toLocaleTimeString("zh-CN", { hour12: false });
}

function emptyRow(cols, text) {
  return `<tr><td class="empty" colspan="${cols}">${text}</td></tr>`;
}

function renderPositions() {
  const rows = state.snap?.positions || [];
  $("pos-count").textContent = String(rows.length);
  $("positions-body").innerHTML = rows.length ? rows.map((p) => {
    const notional = (p.qty || 0) * (p.entryBuy || 0);
    const exitBps = p.signal?.bps;
    const mtm = p.signal?.mtm;
    return `<tr data-kind="position" data-id="${p.id}">
      <td>${p.route || "—"}</td>
      <td>${STRATEGY_LABEL[p.type] || p.type || "—"}</td>
      <td>${legsText(p.legs)}</td>
      <td class="num">${qty(p.qty)}</td>
      <td class="num">${num(notional)}</td>
      <td class="num">${exitBps == null ? "—" : num(exitBps, 2)}</td>
      <td class="num ${pnlClass(mtm)}">${mtm == null ? "—" : num(mtm, 4)}</td>
      <td><button class="btn ghost" data-close="${p.id}" type="button">平仓</button></td>
    </tr>`;
  }).join("") : emptyRow(8, "无持仓");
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
  $("routes-body").innerHTML = rows.length ? rows.slice(0, 200).map((r) => `<tr data-kind="route" data-key="${r.key}">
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
  $("jobs-body").innerHTML = rows.length ? rows.map((j) => `<tr data-kind="job" data-id="${j.id}">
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
  $("cfg-mode").value = cfg.mode || "demo";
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
  await refreshState();
  renderAccounts();
}

async function startWithForm() {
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
  await api("/api/start", { method: "POST", body: { cfg, keys, remember: false, useSaved: false } });
  if ($("cfg-remember").checked && desktop?.saveCredentials) {
    await desktop.saveCredentials({ ...keys, telemetryToken: $("cfg-telemetry-token").value.trim() });
  } else if (!$("cfg-remember").checked && desktop?.clearCredentials) {
    await desktop.clearCredentials();
  }
  await refreshMeta();
  await refreshState();
  toast("已应用");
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
  const row = ev.target.closest("tr[data-kind]");
  if (!row) return;
  if (row.dataset.kind === "position") await showPosition(row.dataset.id);
  if (row.dataset.kind === "route") await showRoute(row.dataset.key);
  if (row.dataset.kind === "job") await showJob(row.dataset.id);
});

boot().catch((e) => toast(e.message));
setInterval(() => { refreshState().catch(() => {}); }, 1500);
setInterval(() => { $("clock-line").textContent = new Date().toLocaleTimeString("zh-CN", { hour12: false }); }, 1000);
