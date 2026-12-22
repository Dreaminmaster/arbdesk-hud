import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LIVE_STALE_MS } from "../server/util.js";
import { runBlobConcurrencyTest } from "./blob-concurrency.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, "..");
const port = 18080 + Math.floor(Math.random() * 200);
const dataDir = path.join("/tmp", `arbdesk-smoke-${port}`);
fs.mkdirSync(dataDir, { recursive: true });

const child = spawn(process.execPath, ["server/index.js"], {
  cwd: root,
  env: {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    TELEMETRY_WRITE_TOKEN: "",
    DATABASE_URL: "",
    BLOB_READ_WRITE_TOKEN: "",
  },
  stdio: ["ignore", "pipe", "pipe"],
});

let output = "";
child.stdout.on("data", (chunk) => {
  output += chunk.toString();
});
child.stderr.on("data", (chunk) => {
  output += chunk.toString();
});

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForBoot() {
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return;
    } catch {
      /* retry */
    }
    await wait(150);
  }
  throw new Error(`server did not boot\n${output}`);
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

try {
  if (!process.env.LIVE_STALE_MS) {
    assert(LIVE_STALE_MS === 20 * 60 * 1000, `expected default LIVE_STALE_MS of 20 minutes, got ${LIVE_STALE_MS}`);
  }
  await runBlobConcurrencyTest();
  await waitForBoot();

  const demo = await fetch(`http://127.0.0.1:${port}/api/live`).then((r) => r.json());
  assert(demo.demo === true, "expected demo mode before ingest");
  assert(Array.isArray(demo.jobs) && demo.jobs.length > 0, "demo jobs missing");
  assert(Array.isArray(demo.equityHistory) && demo.equityHistory.length > 0, "demo equity missing");

  const sample = JSON.parse(fs.readFileSync(path.join(root, "fixtures/live-okx-status.json"), "utf8"));
  const posted = await fetch(`http://127.0.0.1:${port}/api/telemetry`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(sample),
  }).then((r) => r.json());
  assert(posted.ok === true, `ingest failed: ${JSON.stringify(posted)}`);

  const live = await fetch(`http://127.0.0.1:${port}/api/live`).then((r) => r.json());
  assert(live.demo === false, "expected live mode after ingest");
  assert(live.source === "live", "source should be live");
  assert(live.snapshot.positions?.[0]?.route === "VVV/USDT", "live position missing");
  assert(live.jobs.some((job) => job.id === sample.recentJobs[0].id), "job history missing opened job");
  assert(live.jobs.some((job) => job.id === sample.recentJobs[1].id), "job history missing trimmed job");
  assert(live.equityHistory.length >= 1, "equity series missing");
  assert(live.snapshot.positions[0].accounts == null, "accounts should be stripped");

  const richer = {
    ...sample,
    at: new Date().toISOString(),
    recentJobs: [
      {
        ...sample.recentJobs[0],
        tickets: [
          { id: "leg-1", side: "buy", symbol: "VVV/USDT", kind: "spot", qty: 0.6, filled: 0.6, price: 29.13, average: 29.13, feeCost: 0.017, status: "closed", role: "trade", latencyMs: 312 },
        ],
      },
    ],
  };
  await fetch(`http://127.0.0.1:${port}/api/telemetry`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(richer),
  });
  const merged = await fetch(`http://127.0.0.1:${port}/api/live`).then((r) => r.json());
  const opened = merged.jobs.find((job) => job.id === sample.recentJobs[0].id);
  assert(opened?.tickets?.length === 1, "tickets should merge onto existing job");
  assert(merged.jobs.some((job) => job.id === sample.recentJobs[1].id), "older trimmed job should remain");

  const home = await fetch(`http://127.0.0.1:${port}/`);
  const html = await home.text();
  assert(html.includes("套利作战控制台"), "homepage missing HUD title");

  console.log("smoke ok", { port, jobs: merged.jobs.length, equity: merged.equityHistory.length });
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  child.kill("SIGTERM");
}
