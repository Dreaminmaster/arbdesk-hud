import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { buildDemoPayload } from "./demo.js";
import { createStore, ingestTelemetry } from "./store.js";
import { EQUITY_KEEP, JOB_KEEP, LIVE_STALE_MS, extractToken, stripSensitive, timingSafeEqual } from "./util.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "..", "public");
const PORT = Number(process.env.PORT || 3000);
const WRITE_TOKEN = String(process.env.TELEMETRY_WRITE_TOKEN || "").trim();

let storePromise = null;
const sseClients = new Set();

function getStore() {
  if (!storePromise) {
    storePromise = createStore().catch((error) => {
      storePromise = null;
      throw error;
    });
  }
  return storePromise;
}

function writeAuthorized(req) {
  if (!WRITE_TOKEN) return true;
  const provided = extractToken(req);
  return Boolean(provided) && timingSafeEqual(provided, WRITE_TOKEN);
}

async function buildLivePayload() {
  const store = await getStore();
  const stored = await store.getSnapshot();
  const now = Date.now();

  if (!stored) {
    const demo = buildDemoPayload(now);
    return {
      source: "demo",
      demo: true,
      live: false,
      isLive: false,
      secondsSinceLastSync: null,
      lastSyncAt: null,
      receivedAt: null,
      snapshot: stripSensitive(demo),
      jobs: stripSensitive(demo.recentJobs),
      equityHistory: demo.equityHistory,
      fundingEvents: demo.fundingEvents || [],
      store: store.kind,
      writeProtected: Boolean(WRITE_TOKEN),
    };
  }

  const secondsSinceLastSync = Math.max(0, Math.round((now - stored.receivedAt) / 1000));
  const isLive = now - stored.receivedAt <= LIVE_STALE_MS;
  const jobs = await store.listJobs(JOB_KEEP);
  const equityHistory = await store.listEquity(EQUITY_KEEP);
  const snapshot = stripSensitive(stored.payload);

  return {
    source: "live",
    demo: false,
    live: true,
    isLive,
    secondsSinceLastSync,
    lastSyncAt: stored.payload?.at || new Date(stored.receivedAt).toISOString(),
    receivedAt: stored.receivedAt,
    snapshot,
    jobs: stripSensitive(jobs),
    equityHistory,
    fundingEvents: stripSensitive(stored.payload?.fundingEvents || []),
    store: store.kind,
    writeProtected: Boolean(WRITE_TOKEN),
  };
}

function broadcast(payload) {
  const data = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch {
      sseClients.delete(res);
    }
  }
}

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Telemetry-Token");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

app.get("/api/health", async (_req, res) => {
  try {
    const store = await getStore();
    const stored = await store.getSnapshot();
    res.json({
      ok: true,
      store: store.kind,
      live: Boolean(stored),
      writeProtected: Boolean(WRITE_TOKEN),
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get("/api/live", async (_req, res) => {
  try {
    res.json(await buildLivePayload());
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.get("/api/stream", async (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();
  sseClients.add(res);
  try {
    res.write(`data: ${JSON.stringify(await buildLivePayload())}\n\n`);
  } catch (error) {
    res.write(`data: ${JSON.stringify({ error: error.message })}\n\n`);
  }
  const heartbeat = setInterval(() => {
    res.write(`event: ping\ndata: ${Date.now()}\n\n`);
  }, 15000);
  req.on("close", () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
  });
});

app.post("/api/telemetry", async (req, res) => {
  if (!writeAuthorized(req)) {
    return res.status(401).json({ ok: false, error: "unauthorized" });
  }
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return res.status(400).json({ ok: false, error: "expected telemetry object" });
  }
  try {
    const store = await getStore();
    const result = await ingestTelemetry(store, body);
    const live = await buildLivePayload();
    broadcast(live);
    res.json({
      ok: true,
      receivedAt: result.receivedAt,
      jobsMerged: result.jobCount,
      live: true,
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: error.message });
  }
});

app.use(express.static(publicDir, { extensions: ["html"] }));
app.get("*", (_req, res) => {
  res.sendFile(path.join(publicDir, "index.html"));
});

export default app;

if (!process.env.VERCEL) {
  getStore()
    .then((store) => {
      app.listen(PORT, "0.0.0.0", () => {
        console.log(`ArbDesk HUD listening on 0.0.0.0:${PORT} store=${store.kind} writeProtected=${Boolean(WRITE_TOKEN)}`);
      });
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
