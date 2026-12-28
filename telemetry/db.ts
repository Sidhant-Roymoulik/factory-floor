import { createHash } from "node:crypto";
import { statfsSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQLInputValue } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

import { logRows, metricRows, redact, spanRows } from "./ingest.ts";
import type { Otlp } from "./ingest.ts";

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
CREATE INDEX IF NOT EXISTS events_share ON events (session, ts, name);
CREATE INDEX IF NOT EXISTS events_name ON events (name, ts);
CREATE INDEX IF NOT EXISTS events_ts ON events (ts);
CREATE INDEX IF NOT EXISTS events_share_facts ON events (session, name, ts, tool,
  json_extract(attrs, '$.duration_ms'), json_extract(attrs, '$.source'));
CREATE TABLE IF NOT EXISTS points (
  id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL,
  session TEXT, local_session TEXT, repo TEXT, attrs TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS points_share ON points (session, metric, ts, value);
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
  updated_at INTEGER NOT NULL, fix_tag TEXT, fix_synced_at INTEGER, PRIMARY KEY (repo, number));
CREATE INDEX IF NOT EXISTS prs_session ON prs (session);
CREATE TABLE IF NOT EXISTS sync (repo TEXT PRIMARY KEY, synced_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS pruned (session TEXT PRIMARY KEY, until INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS scored (
  repo TEXT NOT NULL, number INTEGER NOT NULL, session TEXT NOT NULL, scored_at INTEGER NOT NULL,
  synced_at INTEGER, PRIMARY KEY (repo, number));
CREATE TABLE IF NOT EXISTS verdicts (
  repo TEXT NOT NULL, number INTEGER NOT NULL, tag TEXT NOT NULL, rule TEXT NOT NULL,
  evidence TEXT NOT NULL, pointer TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS verdicts_run ON verdicts (repo, number);
CREATE INDEX IF NOT EXISTS verdicts_tag ON verdicts (tag);
CREATE VIEW IF NOT EXISTS patterns AS
  SELECT v.tag, count(DISTINCT s.session) AS sessions,
    (SELECT count(DISTINCT session) FROM scored) AS scored, count(DISTINCT s.repo) AS projects,
    group_concat(DISTINCT s.repo) AS repos, max(s.scored_at) AS last_scored
  FROM verdicts v JOIN scored s USING (repo, number) GROUP BY v.tag;
`;

export const RETENTION = { rawDays: 7, rowDays: 45, scoreDays: 365 };

export function openDb(path: string) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  addFixColumns(db);
  foldRepoCase(db);
  dropOldIndexes(db);
  return db;
}

// One-time: a database from before the fix columns gains them, and the next sync re-reads the PRs
// changed since the improvement loop began, so its fixes fill them. Delete once every deployed
// database has the columns.
const LOOP_BEGAN = Date.parse("2026-12-16T00:00:00Z");
function addFixColumns(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM pragma_table_info('prs') WHERE name = 'fix_tag'").get()) return;
  inTransaction(db, () => {
    db.exec("ALTER TABLE prs ADD COLUMN fix_tag TEXT");
    db.exec("ALTER TABLE prs ADD COLUMN fix_synced_at INTEGER");
    db.prepare("UPDATE sync SET synced_at = min(synced_at, ?)").run(LOOP_BEGAN);
  });
}

// One-time: rows stored before repo keys were lowercased fold onto the lowercase key. Delete
// once every deployed database has the repo_case_folded meta row.
function foldRepoCase(db: DatabaseSync) {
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

// One-time: indexes that ones on a PR's share of its session replaced. Delete once every deployed
// database has dropped them.
function dropOldIndexes(db: DatabaseSync) {
  for (const name of ["events_session", "events_facts", "points_session"])
    db.exec(`DROP INDEX IF EXISTS ${name}`);
}

export function openReadOnly(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec("PRAGMA query_only = 1;");
  return db;
}

const json = (value: unknown) => JSON.stringify(value);
const weekOf = (ts: number) => Math.floor(ts / WEEK) * WEEK;

export function inTransaction<T>(db: DatabaseSync, work: () => T): T {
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
  logs: (db: DatabaseSync, body: Otlp) => {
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
        tool: (r.attrs.tool_name as SQLInputValue | undefined) ?? null,
        toolInput: (r.attrs.tool_input as SQLInputValue | undefined) ?? null,
        attrs: json(r.attrs),
      });
    }
  },
  metrics: (db: DatabaseSync, body: Otlp) => {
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
  traces: (db: DatabaseSync, body: Otlp) => {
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

export type Signal = keyof typeof SIGNALS;
export const SIGNAL_NAMES = Object.keys(SIGNALS) as Signal[];

export function ingest(db: DatabaseSync, signal: Signal, text: string, now = Date.now()) {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== "object") throw new SyntaxError("not a JSON object");
  const body = redact(parsed) as Otlp;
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

// Rows per DELETE. A raw row holds a whole payload, so far fewer of them take as long.
const BATCH = { raw: 50, events: 500, points: 500, spans: 500 };
const PAUSE = 50;

// node:sqlite blocks the server while it runs, so a prune deletes in small batches and lets waiting
// requests in between them. A prune cut short leaves pruned_at alone, so a later request resumes it.
export async function prune(db: DatabaseSync, now = Date.now()) {
  const rowsBefore = now - RETENTION.rowDays * DAY;
  // Kept with each delete, so no reader sums a session's rows without knowing that some are gone.
  const mark = db.prepare(`INSERT INTO pruned (session, until) VALUES (?, ?)
    ON CONFLICT DO UPDATE SET until = max(until, excluded.until)`);
  for (const [table, time, session, before] of [
    ["raw", "received_at", "NULL", now - RETENTION.rawDays * DAY],
    ["events", "ts", "session", rowsBefore],
    ["points", "ts", "session", rowsBefore],
    ["spans", "start", "session", rowsBefore],
  ] as const) {
    const batch = db.prepare(
      `DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE ${time} < ? LIMIT ${BATCH[table]})
        RETURNING ${session} AS session, ${time} AS time`,
    );
    const deleteBatch = () =>
      inTransaction(db, () => {
        const rows = batch.all(before) as { session: string | null; time: number }[];
        const until = new Map<string, number>();
        for (const row of rows)
          if (row.session) until.set(row.session, Math.max(row.time, until.get(row.session) ?? 0));
        for (const entry of until) mark.run(...entry);
        return rows.length;
      });
    while (deleteBatch() === BATCH[table]) await sleep(PAUSE);
  }
  const scoresBefore = now - RETENTION.scoreDays * DAY;
  inTransaction(db, () => {
    db.prepare(
      "DELETE FROM verdicts WHERE (repo, number) IN (SELECT repo, number FROM scored WHERE scored_at < ?)",
    ).run(scoresBefore);
    db.prepare("DELETE FROM scored WHERE scored_at < ?").run(scoresBefore);
    db.prepare(
      "INSERT INTO meta (key, value) VALUES ('pruned_at', ?) ON CONFLICT DO UPDATE SET value = excluded.value",
    ).run(now);
  });
}

export function prunedAt(db: DatabaseSync): number {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'pruned_at'").get();
  return (row?.value as number | undefined) ?? 0;
}

export type Disk = { used: number; reusable: number; total: number };

/** The database's volume in bytes, or null when it can't be read. `reusable` is the part of `used`
 * that deleted rows left free inside the file: SQLite fills it before the file grows. */
export function diskUse(db: DatabaseSync, statfs = statfsSync): Disk | null {
  try {
    const { bsize, blocks, bfree, bavail } = statfs(dirname(db.location()!));
    const used = (blocks - bfree) * bsize;
    const total = used + bavail * bsize;
    const { reusable } = db
      .prepare(
        "SELECT freelist_count * page_size AS reusable FROM pragma_freelist_count, pragma_page_size",
      )
      .get() as { reusable: number };
    return total > 0 ? { used, reusable, total } : null;
  } catch {
    return null;
  }
}

const REPO = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
export const TAG = /^(?=.{1,100}$)[a-z0-9][a-z0-9._-]*(:[a-z0-9._-]+)*$/;
const matches = (value: unknown, re: RegExp) => typeof value === "string" && re.test(value);
const MAX_VERDICTS = 20;
// One line of text: a field the loop quotes into a PR body must not break out of its line.
const text = (value: unknown, max: number) =>
  typeof value === "string" &&
  value.trim() &&
  value.length <= max &&
  !/[\x00-\x1f\x7f]/.test(value);

// What's wrong with one scored run, as POST /verdicts sends it; null when it is fine.
export type Verdict = { tag: string; rule: string; evidence: string; pointer: string };
export type Run = { repo: string; number: number; syncedAt?: number | null; verdicts: Verdict[] };

export function runProblem(run: Record<string, any>) {
  if (!matches(run.repo, REPO)) return "repo is owner/name";
  if (!Number.isInteger(run.number) || run.number < 1) return "number is a PR number";
  if (run.syncedAt != null && !Number.isInteger(run.syncedAt)) return "syncedAt is epoch ms";
  if (!Array.isArray(run.verdicts) || run.verdicts.length > MAX_VERDICTS)
    return `verdicts is a list of at most ${MAX_VERDICTS}`;
  for (const v of run.verdicts) {
    if (!v || typeof v !== "object") return "each verdict is an object";
    if (!matches(v.tag, TAG))
      return `tag "${String(v.tag).slice(0, 100)}" is lowercase slugs joined by colons`;
    if (!text(v.rule, 200)) return "rule is up to 200 characters";
    if (!text(v.evidence, 300)) return "evidence is up to 300 characters";
    if (!text(v.pointer, 500)) return "pointer is up to 500 characters";
  }
  return null;
}

// Stores one run's verdicts, replacing any from an earlier scoring of the same PR. A run with
// no verdicts is stored too: it is the denominator of every rate. The session comes from the
// synced PR, never from the caller; false when no synced PR has one.
export function recordVerdicts(db: DatabaseSync, run: Run, now = Date.now()) {
  const repo = run.repo.toLowerCase();
  const session = db
    .prepare("SELECT session FROM prs WHERE repo = ? AND number = ?")
    .get(repo, run.number)?.session as string | null | undefined;
  if (!session) return false;
  return inTransaction(db, () => {
    db.prepare(
      `INSERT INTO scored (repo, number, session, scored_at, synced_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET session = excluded.session, scored_at = excluded.scored_at,
        synced_at = excluded.synced_at`,
    ).run(repo, run.number, session, now, run.syncedAt ?? null);
    db.prepare("DELETE FROM verdicts WHERE repo = ? AND number = ?").run(repo, run.number);
    const insert = db.prepare(
      "INSERT INTO verdicts (repo, number, tag, rule, evidence, pointer) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const v of run.verdicts)
      insert.run(repo, run.number, v.tag, v.rule, v.evidence, v.pointer);
    return true;
  });
}
