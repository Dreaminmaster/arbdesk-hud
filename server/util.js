import crypto from "node:crypto";

export const JOB_KEEP = 300;
export const EQUITY_KEEP = 1000;
const DEFAULT_LIVE_STALE_MS = 20 * 60 * 1000;

function readLiveStaleMs() {
  const raw = process.env.LIVE_STALE_MS;
  if (raw == null || String(raw).trim() === "") return DEFAULT_LIVE_STALE_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LIVE_STALE_MS;
}

export const LIVE_STALE_MS = readLiveStaleMs();

export function nowMs() {
  return Date.now();
}

export function toMs(value) {
  if (value == null || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

export function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

export function timingSafeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) {
    crypto.timingSafeEqual(left, left);
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

export function extractToken(req) {
  const header = String(req.headers.authorization || "");
  if (header.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
  const alt = req.headers["x-telemetry-token"];
  if (alt) return String(alt).trim();
  if (req.query?.token) return String(req.query.token).trim();
  return "";
}

export function stripSensitive(value) {
  if (Array.isArray(value)) return value.map(stripSensitive);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, nested] of Object.entries(value)) {
    if (key === "accounts" || key === "apiKey" || key === "secret" || key === "password") continue;
    out[key] = stripSensitive(nested);
  }
  return out;
}

export function jobSortTs(job, fallback) {
  return (
    toMs(job?.ended) ||
    toMs(job?.created) ||
    toMs(job?.updated) ||
    toMs(job?.at) ||
    fallback
  );
}

export function deriveEquityUsd(snapshot) {
  if (Number.isFinite(Number(snapshot?.equityUsd))) return Number(snapshot.equityUsd);
  const balances = snapshot?.balances;
  if (balances && typeof balances === "object") {
    if (Number.isFinite(Number(balances.equityUsd))) return Number(balances.equityUsd);
    if (Number.isFinite(Number(balances.totalUsd))) return Number(balances.totalUsd);
    let sum = 0;
    let found = false;
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (Number.isFinite(Number(node.total)) && (node.USDT != null || node.totalUsd != null || "free" in node)) {
        sum += Number(node.total);
        found = true;
        return;
      }
      if (Number.isFinite(Number(node.USDT))) {
        sum += Number(node.USDT);
        found = true;
        return;
      }
      for (const child of Object.values(node)) walk(child);
    };
    walk(balances);
    if (found) return sum;
  }
  const exposure = num(snapshot?.risk?.totalExposureUsd);
  const pnl = num(snapshot?.risk?.dailyPnl);
  return exposure + pnl;
}

export function mergeJob(previous, incoming) {
  if (!previous) return clone(incoming);
  const merged = { ...previous, ...incoming };
  if (!incoming.tickets && previous.tickets) merged.tickets = previous.tickets;
  if (!incoming.legs && previous.legs) merged.legs = previous.legs;
  if (!incoming.byVenue && previous.byVenue) merged.byVenue = previous.byVenue;
  if (!incoming.delta && previous.delta) merged.delta = previous.delta;
  return merged;
}
