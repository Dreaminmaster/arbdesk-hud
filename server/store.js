import fs from "node:fs";
import path from "node:path";
import pg from "pg";
import { EQUITY_KEEP, JOB_KEEP, clone, deriveEquityUsd, jobSortTs, mergeJob, nowMs, toMs } from "./util.js";

const BLOB_PATH = "arbdesk-hud/state.json";
const BLOB_JOB_KEEP = 200;
const BLOB_EQUITY_KEEP = 500;

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS snapshots (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  payload TEXT NOT NULL,
  received_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  sort_ts BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS equity (
  at BIGINT PRIMARY KEY,
  daily_pnl DOUBLE PRECISION,
  total_exposure_usd DOUBLE PRECISION,
  equity_usd DOUBLE PRECISION
);
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_sort_ts_idx ON jobs (sort_ts DESC);
`;

function resolveSqlitePath() {
  const preferred = process.env.DATA_DIR
    ? path.join(process.env.DATA_DIR, "arbdesk.sqlite")
    : path.join(process.cwd(), "data", "arbdesk.sqlite");
  try {
    fs.mkdirSync(path.dirname(preferred), { recursive: true });
    fs.accessSync(path.dirname(preferred), fs.constants.W_OK);
    return preferred;
  } catch {
    const fallback = path.join("/tmp", "arbdesk-data", "arbdesk.sqlite");
    fs.mkdirSync(path.dirname(fallback), { recursive: true });
    return fallback;
  }
}

class SqliteStore {
  constructor(DatabaseSync) {
    this.kind = "sqlite";
    this.db = new DatabaseSync(resolveSqlitePath());
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA_SQL);
  }

  async getSnapshot() {
    const row = this.db.prepare("SELECT payload, received_at FROM snapshots WHERE id = 1").get();
    if (!row) return null;
    return { payload: JSON.parse(row.payload), receivedAt: Number(row.received_at) };
  }

  async saveSnapshot(payload, receivedAt) {
    this.db
      .prepare(
        `INSERT INTO snapshots (id, payload, received_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, received_at = excluded.received_at`
      )
      .run(JSON.stringify(payload), receivedAt);
  }

  async getJob(id) {
    const row = this.db.prepare("SELECT payload FROM jobs WHERE id = ?").get(id);
    return row ? JSON.parse(row.payload) : null;
  }

  async upsertJob(job, sortTs, updatedAt) {
    this.db
      .prepare(
        `INSERT INTO jobs (id, payload, sort_ts, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, sort_ts = excluded.sort_ts, updated_at = excluded.updated_at`
      )
      .run(job.id, JSON.stringify(job), sortTs, updatedAt);
  }

  async listJobs(limit = JOB_KEEP) {
    return this.db
      .prepare("SELECT payload FROM jobs ORDER BY sort_ts DESC, updated_at DESC LIMIT ?")
      .all(limit)
      .map((row) => JSON.parse(row.payload));
  }

  async trimJobs(keep = JOB_KEEP) {
    this.db
      .prepare(
        `DELETE FROM jobs WHERE id NOT IN (
           SELECT id FROM jobs ORDER BY sort_ts DESC, updated_at DESC LIMIT ?
         )`
      )
      .run(keep);
  }

  async upsertEquity(point) {
    this.db
      .prepare(
        `INSERT INTO equity (at, daily_pnl, total_exposure_usd, equity_usd) VALUES (?, ?, ?, ?)
         ON CONFLICT(at) DO UPDATE SET
           daily_pnl = excluded.daily_pnl,
           total_exposure_usd = excluded.total_exposure_usd,
           equity_usd = excluded.equity_usd`
      )
      .run(point.at, point.dailyPnl, point.totalExposureUsd, point.equityUsd);
  }

  async listEquity(limit = EQUITY_KEEP) {
    return this.db
      .prepare("SELECT at, daily_pnl, total_exposure_usd, equity_usd FROM equity ORDER BY at DESC LIMIT ?")
      .all(limit)
      .map((row) => ({
        at: Number(row.at),
        dailyPnl: Number(row.daily_pnl),
        totalExposureUsd: Number(row.total_exposure_usd),
        equityUsd: Number(row.equity_usd),
      }))
      .reverse();
  }

  async trimEquity(keep = EQUITY_KEEP) {
    this.db
      .prepare(
        `DELETE FROM equity WHERE at NOT IN (
           SELECT at FROM equity ORDER BY at DESC LIMIT ?
         )`
      )
      .run(keep);
  }
}

class PostgresStore {
  constructor(connectionString) {
    this.kind = "postgres";
    const needsSsl = /sslmode=require/i.test(connectionString) || process.env.PGSSLMODE === "require";
    this.pool = new pg.Pool({
      connectionString,
      ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
      max: 4,
    });
  }

  async init() {
    await this.pool.query(SCHEMA_SQL);
  }

  async getSnapshot() {
    const { rows } = await this.pool.query("SELECT payload, received_at FROM snapshots WHERE id = 1");
    if (!rows[0]) return null;
    return { payload: JSON.parse(rows[0].payload), receivedAt: Number(rows[0].received_at) };
  }

  async saveSnapshot(payload, receivedAt) {
    await this.pool.query(
      `INSERT INTO snapshots (id, payload, received_at) VALUES (1, $1, $2)
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, received_at = EXCLUDED.received_at`,
      [JSON.stringify(payload), receivedAt]
    );
  }

  async getJob(id) {
    const { rows } = await this.pool.query("SELECT payload FROM jobs WHERE id = $1", [id]);
    return rows[0] ? JSON.parse(rows[0].payload) : null;
  }

  async upsertJob(job, sortTs, updatedAt) {
    await this.pool.query(
      `INSERT INTO jobs (id, payload, sort_ts, updated_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, sort_ts = EXCLUDED.sort_ts, updated_at = EXCLUDED.updated_at`,
      [job.id, JSON.stringify(job), sortTs, updatedAt]
    );
  }

  async listJobs(limit = JOB_KEEP) {
    const { rows } = await this.pool.query(
      "SELECT payload FROM jobs ORDER BY sort_ts DESC, updated_at DESC LIMIT $1",
      [limit]
    );
    return rows.map((row) => JSON.parse(row.payload));
  }

  async trimJobs(keep = JOB_KEEP) {
    await this.pool.query(
      `DELETE FROM jobs WHERE id NOT IN (
         SELECT id FROM jobs ORDER BY sort_ts DESC, updated_at DESC LIMIT $1
       )`,
      [keep]
    );
  }

  async upsertEquity(point) {
    await this.pool.query(
      `INSERT INTO equity (at, daily_pnl, total_exposure_usd, equity_usd) VALUES ($1, $2, $3, $4)
       ON CONFLICT (at) DO UPDATE SET
         daily_pnl = EXCLUDED.daily_pnl,
         total_exposure_usd = EXCLUDED.total_exposure_usd,
         equity_usd = EXCLUDED.equity_usd`,
      [point.at, point.dailyPnl, point.totalExposureUsd, point.equityUsd]
    );
  }

  async listEquity(limit = EQUITY_KEEP) {
    const { rows } = await this.pool.query(
      "SELECT at, daily_pnl, total_exposure_usd, equity_usd FROM equity ORDER BY at DESC LIMIT $1",
      [limit]
    );
    return rows
      .map((row) => ({
        at: Number(row.at),
        dailyPnl: Number(row.daily_pnl),
        totalExposureUsd: Number(row.total_exposure_usd),
        equityUsd: Number(row.equity_usd),
      }))
      .reverse();
  }

  async trimEquity(keep = EQUITY_KEEP) {
    await this.pool.query(
      `DELETE FROM equity WHERE at NOT IN (
         SELECT at FROM equity ORDER BY at DESC LIMIT $1
       )`,
      [keep]
    );
  }
}

function emptyBlobState() {
  return {
    snapshot: null,
    jobs: [],
    equity: [],
    lastIngestAt: null,
  };
}

function blobToken() {
  return String(process.env.BLOB_READ_WRITE_TOKEN || "").trim();
}

function isBlobNotFound(error) {
  const name = String(error?.name || "");
  const message = String(error?.message || error || "");
  return name === "BlobNotFoundError" || /not found/i.test(message) || error?.status === 404 || error?.statusCode === 404;
}

function alternateBlobAccess(error, current) {
  const message = String(error?.message || error || "").toLowerCase();
  if (error?.name === "BlobAccessError" || /failed to fetch blob: 403/i.test(message) || /failed to fetch blob: 401/i.test(message)) {
    return current === "private" ? "public" : "private";
  }
  if (!message) return null;
  const mentionsMode = message.includes("private") || message.includes("public") || message.includes("access");
  if (!mentionsMode) return null;
  if (
    message.includes("private store") ||
    message.includes("requires private") ||
    message.includes("must be private") ||
    message.includes("cannot use public") ||
    message.includes("use { access: 'private'") ||
    message.includes('use { access: "private"') ||
    (message.includes("private") && message.includes("access") && current === "public")
  ) {
    return "private";
  }
  if (
    message.includes("public store") ||
    message.includes("requires public") ||
    message.includes("must be public") ||
    message.includes("cannot use private") ||
    message.includes("use { access: 'public'") ||
    message.includes('use { access: "public"') ||
    (message.includes("public") && message.includes("access") && current === "private")
  ) {
    return "public";
  }
  if (message.includes("store") && (message.includes("private") || message.includes("public"))) {
    return current === "private" ? "public" : "private";
  }
  return null;
}

function cloneBlobState(state) {
  return clone(state) || emptyBlobState();
}

async function consumeStreamTextOnce(stream) {
  if (!stream) return "";
  // Consume the ReadableStream exactly once. Never reuse a Response or stream.
  return await new Response(stream).text();
}

async function cancelStream(stream) {
  if (!stream || typeof stream.cancel !== "function") return;
  try {
    await stream.cancel();
  } catch {
    /* already closed or locked */
  }
}

class BlobStore {
  constructor(blobModule = null) {
    this.kind = "blob";
    this.blobModule = blobModule;
    this.access = process.env.BLOB_ACCESS || "public";
    if (this.access !== "private" && this.access !== "public") this.access = "public";
    this.queue = Promise.resolve();
    this.lastState = null;
    this.readInflight = null;
  }

  enqueue(task) {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  blobOptions(extra = {}) {
    const token = blobToken();
    return token ? { ...extra, token } : extra;
  }

  async withAccessRetry(operation) {
    try {
      return await operation(this.access);
    } catch (error) {
      const flipped = alternateBlobAccess(error, this.access);
      if (!flipped || flipped === this.access) throw error;
      this.access = flipped;
      return await operation(this.access);
    }
  }

  async loadBlobModule() {
    if (this.blobModule) return this.blobModule;
    return import("@vercel/blob");
  }

  parseBlobState(payload) {
    if (!payload) return emptyBlobState();
    const parsed = JSON.parse(payload);
    return {
      snapshot: parsed?.snapshot || null,
      jobs: Array.isArray(parsed?.jobs) ? parsed.jobs : [],
      equity: Array.isArray(parsed?.equity) ? parsed.equity : [],
      lastIngestAt: parsed?.lastIngestAt ?? null,
    };
  }

  async readBlobText(blob, access) {
    if (typeof blob.get === "function") {
      const result = await blob.get(BLOB_PATH, this.blobOptions({ access, useCache: false }));
      if (!result) return null;
      if (result.statusCode === 304) {
        return this.lastState ? JSON.stringify(this.lastState) : null;
      }
      if (result.statusCode && result.statusCode !== 200) {
        await cancelStream(result.stream);
        return null;
      }
      return await consumeStreamTextOnce(result.stream);
    }

    const meta = await blob.head(BLOB_PATH, this.blobOptions());
    const headers = { Accept: "application/json" };
    if (access === "private") {
      headers.Authorization = `Bearer ${blobToken()}`;
    }
    const url = new URL(meta.url);
    url.searchParams.set("t", String(Date.now()));
    const response = await fetch(url, { cache: "no-store", headers });
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`blob read failed: ${response.status}`);
    }
    return await response.text();
  }

  async loadStateFromBlob() {
    const blob = await this.loadBlobModule();
    try {
      const payload = await this.withAccessRetry((access) => this.readBlobText(blob, access));
      return this.parseBlobState(payload);
    } catch (error) {
      if (isBlobNotFound(error)) return emptyBlobState();
      throw error;
    }
  }

  rememberState(state) {
    this.lastState = cloneBlobState(state);
    return cloneBlobState(this.lastState);
  }

  fallbackState(error) {
    if (this.lastState) return cloneBlobState(this.lastState);
    throw error;
  }

  async readState() {
    if (!this.readInflight) {
      let pending;
      pending = Promise.resolve()
        .then(() => this.loadStateFromBlob())
        .then((state) => this.rememberState(state))
        .catch((error) => this.fallbackState(error))
        .finally(() => {
          if (this.readInflight === pending) this.readInflight = null;
        });
      this.readInflight = pending;
    }

    try {
      return cloneBlobState(await this.readInflight);
    } catch (error) {
      return this.fallbackState(error);
    }
  }

  async readStateForWrite() {
    if (this.readInflight) {
      try {
        await this.readInflight;
      } catch {
        /* write path does its own fresh read */
      }
    }
    try {
      return this.rememberState(await this.loadStateFromBlob());
    } catch (error) {
      return this.fallbackState(error);
    }
  }

  async writeState(state) {
    const blob = await this.loadBlobModule();
    const json = JSON.stringify(state);
    const putOnce = async (access, cacheControlMaxAge) =>
      blob.put(
        BLOB_PATH,
        json,
        this.blobOptions({
          access,
          addRandomSuffix: false,
          allowOverwrite: true,
          contentType: "application/json",
          cacheControlMaxAge,
        })
      );

    try {
      await this.withAccessRetry((access) => putOnce(access, 0));
    } catch (error) {
      const message = String(error?.message || error || "").toLowerCase();
      if (message.includes("cache") || message.includes("maxage") || message.includes("1 minute") || message.includes("60")) {
        await this.withAccessRetry((access) => putOnce(access, 60));
      } else {
        throw error;
      }
    }
    this.rememberState(state);
  }

  normalizeJobs(jobs) {
    return [...jobs].sort((a, b) => Number(b.sortTs) - Number(a.sortTs) || Number(b.updatedAt) - Number(a.updatedAt));
  }

  normalizeEquity(points) {
    return [...points].sort((a, b) => Number(a.at) - Number(b.at));
  }

  async getSnapshot() {
    const state = await this.readState();
    if (!state.snapshot) return null;
    return {
      payload: state.snapshot.payload,
      receivedAt: Number(state.snapshot.receivedAt),
    };
  }

  async saveSnapshot(payload, receivedAt) {
    return this.enqueue(async () => {
      const state = await this.readStateForWrite();
      state.snapshot = { payload, receivedAt };
      state.lastIngestAt = receivedAt;
      await this.writeState(state);
    });
  }

  async getJob(id) {
    const state = await this.readState();
    const row = state.jobs.find((job) => String(job.id) === String(id));
    return row ? row.payload : null;
  }

  async upsertJob(job, sortTs, updatedAt) {
    return this.enqueue(async () => {
      const state = await this.readStateForWrite();
      const next = {
        id: String(job.id),
        payload: job,
        sortTs,
        updatedAt,
      };
      const index = state.jobs.findIndex((row) => String(row.id) === String(job.id));
      if (index >= 0) state.jobs[index] = next;
      else state.jobs.push(next);
      state.jobs = this.normalizeJobs(state.jobs).slice(0, BLOB_JOB_KEEP);
      await this.writeState(state);
    });
  }

  async listJobs(limit = JOB_KEEP) {
    const state = await this.readState();
    return this.normalizeJobs(state.jobs)
      .slice(0, Math.min(limit, BLOB_JOB_KEEP))
      .map((row) => row.payload);
  }

  async trimJobs(keep = JOB_KEEP) {
    return this.enqueue(async () => {
      const state = await this.readStateForWrite();
      state.jobs = this.normalizeJobs(state.jobs).slice(0, Math.min(keep, BLOB_JOB_KEEP));
      await this.writeState(state);
    });
  }

  async upsertEquity(point) {
    return this.enqueue(async () => {
      const state = await this.readStateForWrite();
      const next = {
        at: point.at,
        dailyPnl: point.dailyPnl,
        totalExposureUsd: point.totalExposureUsd,
        equityUsd: point.equityUsd,
      };
      const index = state.equity.findIndex((row) => Number(row.at) === Number(point.at));
      if (index >= 0) state.equity[index] = next;
      else state.equity.push(next);
      state.equity = this.normalizeEquity(state.equity).slice(-BLOB_EQUITY_KEEP);
      await this.writeState(state);
    });
  }

  async listEquity(limit = EQUITY_KEEP) {
    const state = await this.readState();
    return this.normalizeEquity(state.equity)
      .slice(-Math.min(limit, BLOB_EQUITY_KEEP))
      .map((row) => ({
        at: Number(row.at),
        dailyPnl: Number(row.dailyPnl),
        totalExposureUsd: Number(row.totalExposureUsd),
        equityUsd: Number(row.equityUsd),
      }));
  }

  async trimEquity(keep = EQUITY_KEEP) {
    return this.enqueue(async () => {
      const state = await this.readStateForWrite();
      state.equity = this.normalizeEquity(state.equity).slice(-Math.min(keep, BLOB_EQUITY_KEEP));
      await this.writeState(state);
    });
  }
}

export { BlobStore };

export async function createStore() {
  if (process.env.DATABASE_URL) {
    const store = new PostgresStore(process.env.DATABASE_URL);
    await store.init();
    return store;
  }
  if (process.env.BLOB_READ_WRITE_TOKEN) {
    return new BlobStore();
  }
  const { DatabaseSync } = await import("node:sqlite");
  return new SqliteStore(DatabaseSync);
}

export async function ingestTelemetry(store, raw) {
  const receivedAt = nowMs();
  const snapshot = clone(raw) || {};
  snapshot.at = snapshot.at || new Date(receivedAt).toISOString();
  const atMs = toMs(snapshot.at) || receivedAt;

  const incomingJobs = Array.isArray(snapshot.recentJobs) ? snapshot.recentJobs : [];
  for (const job of incomingJobs) {
    if (!job || !job.id) continue;
    const previous = await store.getJob(String(job.id));
    const stamped = {
      ...job,
      id: String(job.id),
      created: job.created || previous?.created || snapshot.at || receivedAt,
      ended: job.ended || previous?.ended || snapshot.at || receivedAt,
    };
    const merged = mergeJob(previous, stamped);
    await store.upsertJob(merged, jobSortTs(merged, receivedAt), receivedAt);
  }
  await store.trimJobs(JOB_KEEP);

  const equityPoints = Array.isArray(snapshot.equityHistory) ? snapshot.equityHistory : [];
  for (const point of equityPoints) {
    const at = toMs(point.at);
    if (!at) continue;
    await store.upsertEquity({
      at,
      dailyPnl: Number(point.dailyPnl ?? point.pnl ?? 0),
      totalExposureUsd: Number(point.totalExposureUsd ?? point.exposure ?? 0),
      equityUsd: Number(point.equityUsd ?? point.equity ?? 0),
    });
  }

  const latestEquity = (await store.listEquity(1)).at(-1);
  const equityAt = latestEquity && latestEquity.at === atMs ? receivedAt : atMs;
  await store.upsertEquity({
    at: equityAt,
    dailyPnl: Number(snapshot?.risk?.dailyPnl ?? 0),
    totalExposureUsd: Number(snapshot?.risk?.totalExposureUsd ?? 0),
    equityUsd: deriveEquityUsd(snapshot),
  });
  await store.trimEquity(EQUITY_KEEP);

  const persisted = { ...snapshot };
  delete persisted.equityHistory;
  await store.saveSnapshot(persisted, receivedAt);
  return { receivedAt, jobCount: incomingJobs.length };
}
