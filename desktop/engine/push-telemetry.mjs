import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ensureDataDir, resolveDataDir } from "./lib/paths.mjs";

const folder = ensureDataDir(resolveDataDir());
const envPath = join(folder, "telemetry.env");
const statusPath = join(folder, "live-okx-status.json");
const INTERVAL_MS = 60_000;
const MAX_AGE_MS = 90_000;

function loadEnv() {
  const env = {
    TELEMETRY_URL: process.env.TELEMETRY_URL || "",
    TELEMETRY_WRITE_TOKEN: process.env.TELEMETRY_WRITE_TOKEN || "",
  };
  try {
    for (const line of readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
      if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  } catch {}
  return env;
}

const { TELEMETRY_URL, TELEMETRY_WRITE_TOKEN } = loadEnv();
if (!TELEMETRY_URL || !TELEMETRY_WRITE_TOKEN) {
  console.log(`[${new Date().toISOString()}] FATAL missing TELEMETRY_URL or TELEMETRY_WRITE_TOKEN`);
  process.exit(1);
}

const ts = () => new Date().toISOString();

async function push() {
  let body;
  try {
    body = readFileSync(statusPath, "utf8");
  } catch (e) {
    console.log(`[${ts()}] skip status unreadable: ${e.code || e.message}`);
    return;
  }
  let snap;
  try {
    snap = JSON.parse(body);
  } catch {
    console.log(`[${ts()}] skip status not valid JSON (mid-write?)`);
    return;
  }
  const at = Date.parse(snap?.at);
  const age = Number.isFinite(at) ? Date.now() - at : Infinity;
  if (age > MAX_AGE_MS) {
    console.log(`[${ts()}] skip stale snapshot age=${Number.isFinite(age) ? Math.round(age / 1000) + "s" : "unknown"}`);
    return;
  }
  try {
    const res = await fetch(TELEMETRY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${TELEMETRY_WRITE_TOKEN}` },
      body,
      signal: AbortSignal.timeout(20_000),
    });
    let info = "";
    try {
      const j = await res.json();
      info = j && j.ok ? ` jobsMerged=${j.jobsMerged}` : ` error=${j?.error ?? ""}`;
    } catch {}
    console.log(`[${ts()}] ${res.ok ? "ok" : "fail"} ${res.status} snapshotAt=${snap.at}${info}`);
  } catch (e) {
    console.log(`[${ts()}] error ${e.name || ""} ${e.message || e}`);
  }
}

console.log(`[${ts()}] push-telemetry started pid=${process.pid} target=${TELEMETRY_URL}`);
await push();
setInterval(push, INTERVAL_MS);
