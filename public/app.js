const STATE_LABEL = {
  opened: "开仓",
  trimmed: "减仓",
  closed: "平仓",
  review: "复核",
  empty: "空仓",
  open: "持仓中",
};
const TYPE_LABEL = {
  funding: "资金费率",
  basis: "基差",
  cycle: "循环",
  spot: "现货",
};
const SIDE_LABEL = { buy: "买入", sell: "卖出" };
const KIND_LABEL = { spot: "现货", swap: "永续", future: "交割" };

const els = {
  statusPill: document.getElementById("statusPill"),
  statusText: document.getElementById("statusText"),
  heartbeatText: document.getElementById("heartbeatText"),
  latencyText: document.getElementById("latencyText"),
  modeText: document.getElementById("modeText"),
  pnlValue: document.getElementById("pnlValue"),
  equityValue: document.getElementById("equityValue"),
  audioBtn: document.getElementById("audioBtn"),
  reconBadge: document.getElementById("reconBadge"),
  gauges: document.getElementById("gauges"),
  posCount: document.getElementById("posCount"),
  positionCards: document.getElementById("positionCards"),
  routeCount: document.getElementById("routeCount"),
  radarList: document.getElementById("radarList"),
  jobCount: document.getElementById("jobCount"),
  filters: document.getElementById("filters"),
  combatLog: document.getElementById("combatLog"),
  seriesCount: document.getElementById("seriesCount"),
  pnlChart: document.getElementById("pnlChart"),
  latencyStrip: document.getElementById("latencyStrip"),
  sourceNote: document.getElementById("sourceNote"),
};

const ui = {
  data: null,
  filterState: "all",
  filterType: "all",
  expanded: new Set(),
  seenJobs: new Set(),
  audioOn: localStorage.getItem("arbdesk-audio") === "1",
  lastSyncLocal: null,
};

function fmt(n, digits = 3) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "--";
  return v.toFixed(digits);
}

function fmtTime(value) {
  const ms = typeof value === "number" ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return "--";
  return new Date(ms).toLocaleString("zh-CN", { hour12: false });
}

function countdown(until) {
  const ms = Number(until) - Date.now();
  if (!Number.isFinite(ms)) return "--";
  if (ms <= 0) return "已到期";
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  return `${h}时${String(m).padStart(2, "0")}分${String(s).padStart(2, "0")}秒`;
}

function statusOf(data) {
  const snap = data.snapshot || {};
  if (data.demo) return { key: "demo", text: "模拟预览" };
  if (snap.risk?.breaker) return { key: "halt", text: "已熔断" };
  if (!data.isLive) return { key: "stale", text: "信号中断" };
  if (snap.locked) return { key: "halt", text: "已锁定" };
  if (snap.running) return { key: "live", text: "实盘运行中" };
  return { key: "stale", text: "实盘同步中" };
}

function animateNumber(el, next, digits) {
  const target = Number(next);
  if (!Number.isFinite(target)) {
    el.textContent = "--";
    return;
  }
  const start = Number(el.dataset.value || 0);
  const t0 = performance.now();
  const dur = 420;
  function frame(now) {
    const p = Math.min(1, (now - t0) / dur);
    const eased = 1 - (1 - p) ** 3;
    const value = start + (target - start) * eased;
    el.textContent = value.toFixed(digits);
    if (p < 1) requestAnimationFrame(frame);
    else el.dataset.value = String(target);
  }
  requestAnimationFrame(frame);
}

