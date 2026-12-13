import { DatabaseSync } from "node:sqlite";

import { logRows, metricRows, spanRows } from "./ingest.mjs";

const DAY = 86_400_000;
const WEEK = 7 * DAY;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS raw (
  id INTEGER PRIMARY KEY, received_at INTEGER NOT NULL, signal TEXT NOT NULL, body TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, name TEXT NOT NULL, session TEXT, local_session TEXT,
  repo TEXT, prompt_id TEXT, agent_id TEXT, attrs TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS events_session ON events (session, ts);
CREATE INDEX IF NOT EXISTS events_name ON events (name, ts);
CREATE TABLE IF NOT EXISTS points (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL,
  session TEXT, local_session TEXT, repo TEXT, attrs TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS points_session ON points (session, metric);
CREATE INDEX IF NOT EXISTS points_metric ON points (metric, ts);
CREATE TABLE IF NOT EXISTS spans (
  trace_id TEXT NOT NULL, span_id TEXT NOT NULL, parent_id TEXT, name TEXT NOT NULL,
  start INTEGER NOT NULL, end INTEGER NOT NULL, session TEXT, local_session TEXT, repo TEXT,
  attrs TEXT NOT NULL, PRIMARY KEY (trace_id, span_id));
CREATE INDEX IF NOT EXISTS spans_session ON spans (session, start);
CREATE TABLE IF NOT EXISTS weekly (
  week INTEGER NOT NULL, repo TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL,
  PRIMARY KEY (week, repo, metric));
CREATE TABLE IF NOT EXISTS prs (
  repo TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
  session TEXT, tier TEXT, created_at INTEGER NOT NULL, ready_at INTEGER, merged_at INTEGER,
  merge_sha TEXT, deployed_at INTEGER, send_backs INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL,
  updated_at INTEGER NOT NULL, PRIMARY KEY (repo, number));
CREATE INDEX IF NOT EXISTS prs_session ON prs (session);
CREATE TABLE IF NOT EXISTS sync (repo TEXT PRIMARY KEY, synced_at INTEGER NOT NULL);
`;

export const RETENTION = { rawDays: 30, rowDays: 365 };

export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  return db;
}

export function openReadOnly(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec("PRAGMA query_only = 1;");
  return db;
}

const json = (value) => JSON.stringify(value);
const weekOf = (ts) => Math.floor(ts / WEEK) * WEEK;

function inTransaction(db, work) {
  db.exec("BEGIN");
  try {
    work();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const SIGNALS = {
  logs: (db, body) => {
    const insert = db.prepare(
      "INSERT INTO events (ts, name, session, local_session, repo, prompt_id, agent_id, attrs) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const r of logRows(body)) {
      insert.run(
        r.ts,
        r.name,
        r.session,
        r.localSession,
        r.repo,
        r.promptId,
        r.agentId,
        json(r.attrs),
      );
    }
  },
  metrics: (db, body) => {
    const insert = db.prepare(
      "INSERT INTO points (ts, metric, value, session, local_session, repo, attrs) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const rollup = db.prepare(
      "INSERT INTO weekly (week, repo, metric, value) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET value = value + excluded.value",
    );
    for (const r of metricRows(body)) {
      insert.run(r.ts, r.metric, r.value, r.session, r.localSession, r.repo, json(r.attrs));
      rollup.run(weekOf(r.ts), r.repo ?? "", r.metric, r.value);
    }
  },
  traces: (db, body) => {
    const insert = db.prepare(
      "INSERT OR REPLACE INTO spans (trace_id, span_id, parent_id, name, start, end, session, local_session, repo, attrs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const r of spanRows(body)) {
      insert.run(
        r.traceId,
        r.spanId,
        r.parentId,
        r.name,
        r.start,
        r.end,
        r.session,
        r.localSession,
        r.repo,
        json(r.attrs),
      );
    }
  },
};

export const SIGNAL_NAMES = Object.keys(SIGNALS);

export function ingest(db, signal, text, now = Date.now()) {
  const body = JSON.parse(text);
  inTransaction(db, () => {
    db.prepare("INSERT INTO raw (received_at, signal, body) VALUES (?, ?, ?)").run(
      now,
      signal,
      text,
    );
    SIGNALS[signal](db, body);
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
  });
}
