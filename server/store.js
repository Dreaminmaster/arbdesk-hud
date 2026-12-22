import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import pg from "pg";
import { EQUITY_KEEP, JOB_KEEP, clone, deriveEquityUsd, jobSortTs, mergeJob, nowMs, toMs } from "./util.js";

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
  constructor() {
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

export async function createStore() {
  if (process.env.DATABASE_URL) {
    const store = new PostgresStore(process.env.DATABASE_URL);
    await store.init();
    return store;
  }
  return new SqliteStore();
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