function beep() {
  if (!ui.audioOn) return;
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = "triangle";
  osc.frequency.value = 740;
  gain.gain.value = 0.0001;
  osc.connect(gain);
  gain.connect(ctx.destination);
  const now = ctx.currentTime;
  gain.gain.exponentialRampToValueAtTime(0.04, now + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
  osc.start(now);
  osc.stop(now + 0.24);
}

function maybeChime(jobs) {
  const fresh = [];
  for (const job of jobs || []) {
    if (!job?.id) continue;
    if (!ui.seenJobs.has(job.id)) fresh.push(job);
    ui.seenJobs.add(job.id);
  }
  if (ui.seenJobs.size && fresh.some((job) => ["opened", "closed", "trimmed"].includes(job.state))) {
    if (ui.data) beep();
  }
}

function renderFilters() {
  const states = ["all", "opened", "trimmed", "closed", "review", "empty"];
  const types = ["all", "funding", "basis", "cycle", "spot"];
  els.filters.innerHTML = "";
  for (const state of states) {
    const btn = document.createElement("button");
    btn.className = `filter-btn${ui.filterState === state ? " active" : ""}`;
    btn.textContent = state === "all" ? "全部状态" : STATE_LABEL[state];
    btn.onclick = () => {
      ui.filterState = state;
      render();
    };
    els.filters.appendChild(btn);
  }
  for (const type of types) {
    const btn = document.createElement("button");
    btn.className = `filter-btn${ui.filterType === type ? " active" : ""}`;
    btn.textContent = type === "all" ? "全部策略" : TYPE_LABEL[type];
    btn.onclick = () => {
      ui.filterType = type;
      render();
    };
    els.filters.appendChild(btn);
  }
}

function gauge(label, text, ratio, tone) {
  const pct = Math.max(0, Math.min(100, ratio * 100));
  return `<div class="gauge">
    <label>${label}</label>
    <div class="val">${text}</div>
    <div class="bar ${tone || ""}"><span style="width:${pct}%"></span></div>
  </div>`;
}

function renderGauges(snap) {
  const risk = snap.risk || {};
  const exposure = Number(risk.totalExposureUsd || 0);
  const cap = Number(risk.totalCapUsd || risk.exposureCapUsd || 50);
  const venueMap = risk.venueExposureUsd || {};
  const venue = Object.values(venueMap).reduce((a, b) => a + Number(b || 0), 0);
  const venueCap = Number(risk.venueCapUsd || cap);
  const daily = Number(risk.dailyPnl || 0);
  const lossLimit = Math.abs(Number(risk.dailyLossLimit || risk.maxDailyLoss || 5));
  const lossUsed = daily < 0 ? Math.abs(daily) : 0;
  const limits = risk.rateLimits || {};
  const firstLimit = Object.values(limits)[0];
  const remain = firstLimit ? Number(firstLimit.remaining ?? firstLimit.remain ?? 100) : 100;
  const limit = firstLimit ? Number(firstLimit.limit ?? 100) : 100;
  const reconOk = risk.reconciliation?.ok !== false;

  els.reconBadge.textContent = reconOk ? "对账通过" : "对账异常";
  els.gauges.innerHTML = [
    gauge("总敞口 / 上限", `${fmt(exposure, 3)} / ${fmt(cap, 2)} USDT`, exposure / cap, exposure / cap > 0.85 ? "danger" : exposure / cap > 0.6 ? "warn" : ""),
    gauge("场所敞口", `${fmt(venue, 3)} / ${fmt(venueCap, 2)} USDT`, venue / venueCap, venue / venueCap > 0.85 ? "danger" : ""),
    gauge("日亏损熔断", `${fmt(daily, 3)} / -${fmt(lossLimit, 2)} USDT`, lossUsed / lossLimit, lossUsed / lossLimit > 0.7 ? "danger" : lossUsed ? "warn" : ""),
    gauge("限频健康", firstLimit ? `${remain} / ${limit}` : "畅通", firstLimit ? remain / limit : 1, remain / limit < 0.25 ? "warn" : ""),
    gauge("启动就绪", snap.ready ? "READY" : "WAIT", snap.ready ? 1 : 0.25, snap.ready ? "" : "warn"),
  ].join("");
}

function hedged(position) {
  const legs = position.legs || [];
  if (legs.length < 2) return false;
  const sides = new Set(legs.map((leg) => leg.side));
  return sides.has("buy") && sides.has("sell");
}

function renderPositions(snap) {
  const positions = snap.positions || [];
  els.posCount.textContent = `${positions.length} 单位`;
  if (!positions.length) {
    els.positionCards.innerHTML = `<div class="empty">当前没有在场单位</div>`;
    return;
  }
  els.positionCards.innerHTML = positions
    .map((pos) => {
      const legs = (pos.legs || [])
        .map(
          (leg) => `<div class="leg ${leg.side === "sell" ? "sell" : ""}">
            <div class="k">${leg.venue || "--"} · ${KIND_LABEL[leg.kind] || leg.kind || ""} · ${SIDE_LABEL[leg.side] || leg.side}</div>
            <div class="v">${leg.symbol || ""}</div>
            <div class="v">qty ${fmt(leg.qty, 4)} · px ${fmt(leg.vwap || leg.price, 4)}</div>
          </div>`
        )
        .join("");
      return `<article class="unit">
        <div class="unit-top">
          <div>
            <h3>${pos.route || pos.key || "未知路径"}</h3>
            <div class="sub">${TYPE_LABEL[pos.type] || pos.type || "策略"} · ${pos.quote || "USDT"}</div>
          </div>
          <span class="badge">${hedged(pos) ? "100% 对冲锁定" : "对冲检查中"}</span>
        </div>
        <div class="legs">${legs || "<div class='empty'>无腿部明细</div>"}</div>
        <div class="unit-foot">
          <span>数量 ${fmt(pos.qty, 4)}</span>
          <span>预期资金费 ${fmt(pos.expectedFunding, 4)}</span>
          <span>未实现 ${fmt(pos.unrealizedPnl ?? 0, 4)}</span>
          <span data-until="${pos.until || ""}">倒计时 ${countdown(pos.until)}</span>
        </div>
      </article>`;
    })
    .join("");
}

function routeBps(route) {
  return Number(route.bps ?? route.expectedBps ?? route.edgeBps ?? 0);
}

function routeBlocked(route) {
  if (route.executable === true || route.status === "executable") return "";
  return route.blockedReason || route.reason || route.note || (route.executable === false ? "不可执行" : "");
}

function renderRadar(snap) {
  const routes = snap.topRoutes || [];
  els.routeCount.textContent = `${routes.length} 路径`;
  if (!routes.length) {
    els.radarList.innerHTML = `<div class="empty">雷达静默 · 当前无扫描路径</div>`;
    return;
  }
  const maxBps = Math.max(8, ...routes.map(routeBps));
  els.radarList.innerHTML = routes
    .map((route) => {
      const blocked = routeBlocked(route);
      const bps = routeBps(route);
      return `<div class="route">
        <div>
          <div class="name">${route.route || route.symbol || route.id}</div>
          <div class="meta">${TYPE_LABEL[route.type] || route.type || "路径"} · ${route.venue || "venue"} · net ${fmt(route.net, 4)} · worst ${fmt(route.worstNet ?? route.net, 4)}</div>
        </div>
        <span class="tag ${blocked ? "block" : "ok"}">${blocked || "可执行"}</span>
        <div class="bps"><span style="width:${Math.max(6, (bps / maxBps) * 100)}%"></span></div>
      </div>`;
    })
    .join("");
}

function renderJobs(jobs) {
  const filtered = (jobs || []).filter((job) => {
    if (ui.filterState !== "all" && job.state !== ui.filterState) return false;
    if (ui.filterType !== "all" && job.type !== ui.filterType) return false;
    return true;
  });
  els.jobCount.textContent = `${filtered.length} 笔`;
  if (!filtered.length) {
    els.combatLog.innerHTML = `<div class="empty">战报为空</div>`;
    return;
  }
  els.combatLog.innerHTML = filtered
    .map((job) => {
      const open = ui.expanded.has(job.id);
      const tickets = job.tickets || [];
      const ticketHtml = tickets.length
        ? tickets
            .map(
              (t) => `<div class="ticket">
                <span>${t.venue || ""} ${t.symbol || ""}</span>
                <span>${SIDE_LABEL[t.side] || t.side || ""} / ${KIND_LABEL[t.kind] || t.kind || ""}</span>
                <span>qty ${fmt(t.filled ?? t.qty, 4)} / ${fmt(t.qty, 4)}</span>
                <span>px ${fmt(t.average ?? t.price, 4)}</span>
                <span>fee ${fmt(t.feeCost, 5)}</span>
                <span>role ${t.role || "trade"}</span>
                <span>${t.latencyMs ?? "--"} ms</span>
                <span>${t.status || ""}</span>
                ${t.error ? `<span class="err">错误 ${t.error}</span>` : ""}
              </div>`
            )
            .join("")
        : `<div class="empty">本笔暂无逐腿票据</div>`;
      return `<article class="job ${job.state || ""} ${open ? "open" : ""}" data-id="${job.id}">
        <div class="job-top">
          <div>
            <strong>${job.route || job.id}</strong>
            <div class="state">${STATE_LABEL[job.state] || job.state || "记录"} · ${TYPE_LABEL[job.type] || job.type || ""} · net ${fmt(job.net, 5)}</div>
          </div>
          <button class="expand-btn" type="button">${open ? "收起" : "展开"}</button>
        </div>
        <div class="note">${job.note || "无备注"} · ${fmtTime(job.ended || job.created || job.updated)}</div>
        <div class="tickets">${ticketHtml}</div>
      </article>`;
    })
    .join("");

  els.combatLog.querySelectorAll(".job").forEach((node) => {
    node.querySelector(".expand-btn").onclick = () => {
      const id = node.dataset.id;
      if (ui.expanded.has(id)) ui.expanded.delete(id);
      else ui.expanded.add(id);
      renderJobs(ui.data.jobs);
    };
  });
}

function drawChart(points) {
  const canvas = els.pnlChart;
  const ctx = canvas.getContext("2d");
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || 800;
  const height = canvas.clientHeight || 240;
  canvas.width = Math.floor(width * dpr);
  canvas.height = Math.floor(height * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = "rgba(0,0,0,0.15)";
  ctx.fillRect(0, 0, width, height);

  if (!points.length) {
    ctx.fillStyle = "#8aa0a8";
    ctx.fillText("暂无曲线数据", 16, 28);
    return;
  }

  const pad = { l: 42, r: 12, t: 16, b: 24 };
  const series = [
    { key: "equityUsd", color: "#3dffb0" },
    { key: "dailyPnl", color: "#3de0ff" },
    { key: "totalExposureUsd", color: "#ffb347" },
  ];
  const values = points.flatMap((p) => series.map((s) => Number(p[s.key] || 0)));
  let min = Math.min(...values);
  let max = Math.max(...values);
  if (min === max) {
    min -= 1;
    max += 1;
  }
  const x = (i) => pad.l + (i / Math.max(1, points.length - 1)) * (width - pad.l - pad.r);
  const y = (v) => pad.t + (1 - (v - min) / (max - min)) * (height - pad.t - pad.b);

  ctx.strokeStyle = "rgba(61,224,255,0.12)";
  ctx.lineWidth = 1;
  for (let i = 0; i < 4; i += 1) {
    const yy = pad.t + ((height - pad.t - pad.b) * i) / 3;
    ctx.beginPath();
    ctx.moveTo(pad.l, yy);
    ctx.lineTo(width - pad.r, yy);
    ctx.stroke();
  }

  const px = (i) => (points.length === 1 ? (pad.l + width - pad.r) / 2 : x(i));
  ctx.beginPath();
  points.forEach((p, i) => {
    const xx = px(i);
    const yy = y(Number(p.equityUsd || 0));
    if (i === 0) ctx.moveTo(xx, yy);
    else ctx.lineTo(xx, yy);
  });
  ctx.lineTo(px(points.length - 1), height - pad.b);
  ctx.lineTo(px(0), height - pad.b);
  ctx.closePath();
  ctx.fillStyle = "rgba(61, 255, 176, 0.2)";
  ctx.fill();

  for (const s of series) {
    ctx.beginPath();
    points.forEach((p, i) => {
      const xx = px(i);
      const yy = y(Number(p[s.key] || 0));
      if (i === 0) ctx.moveTo(xx, yy);
      else ctx.lineTo(xx, yy);
    });
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.key === "equityUsd" ? 2.6 : 2;
    ctx.shadowColor = s.color;
    ctx.shadowBlur = 8;
    if (points.length > 1) ctx.stroke();
    points.forEach((p, i) => {
      const xx = px(i);
      const yy = y(Number(p[s.key] || 0));
      ctx.beginPath();
      ctx.fillStyle = s.color;
      ctx.arc(xx, yy, points.length === 1 ? 5 : 2.4, 0, Math.PI * 2);
      ctx.fill();
    });
    ctx.shadowBlur = 0;
  }
  if (points.length === 1) {
    ctx.fillStyle = "#8aa0a8";
    ctx.font = "12px Noto Sans SC, sans-serif";
    ctx.fillText("已记录当前点，后续同步会连成曲线", pad.l, height - 8);
  }

  ctx.fillStyle = "#8aa0a8";
  ctx.font = "11px Share Tech Mono, monospace";
  ctx.fillText(max.toFixed(2), 6, pad.t + 8);
  ctx.fillText(min.toFixed(2), 6, height - pad.b);
}

function render() {
  const data = ui.data;
  if (!data) return;
  const snap = data.snapshot || {};
  const status = statusOf(data);
  els.statusPill.className = `status-pill ${status.key === "live" ? "" : status.key}`;
  els.statusText.textContent = status.text;
  const ago = data.demo ? "预览心跳" : `${data.secondsSinceLastSync ?? "--"}秒前同步`;
  els.heartbeatText.textContent = ago;
  const lat = snap.risk?.latency || {};
  els.latencyText.textContent = `延迟 ${lat.p50 ?? "--"} / ${lat.p95 ?? "--"} ms`;
  els.modeText.textContent = `MODE ${(snap.mode || data.source || "--").toUpperCase()}`;

  const pnl = Number(snap.risk?.dailyPnl || 0);
  animateNumber(els.pnlValue, pnl, 3);
  els.pnlValue.classList.toggle("neg", pnl < 0);
  const lastEq = data.equityHistory?.at(-1)?.equityUsd ?? snap.equityUsd ?? snap.risk?.totalExposureUsd ?? 0;
  animateNumber(els.equityValue, lastEq, 2);

  renderGauges(snap);
  renderPositions(snap);
  renderRadar(snap);
  renderFilters();
  renderJobs(data.jobs || snap.recentJobs || []);
  els.seriesCount.textContent = `${(data.equityHistory || []).length} 点`;
  drawChart(data.equityHistory || []);
  els.latencyStrip.textContent = `订单延迟 latest ${lat.latest ?? "--"} ms · p50 ${lat.p50 ?? "--"} · p95 ${lat.p95 ?? "--"} · max ${lat.max ?? "--"} · 样本 ${lat.count ?? 0}`;
  els.sourceNote.textContent = data.demo
    ? "Demo / 预览模式 · 等待 ArbDesk 首次 POST /api/telemetry"
    : data.isLive
      ? "LIVE / 实盘运行中"
      : "LIVE 数据已接入 · 信号中断，等待下一次推送";
}

function applyLive(data) {
  maybeChime(data.jobs || data.snapshot?.recentJobs || []);
  ui.data = data;
  ui.lastSyncLocal = Date.now();
  render();
}

async function poll() {
  try {
    const res = await fetch("/api/live", { cache: "no-store" });
    if (!res.ok) throw new Error("live fetch failed");
    applyLive(await res.json());
  } catch (error) {
    els.statusPill.className = "status-pill stale";
    els.statusText.textContent = "信号中断";
    els.heartbeatText.textContent = "拉取失败";
  }
}

function connectStream() {
  try {
    const es = new EventSource("/api/stream");
    es.onmessage = (event) => {
      try {
        applyLive(JSON.parse(event.data));
      } catch {
        /* ignore malformed frames */
      }
    };
    es.onerror = () => {
      es.close();
    };
  } catch {
    /* polling remains active */
  }
}

els.audioBtn.setAttribute("aria-pressed", ui.audioOn ? "true" : "false");
els.audioBtn.textContent = ui.audioOn ? "音效 开" : "音效 关";
els.audioBtn.onclick = () => {
  ui.audioOn = !ui.audioOn;
  localStorage.setItem("arbdesk-audio", ui.audioOn ? "1" : "0");
  els.audioBtn.setAttribute("aria-pressed", ui.audioOn ? "true" : "false");
  els.audioBtn.textContent = ui.audioOn ? "音效 开" : "音效 关";
  if (ui.audioOn) beep();
};

window.addEventListener("resize", () => {
  if (ui.data) drawChart(ui.data.equityHistory || []);
});

document.querySelectorAll(".mobile-nav a").forEach((link) => {
  link.addEventListener("click", (event) => {
    const id = link.getAttribute("href")?.slice(1);
    const target = id ? document.getElementById(id) : null;
    if (!target) return;
    event.preventDefault();
    const topbar = document.querySelector(".topbar");
    const offset = (topbar?.offsetHeight || 0) + 8;
    const top = target.getBoundingClientRect().top + window.scrollY - offset;
    window.scrollTo({ top, behavior: "smooth" });
  });
});

setInterval(() => {
  document.querySelectorAll("[data-until]").forEach((node) => {
    node.textContent = `倒计时 ${countdown(node.dataset.until)}`;
  });
  if (ui.data && !ui.data.demo && ui.data.receivedAt) {
    const sec = Math.max(0, Math.round((Date.now() - ui.data.receivedAt) / 1000));
    els.heartbeatText.textContent = `${sec}秒前同步`;
  }
}, 1000);

poll();
connectStream();
setInterval(poll, 3000);
