import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

import { logRows, metricRows, redact, spanRows } from "./ingest.mjs";

const DAY = 86_400_000;
const WEEK = 7 * DAY;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS raw (
  id INTEGER PRIMARY KEY, received_at INTEGER NOT NULL, signal TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE, body TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS raw_received ON raw (received_at);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, name TEXT NOT NULL, session TEXT, local_session TEXT,
  repo TEXT, prompt_id TEXT, agent_id TEXT, tool TEXT, tool_input TEXT, attrs TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_session ON events (session, ts);
CREATE INDEX IF NOT EXISTS events_name ON events (name, ts);
CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
CREATE TABLE IF NOT EXISTS points (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL,
  session TEXT, local_session TEXT, repo TEXT, attrs TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS points_session ON points (session, metric);
CREATE INDEX IF NOT EXISTS points_metric ON points (metric, ts);
CREATE INDEX IF NOT EXISTS points_ts ON points (ts);
CREATE INDEX IF NOT EXISTS points_repo ON points (repo);
CREATE TABLE IF NOT EXISTS spans (
  trace_id TEXT NOT NULL, span_id TEXT NOT NULL, parent_id TEXT, name TEXT NOT NULL,
  start INTEGER NOT NULL, end INTEGER NOT NULL, session TEXT, local_session TEXT, repo TEXT,
  attrs TEXT NOT NULL, PRIMARY KEY (trace_id, span_id));
CREATE INDEX IF NOT EXISTS spans_session ON spans (session, start);
CREATE INDEX IF NOT EXISTS spans_start ON spans (start);
CREATE TABLE IF NOT EXISTS weekly (
  week INTEGER NOT NULL, repo TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL,
  PRIMARY KEY (week, repo, metric));
CREATE TABLE IF NOT EXISTS prs (
  repo TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
  session TEXT, tier TEXT, created_at INTEGER NOT NULL, ready_at INTEGER, merged_at INTEGER,
  merge_sha TEXT, deployed_at INTEGER, deploy_checked_at INTEGER, send_backs INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL,
  updated_at INTEGER NOT NULL, PRIMARY KEY (repo, number));
CREATE INDEX IF NOT EXISTS prs_session ON prs (session);
CREATE TABLE IF NOT EXISTS sync (repo TEXT PRIMARY KEY, synced_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
`;

export const RETENTION = { rawDays: 30, rowDays: 365 };

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  foldRepoCase(db);
  return db;
}

// One-time: rows stored before repo keys were lowercased fold onto the lowercase key. Delete
// once every deployed database has the repo_case_folded meta row.
function foldRepoCase(db) {
  if (db.prepare("SELECT 1 FROM meta WHERE key = 'repo_case_folded'").get()) return;
  inTransaction(db, () => {
    // Where both casings hold a row, keep the newest PR and the oldest sync time (so the next
    // sync re-fetches what either missed).
    db.exec(`DELETE FROM prs WHERE EXISTS (SELECT 1 FROM prs o
      WHERE lower(o.repo) = lower(prs.repo) AND o.number = prs.number AND o.repo <> prs.repo
        AND (o.updated_at > prs.updated_at OR (o.updated_at = prs.updated_at AND o.rowid > prs.rowid)))`);
    db.exec(`DELETE FROM sync WHERE EXISTS (SELECT 1 FROM sync o
      WHERE lower(o.repo) = lower(sync.repo) AND o.repo <> sync.repo
        AND (o.synced_at < sync.synced_at OR (o.synced_at = sync.synced_at AND o.rowid > sync.rowid)))`);
    for (const table of ["events", "points", "spans", "prs", "sync"]) {
      db.exec(`UPDATE ${table} SET repo = lower(repo) WHERE repo <> lower(repo)`);
    }
    // "AND true" keeps SQLite from reading ON CONFLICT as a join constraint of the SELECT.
    db.exec(`INSERT INTO weekly (week, repo, metric, value)
      SELECT week, lower(repo), metric, value FROM weekly WHERE repo <> lower(repo) AND true
      ON CONFLICT DO UPDATE SET value = value + excluded.value`);
    db.exec("DELETE FROM weekly WHERE repo <> lower(repo)");
    db.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('repo_case_folded', 1)");
  });
}

export function openReadOnly(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec("PRAGMA query_only = 1;");
  return db;
}

const json = (value) => JSON.stringify(value);
const weekOf = (ts) => Math.floor(ts / WEEK) * WEEK;

export function inTransaction(db, work) {
  db.exec("BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const SIGNALS = {
  logs: (db, body) => {
    const insert = db.prepare(`INSERT INTO events
      (ts, name, session, local_session, repo, prompt_id, agent_id, tool, tool_input, attrs)
      VALUES (:ts, :name, :session, :localSession, :repo, :promptId, :agentId, :tool, :toolInput, :attrs)`);
    for (const r of logRows(body)) {
      insert.run({
        ts: r.ts,
        name: r.name,
        session: r.session,
        localSession: r.localSession,
        repo: r.repo,
        promptId: r.promptId,
        agentId: r.agentId,
        tool: r.attrs.tool_name ?? null,
        toolInput: r.attrs.tool_input ?? null,
        attrs: json(r.attrs),
      });
    }
  },
  metrics: (db, body) => {
    const insert =
      db.prepare(`INSERT INTO points (ts, metric, value, session, local_session, repo, attrs)
      VALUES (:ts, :metric, :value, :session, :localSession, :repo, :attrs)`);
    const rollup = db.prepare(`INSERT INTO weekly (week, repo, metric, value) VALUES (?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET value = value + excluded.value`);
    for (const r of metricRows(body)) {
      insert.run({
        ts: r.ts,
        metric: r.metric,
        value: r.value,
        session: r.session,
        localSession: r.localSession,
        repo: r.repo,
        attrs: json(r.attrs),
      });
      rollup.run(weekOf(r.ts), r.repo ?? "", r.metric, r.value);
    }
  },
  traces: (db, body) => {
    const insert = db.prepare(`INSERT OR REPLACE INTO spans
      (trace_id, span_id, parent_id, name, start, end, session, local_session, repo, attrs)
      VALUES (:traceId, :spanId, :parentId, :name, :start, :end, :session, :localSession, :repo, :attrs)`);
    for (const r of spanRows(body)) {
      insert.run({
        traceId: r.traceId,
        spanId: r.spanId,
        parentId: r.parentId,
        name: r.name,
        start: r.start,
        end: r.end,
        session: r.session,
        localSession: r.localSession,
        repo: r.repo,
        attrs: json(r.attrs),
      });
    }
  },
};

export const SIGNAL_NAMES = Object.keys(SIGNALS);

export function ingest(db, signal, text, now = Date.now()) {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object") throw new SyntaxError("not a JSON object");
  const body = redact(parsed);
  const hash = createHash("sha256").update(`${signal}\n${text}`).digest("hex");
  return inTransaction(db, () => {
    const stored = db
      .prepare("INSERT OR IGNORE INTO raw (received_at, signal, hash, body) VALUES (?, ?, ?, ?)")
      .run(now, signal, hash, json(body));
    if (!stored.changes) return false;
    SIGNALS[signal](db, body);
    return true;
  });
}

export function prune(db, now = Date.now(), retention = RETENTION) {
  const rawBefore = now - retention.rawDays * DAY;
  const rowsBefore = now - retention.rowDays * DAY;
  inTransaction(db, () => {
    db.prepare("DELETE FROM raw WHERE received_at < ?").run(rawBefore);
    db.prepare("DELETE FROM events WHERE ts < ?").run(rowsBefore);
    db.prepare("DELETE FROM points WHERE ts < ?").run(rowsBefore);
    db.prepare("DELETE FROM spans WHERE start < ?").run(rowsBefore);
    db.prepare(
      "INSERT INTO meta (key, value) VALUES ('pruned_at', ?) ON CONFLICT DO UPDATE SET value = excluded.value",
    ).run(now);
  });
}

export function prunedAt(db) {
  return db.prepare("SELECT value FROM meta WHERE key = 'pruned_at'").get()?.value ?? 0;
}
