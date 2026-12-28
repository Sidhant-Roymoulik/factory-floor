import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import type { statfsSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { gzipSync } from "node:zlib";

import { parseArgs, query } from "../files/.claude/skills/telemetry-query/telemetry-query.mts";
import { bearerOk, finishLogin, sessionCookie, signedInLogin } from "./auth.ts";
import { PAGES, diskPanel, duration, idleAxis, kindOf, render } from "./dashboard.ts";
import type { PagePath } from "./dashboard.ts";
import {
  RETENTION,
  diskUse,
  ingest,
  openDb,
  openReadOnly,
  prune,
  prunedAt,
  recordVerdicts,
  runProblem,
} from "./db.ts";
import {
  FIX_LABEL,
  deployTime,
  fixTag,
  prRow,
  sessionFromBody,
  syncRepo,
  tierFromBody,
} from "./github.ts";
import { keptToolFields, logRows, metricRows, redact, spanRows } from "./ingest.ts";
import {
  BLUEPRINT,
  costBy,
  IDLE,
  inbox,
  loopPrs,
  MEASURED,
  median,
  mergedPrs,
  patterns,
  recentPrs,
  scoring,
  stageOfTag,
  summary,
  timeline,
  weeklyCostPerPr,
} from "./metrics.ts";
import { readOnlyProblem, runQuery } from "./query.ts";
import { configFromEnv, createApp } from "./server.ts";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { SQLInputValue } from "node:sqlite";
import type { Otlp } from "./ingest.ts";
import type { Run, Signal } from "./db.ts";
import type { MergedPr, PrRecord } from "./metrics.ts";

type Row = Record<string, any>;
const asFetch = (fake: (url: string | URL | Request) => Promise<unknown>) =>
  fake as unknown as typeof fetch;
const portOf = (server: Server) => (server.address() as AddressInfo).port;

const fixture = (name: string) =>
  readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), "utf8");
const body = (name: string) => redact(JSON.parse(fixture(name))) as Otlp;
const SESSION = "01FIXTURESESSION0000000";
const REPO = "example/demo";
const DAY = 86_400_000;
const DROPPED = [
  "user.id",
  "user.email",
  "user.account_id",
  "user.account_uuid",
  "organization.id",
];
const t0 = Math.min(...logRows(body("logs")).map((r) => r.ts));
const iso = (ms: number) => new Date(ms).toISOString();

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "telemetry-"));
  const path = join(dir, "t.db");
  return { path, db: openDb(path), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function loadFixtures(db: DatabaseSync, now = t0) {
  for (const signal of ["logs", "metrics", "traces"] as Signal[])
    ingest(db, signal, fixture(signal), now);
}

const count = (db: DatabaseSync, table: string) =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as Row).n;
const costSum = (db: DatabaseSync, table: string) =>
  (
    db
      .prepare(`SELECT SUM(value) AS v FROM ${table} WHERE metric = 'claude_code.cost.usage'`)
      .get() as Row
  ).v;

function addEvent(
  db: DatabaseSync,
  {
    name,
    session = "s1",
    repo = REPO,
    ts = t0,
  }: { name: string; session?: string; repo?: string; ts?: number },
) {
  db.prepare(
    "INSERT INTO events (ts, name, session, repo, tool, tool_input, attrs) VALUES (?, ?, ?, ?, ?, ?, '{}')",
  ).run(ts, name, session, repo, null, null);
}

function addCost(
  db: DatabaseSync,
  {
    session = "s1",
    repo = REPO,
    value = 1,
    attrs = {},
    ts = t0,
  }: { session?: string; repo?: string | null; value?: number; attrs?: object; ts?: number },
) {
  db.prepare(
    "INSERT INTO points (ts, metric, value, session, repo, attrs) VALUES (?, 'claude_code.cost.usage', ?, ?, ?, ?)",
  ).run(ts, value, session, repo, JSON.stringify(attrs));
}

function addPr(
  db: DatabaseSync,
  {
    number,
    session = null,
    repo = REPO,
  }: { number: number; session?: string | null; repo?: string },
) {
  db.prepare(
    `INSERT INTO prs (repo, number, title, url, session, created_at, merged_at, state, updated_at)
     VALUES (?, ?, ?, 'u', ?, ?, ?, 'merged', ?)`,
  ).run(repo, number, `PR ${number}`, session, t0 - 1000, t0, t0);
}

function addFix(
  db: DatabaseSync,
  number: number,
  tag: string,
  syncedAt: number | null,
  mergedAt = syncedAt,
) {
  addPr(db, { number });
  db.prepare(
    "UPDATE prs SET fix_tag = ?, fix_synced_at = ?, merged_at = ?, url = ? WHERE number = ?",
  ).run(tag, syncedAt, mergedAt, `https://github.com/example/demo/pull/${number}?a&"b`, number);
}

function pull(overrides: Row = {}): Row {
  return {
    number: 7,
    title: "Add a thing",
    html_url: "https://github.com/example/demo/pull/7",
    body: `Does a thing.\n\n**Tier:** look, user said yes\n\nhttps://claude.ai/code/session_${SESSION}`,
    state: "closed",
    created_at: iso(t0 + 60_000),
    updated_at: iso(t0 + 400_000),
    merged_at: iso(t0 + 300_000),
    merge_commit_sha: "abc123",
    ...overrides,
  };
}

const label = (event: string, name: string, at: number) => ({
  event,
  label: { name },
  created_at: iso(at),
});
const readyEvents = [
  label("labeled", "ready-to-ship", t0 + 100_000),
  label("unlabeled", "ready-to-ship", t0 + 150_000),
  label("labeled", "ready-to-ship", t0 + 200_000),
  label("unlabeled", "ready-to-ship", t0 + 310_000),
  label("labeled", "other", t0),
];

const RUNS = [
  { name: "Test", conclusion: "success", updated_at: iso(t0 + 305_000) },
  { name: "Check and deploy", conclusion: "failure", updated_at: iso(t0 + 320_000) },
  { name: "Check and deploy", conclusion: "success", updated_at: iso(t0 + 360_000) },
];

function fakeGitHub({
  pulls = [pull()],
  runs = RUNS,
  commits = [],
  calls = [],
}: { pulls?: Row[]; runs?: Row[]; commits?: Row[]; calls?: string[] } = {}) {
  return async (path: string) => {
    calls.push(path);
    if (path.includes("/pulls?")) return pulls;
    if (path.includes("/events")) return readyEvents;
    if (path.includes("/actions/runs")) return { workflow_runs: runs };
    if (path.includes("/commits?")) return commits;
    throw new Error(`unexpected ${path}`);
  };
}

describe("ingest", () => {
  it("reads every signal Claude Code sent, tagged with the session and repo", () => {
    const logs = logRows(body("logs"));
    const points = metricRows(body("metrics"));
    const spans = spanRows(body("traces"));
    assert.deepEqual([...new Set(logs.map((r) => r.name))].sort(), [
      "api_request",
      "assistant_response",
      "managed_settings_resolved",
      "plugin_loaded",
      "subagent_completed",
      "tool_decision",
      "tool_result",
      "user_prompt",
    ]);
    const cost = points.filter((r) => r.metric === "claude_code.cost.usage");
    assert.equal(Math.round(cost.reduce((sum, r) => sum + r.value, 0) * 1e4) / 1e4, 0.2406);
    assert.ok(spans.some((r) => r.name === "claude_code.interaction"));
    for (const row of [...logs, ...points, ...spans]) assert.equal(row.session, SESSION);
    const startup = /^(plugin_loaded|managed_settings_resolved)$/;
    for (const row of [...logs.filter((r) => !startup.test(r.name)), ...points, ...spans]) {
      assert.equal(row.repo, REPO);
    }
  });

  it("drops identity and content from every stored attribute", () => {
    const rows = [
      ...logRows(body("logs")),
      ...metricRows(body("metrics")),
      ...spanRows(body("traces")),
    ];
    for (const row of rows) {
      for (const key of [...DROPPED, "prompt", "prompt_text", "response"]) {
        assert.ok(!(key in row.attrs), `${key} on ${(row as Row).name ?? (row as Row).metric}`);
      }
    }
    const results = logRows(body("logs")).filter((r) => r.name === "tool_result");
    const input = (tool: string) =>
      JSON.parse(results.find((r) => r.attrs.tool_name === tool)!.attrs.tool_input as string);
    assert.deepEqual(input("Bash"), { command: "echo hello" });
    assert.deepEqual(input("Agent"), { subagent_type: "general-purpose" });
  });

  it("drops tool input with no kept field, or that isn't JSON", () => {
    assert.equal(keptToolFields('{"content":"secret"}'), undefined);
    assert.equal(keptToolFields("not json"), undefined);
    assert.equal(keptToolFields('{"file_path":"a.ts","content":"x"}'), '{"file_path":"a.ts"}');
  });

  it("skips a span or metric missing a required field", () => {
    const traces = JSON.parse(fixture("traces"));
    delete traces.resourceSpans[0].scopeSpans[0].spans[0].traceId;
    assert.equal(spanRows(redact(traces) as Otlp).length, spanRows(body("traces")).length - 1);
    const metrics = JSON.parse(fixture("metrics"));
    const first = metrics.resourceMetrics[0].scopeMetrics[0].metrics[0];
    const dropped = (first.sum?.dataPoints ?? []).length;
    delete first.name;
    assert.equal(
      metricRows(redact(metrics) as Otlp).length,
      metricRows(body("metrics")).length - dropped,
    );
  });

  it("skips a record with no timestamp instead of failing the batch", () => {
    const logs = JSON.parse(fixture("logs"));
    const first = logs.resourceLogs[0].scopeLogs[0].logRecords[0];
    delete first.timeUnixNano;
    delete first.observedTimeUnixNano;
    assert.equal(logRows(redact(logs) as Otlp).length, logRows(body("logs")).length - 1);
  });
});

describe("repo keys", () => {
  it("stores a repo under its lowercase name, from telemetry and from the config", () => {
    const { db, cleanup } = tempDb();
    for (const signal of ["logs", "metrics", "traces"] as Signal[]) {
      const mixed = fixture(signal).replaceAll(
        '"stringValue":"example"',
        '"stringValue":"Example"',
      );
      ingest(db, signal, mixed, t0);
    }
    for (const table of ["events", "points", "spans"]) {
      const repos = db
        .prepare(`SELECT DISTINCT repo FROM ${table} WHERE repo IS NOT NULL`)
        .all()
        .map((r) => r.repo);
      assert.deepEqual(repos, [REPO], table);
    }
    cleanup();
    const env = {
      INGEST_TOKEN: "x",
      SESSION_SECRET: "x",
      GITHUB_CLIENT_ID: "x",
      GITHUB_CLIENT_SECRET: "x",
      ALLOWED_LOGIN: "x",
      PUBLIC_ORIGIN: "https://t.example",
      TELEMETRY_REPOS: "Acme/Demo, other/x",
    };
    assert.deepEqual(configFromEnv(env).repos, ["acme/demo", "other/x"]);
  });
});

describe("storage", () => {
  it("keeps the raw payload redacted, and stores a resent batch once", () => {
    const { db, cleanup } = tempDb();
    assert.equal(ingest(db, "metrics", fixture("metrics"), t0), true);
    assert.equal(ingest(db, "metrics", fixture("metrics"), t0 + 5000), false);
    const raw = db.prepare("SELECT body FROM raw").all() as Row[];
    assert.equal(raw.length, 1);
    for (const key of DROPPED) assert.ok(!raw[0].body.includes(`"${key}"`), key);
    assert.ok(!raw[0].body.includes("dev@example.com"));
    const weekly = costSum(db, "weekly");
    assert.ok(Math.abs(costSum(db, "points") - weekly) < 1e-9);
    ingest(db, "metrics", `${fixture("metrics")} `, t0);
    assert.ok(Math.abs(costSum(db, "weekly") - 2 * weekly) < 1e-9);
    cleanup();
  });

  it("drops the indexes an older database has that share indexes replaced", () => {
    const { path, db, cleanup } = tempDb();
    const old = ["events_facts", "events_session", "points_session"];
    for (const name of old) db.exec(`CREATE INDEX ${name} ON ${name.split("_")[0]} (session)`);
    db.close();
    const reopened = openDb(path);
    const left = reopened
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name IN (?, ?, ?)")
      .all(...old);
    assert.deepEqual(left, []);
    reopened.close();
    cleanup();
  });

  it("folds rows stored under a mixed-case repo onto the lowercase one, once", () => {
    const { path, db, cleanup } = tempDb();
    db.exec("DELETE FROM meta WHERE key = 'repo_case_folded'"); // a database from before the fold
    const pr = db.prepare(`INSERT INTO prs (repo, number, title, url, created_at, state, updated_at)
      VALUES (?, ?, ?, 'u', 0, 'merged', ?)`);
    pr.run("Acme/Demo", 1, "stale mixed", 100);
    pr.run("acme/demo", 1, "fresh lower", 200);
    pr.run("Acme/Demo", 2, "fresh mixed", 300);
    pr.run("acme/demo", 2, "stale lower", 50);
    pr.run("Acme/Demo", 3, "only mixed", 0);
    const sync = db.prepare("INSERT INTO sync (repo, synced_at) VALUES (?, ?)");
    sync.run("Acme/Demo", 100);
    sync.run("acme/demo", 200);
    db.exec(`INSERT INTO events (ts, name, repo, attrs) VALUES (0, 'e', 'Acme/Demo', '{}');
      INSERT INTO points (ts, metric, value, repo, attrs) VALUES (0, 'm', 1, 'Acme/Demo', '{}');
      INSERT INTO spans (trace_id, span_id, name, start, end, repo, attrs)
        VALUES ('t', 's', 'n', 0, 0, 'Acme/Demo', '{}')`);
    const weekly = db.prepare(
      "INSERT INTO weekly (week, repo, metric, value) VALUES (0, ?, 'm', ?)",
    );
    weekly.run("acme/demo", 1);
    weekly.run("Acme/Demo", 2);
    weekly.run("ACME/demo", 4);
    db.close();
    for (let open = 0; open < 2; open++) {
      const reopened = openDb(path);
      for (const table of ["events", "points", "spans", "prs", "sync", "weekly"]) {
        const repos = reopened
          .prepare(`SELECT DISTINCT repo FROM ${table}`)
          .all()
          .map((r) => r.repo);
        assert.deepEqual(repos, ["acme/demo"], table);
      }
      const titles = reopened
        .prepare("SELECT number, title FROM prs ORDER BY number")
        .all() as Row[];
      assert.deepEqual(
        titles.map((r) => `${r.number} ${r.title}`),
        ["1 fresh lower", "2 fresh mixed", "3 only mixed"],
      );
      assert.equal((reopened.prepare("SELECT synced_at FROM sync").get() as Row).synced_at, 100);
      assert.equal((reopened.prepare("SELECT value FROM weekly").get() as Row).value, 7);
      reopened.close();
    }
    cleanup();
  });

  it("keeps each table exactly its own number of days, and PRs and weekly sums for good", async () => {
    const { db, cleanup } = tempDb();
    const now = t0;
    const { rawDays, rowDays, scoreDays } = RETENTION;
    const days: Record<string, [string, number]> = {
      raw: ["received_at", rawDays],
      events: ["ts", rowDays],
      points: ["ts", rowDays],
      spans: ["start", rowDays],
      scored: ["scored_at", scoreDays],
    };
    addPr(db, { number: 1, session: "s1" });
    addPr(db, { number: 2, session: "s2" });
    db.exec("INSERT INTO weekly VALUES (0, 'example/demo', 'm', 1)");
    const onAndPastLimit = (table: string) => [
      now - days[table][1] * DAY,
      now - days[table][1] * DAY - 1,
    ];
    for (const ts of onAndPastLimit("raw"))
      db.prepare("INSERT INTO raw (received_at, signal, hash, body) VALUES (?, 'logs', ?, '')").run(
        ts,
        String(ts),
      );
    for (const ts of onAndPastLimit("events")) addEvent(db, { name: "e", ts });
    for (const ts of onAndPastLimit("points")) addCost(db, { ts });
    for (const ts of onAndPastLimit("spans"))
      db.prepare(
        "INSERT INTO spans (trace_id, span_id, name, start, end, attrs) VALUES ('t', ?, 'n', ?, ?, '{}')",
      ).run(String(ts), ts, now);
    onAndPastLimit("scored").forEach((ts, i) => recordVerdicts(db, run(i + 1, [verdict("a")]), ts));

    assert.equal(prunedAt(db), 0);
    await prune(db, now);
    assert.equal(prunedAt(db), now);
    for (const [table, [time]] of Object.entries(days))
      assert.deepEqual(
        db
          .prepare(`SELECT ${time} AS at FROM ${table}`)
          .all()
          .map((r) => r.at),
        [onAndPastLimit(table)[0]],
        table,
      );
    assert.deepEqual(
      db
        .prepare("SELECT number FROM verdicts")
        .all()
        .map((r) => r.number),
      [1],
    );
    assert.equal(count(db, "prs"), 2);
    assert.equal(count(db, "weekly"), 1);
    cleanup();
  });

  it("prunes a large backlog in small batches, and is done only after the last", async (t) => {
    const { path, db, cleanup } = tempDb();
    const rows = 1300;
    addPr(db, { number: 1, session: "s1" });
    db.exec("BEGIN");
    for (let i = 0; i < rows; i++) {
      addEvent(db, { name: "e", ts: i });
      db.prepare("INSERT INTO raw (received_at, signal, hash, body) VALUES (0, 'logs', ?, ?)").run(
        String(i),
        "x".repeat(10_000),
      );
    }
    db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)");
    let walPeak = 0;
    let turns = 0;
    const between = setInterval(() => {
      turns++;
      walPeak = Math.max(walPeak, statSync(`${path}-wal`).size);
      if (count(db, "raw") + count(db, "events")) assert.equal(prunedAt(db), 0);
      const [pr] = mergedPrs(db, { from: 0 });
      assert.equal(Boolean(pr.expired), count(db, "events") < rows, "half-deleted, so no figure");
    }, 1);
    t.after(() => clearInterval(between));
    const pruning = prune(db, t0);
    assert.ok(count(db, "raw") > rows / 2, "the first batch leaves most rows");
    await pruning;
    clearInterval(between);
    assert.equal(count(db, "raw") + count(db, "events"), 0);
    assert.equal(prunedAt(db), t0);
    assert.ok(turns > 10, "other work runs between batches");
    assert.ok(walPeak < 8e6, `the WAL stays small, not ${walPeak} bytes`);
    assert.ok(diskUse(db)!.reusable > 10e6, "the freed pages count as reusable");
    cleanup();
  });

  it("reads the volume's size, and gives null when it can't", () => {
    const { db, cleanup } = tempDb();
    const statfs = (sizes: object) => (() => sizes) as unknown as typeof statfsSync;
    const sizes = { bsize: 4096, blocks: 1000, bfree: 400, bavail: 350 };
    assert.deepEqual(diskUse(db, statfs(sizes)), {
      used: 600 * 4096,
      reusable: 0,
      total: 950 * 4096,
    });
    assert.equal(diskUse(db, statfs({ bsize: 4096, blocks: 0, bfree: 0, bavail: 0 })), null);
    const failing = (() => {
      throw new Error("ENOSYS");
    }) as unknown as typeof statfsSync;
    assert.equal(diskUse(db, failing), null);
    assert.equal(diskUse(openDb(":memory:")), null);
    cleanup();
  });
});

const verdict = (tag: unknown, extra: Row = {}) => ({
  tag,
  rule: "factory.md: Think first",
  evidence: "Began editing before reading the skill",
  pointer: "event 1",
  ...extra,
});
const run = (number: number, verdicts: Row[], extra: Row = {}) =>
  ({
    repo: "Example/Demo",
    number,
    syncedAt: t0,
    verdicts,
    ...extra,
  }) as Run;

describe("verdicts", () => {
  it("accepts a well-formed run and names each problem with a bad one", () => {
    assert.equal(runProblem(run(1, [verdict("skipped-skill:review")])), null);
    assert.equal(runProblem(run(1, [], { syncedAt: null })), null);
    const long = (n: number) => "x".repeat(n);
    assert.equal(
      runProblem(run(1, [verdict(long(100))], { repo: `${long(100)}/${long(100)}` })),
      null,
    );
    const bad: [Row, RegExp][] = [
      [{ repo: "nope" }, /repo/],
      [{ repo: "" }, /repo/],
      [{ repo: 5 }, /repo/],
      [{ repo: `${long(101)}/a` }, /repo/],
      [{ repo: `a/${long(101)}` }, /repo/],
      [{ number: 0 }, /number/],
      [{ number: 1.5 }, /number/],
      [{ syncedAt: "soon" }, /syncedAt/],
      [{ verdicts: "none" }, /verdicts/],
      [{ verdicts: Array.from({ length: 21 }, () => verdict("a")) }, /verdicts/],
      [{ verdicts: [null] }, /object/],
      [{ verdicts: [verdict("Has Caps")] }, /tag/],
      [{ verdicts: [verdict("trailing:")] }, /tag/],
      [{ verdicts: [verdict(long(101))] }, /tag/],
      [{ verdicts: [verdict(7)] }, /tag/],
      [{ verdicts: [verdict("a", { rule: "" })] }, /rule/],
      [{ verdicts: [verdict("a", { rule: long(201) })] }, /rule/],
      [{ verdicts: [verdict("a", { evidence: long(301) })] }, /evidence/],
      [{ verdicts: [verdict("a", { evidence: "one\n\ntwo" })] }, /evidence/],
      [{ verdicts: [verdict("a", { rule: "a\tb" })] }, /rule/],
      [{ verdicts: [verdict("a", { pointer: "p\r" })] }, /pointer/],
      [{ verdicts: [verdict("a", { pointer: 3 })] }, /pointer/],
    ];
    for (const [change, message] of bad)
      assert.match(runProblem(run(1, [], change)) ?? "", message);
  });

  it("refuses a run with no synced PR or no session, taking the session from the PR", () => {
    const { db, cleanup } = tempDb();
    assert.equal(recordVerdicts(db, run(1, [verdict("a")])), false);
    addPr(db, { number: 1 });
    assert.equal(recordVerdicts(db, run(1, [verdict("a")])), false);
    addPr(db, { number: 2, session: "real" });
    assert.equal(recordVerdicts(db, run(2, [verdict("a")], { session: "forged" })), true);
    assert.deepEqual(
      db
        .prepare("SELECT repo, number, session FROM scored")
        .all()
        .map((r) => ({ ...r })),
      [{ repo: REPO, number: 2, session: "real" }],
    );
    assert.equal(count(db, "verdicts"), 1);
    cleanup();
  });

  it("replaces a rescored run, counts distinct sessions per tag, and keeps clean runs", async () => {
    const { db, cleanup } = tempDb();
    for (const [number, session] of [
      [1, "s1"],
      [2, "s1"],
      [3, "s2"],
      [4, "s4"],
    ] as [number, string][])
      addPr(db, { number, session });
    recordVerdicts(db, run(1, [verdict("skipped-skill:review"), verdict("rule:no-diagram")]), t0);
    recordVerdicts(db, run(1, [verdict("skipped-skill:review")]), t0 + 1);
    recordVerdicts(db, run(2, [verdict("skipped-skill:review")]), t0 + 2);
    recordVerdicts(db, run(3, [verdict("skipped-skill:review")]), t0 + 3);
    recordVerdicts(db, run(4, []), t0 + 4);
    assert.equal(count(db, "verdicts"), 3);
    assert.equal(count(db, "scored"), 4);
    assert.deepEqual(
      patterns(db).map((p) => ({ ...p })),
      [
        {
          tag: "skipped-skill:review",
          sessions: 2,
          repos: REPO,
          since_fix: 2,
          scored_since_fix: 3,
          fix_number: null,
          fix_url: null,
          fix_synced_at: null,
        },
      ],
    );
    await prune(db, t0 + 365 * DAY + 3);
    assert.equal(count(db, "scored"), 2);
    assert.deepEqual(
      db
        .prepare("SELECT number FROM verdicts ORDER BY number")
        .all()
        .map((r) => r.number),
      [3],
    );
    cleanup();
  });

  it("lists every tag, most sessions first, ties by tag", () => {
    const { db, cleanup } = tempDb();
    const tags = ["m", "l", "k", "j", "i", "h", "g", "f", "e", "d", "c", "b"];
    tags.forEach((tag, i) => {
      addPr(db, { number: i + 1, session: `s${i}` });
      recordVerdicts(db, run(i + 1, [verdict(tag)]), t0);
    });
    addPr(db, { number: 99, session: "extra" });
    recordVerdicts(db, run(99, [verdict("m")]), t0);
    assert.deepEqual(
      patterns(db).map((p) => p.tag),
      ["m", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l"],
    );
    cleanup();
  });
});

describe("fixes", () => {
  const fixPull = (overrides: Row = {}) =>
    pull({
      labels: [{ name: FIX_LABEL }],
      body: "Tag: blocked:guard:push-pipe\n\nx",
      ...overrides,
    });
  const lock = [{ commit: { committer: { date: iso(t0 + 299_000) } } }];

  it("reads a tag only from the first line of a labeled PR, and only a well-formed one", () => {
    const tag = "blocked:guard:push-pipe";
    const cases: [Row, string | null][] = [
      [{}, tag],
      [{ body: `Tag: ${tag}` }, tag],
      [{ body: `Tag: ${tag}\r\n\r\nx` }, tag],
      [{ body: `- \`Tag: ${tag}\`\n- **Pattern:** x` }, tag],
      [{ body: `\`Tag: ${tag}\n` }, null],
      [{ labels: [] }, null],
      [{ labels: undefined }, null],
      [{ labels: [{ name: "factory-revert" }] }, null],
      [{ body: null }, null],
      [{ body: `Fixes it.\nTag: ${tag}` }, null],
      [{ body: `Tag: ${tag} and more` }, null],
      [{ body: "Tag: <script>alert(1)</script>" }, null],
      [{ body: `Tag: ${"x".repeat(101)}` }, null],
    ];
    for (const [change, want] of cases)
      assert.equal(fixTag(fixPull(change)), want, JSON.stringify(change));
  });

  it("stores a merged fix's sync time, asking GitHub for no other PR", async () => {
    const { db, cleanup } = tempDb();
    const calls: string[] = [];
    const pulls = [
      fixPull({ number: 1 }),
      fixPull({ number: 2, merged_at: null, state: "open" }),
      pull({ number: 3 }),
    ];
    await syncRepo(db, fakeGitHub({ pulls, commits: lock, calls }), REPO, t0 + DAY);
    assert.deepEqual(
      calls.filter((c) => c.includes("/commits?")),
      [`/repos/${REPO}/commits?path=.claude/factory.lock&sha=abc123&per_page=1`],
    );
    assert.deepEqual(
      (db.prepare("SELECT fix_tag, fix_synced_at FROM prs ORDER BY number").all() as Row[]).map(
        (r) => [r.fix_tag, r.fix_synced_at],
      ),
      [
        ["blocked:guard:push-pipe", t0 + 299_000],
        ["blocked:guard:push-pipe", null],
        [null, null],
      ],
    );
    cleanup();
  });

  it("finishes a sync whose token can't read commits, and dates the fix on a later one", async () => {
    const { db, cleanup } = tempDb();
    const github = fakeGitHub({ pulls: [fixPull()], commits: lock });
    const refused = async (path: string) => {
      if (path.includes("/commits?")) throw new Error("403");
      return github(path);
    };
    const fix = () => ({
      ...db.prepare("SELECT fix_synced_at, deployed_at IS NOT NULL AS deployed FROM prs").get(),
    });
    await assert.rejects(syncRepo(db, refused, REPO, t0 + DAY), /403/);
    assert.deepEqual(fix(), { fix_synced_at: null, deployed: 1 });
    assert.equal((db.prepare("SELECT synced_at FROM sync").get() as Row).synced_at, t0 + DAY);
    await syncRepo(db, fakeGitHub({ pulls: [], commits: [] }), REPO, t0 + 2 * DAY);
    assert.equal(fix().fix_synced_at, null, "a repo that never synced the factory has none");
    await syncRepo(db, fakeGitHub({ pulls: [], commits: lock }), REPO, t0 + 3 * DAY);
    assert.equal(fix().fix_synced_at, t0 + 299_000);
    cleanup();
  });

  it("adds the columns to an old database and fills a fix merged before its last sync", async () => {
    const merged = Date.parse("2026-12-21T23:04:00Z");
    const calls: string[] = [];
    const fix = fixPull({ merged_at: iso(merged), updated_at: iso(merged) });
    const old8 = pull({ number: 8, updated_at: "2026-12-15T00:00:00Z" }); // before the loop
    const pulls = [fix, old8];
    const dir = mkdtempSync(join(tmpdir(), "telemetry-"));
    const path = join(dir, "old.db");
    const old = new DatabaseSync(path);
    old.exec(`CREATE TABLE prs (
        repo TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL,
        session TEXT, tier TEXT, created_at INTEGER NOT NULL, ready_at INTEGER, merged_at INTEGER,
        merge_sha TEXT, deployed_at INTEGER, deploy_checked_at INTEGER,
        send_backs INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL,
        updated_at INTEGER NOT NULL, PRIMARY KEY (repo, number));
      CREATE TABLE sync (repo TEXT PRIMARY KEY, synced_at INTEGER NOT NULL);
      INSERT INTO prs VALUES ('${REPO}', 7, 'A fix', 'u', NULL, NULL, 0, NULL, ${merged},
        'abc123', 42, 42, 0, 'merged', ${merged});
      INSERT INTO sync VALUES ('${REPO}', ${merged + DAY}), ('example/stale', 5);`);
    old.close();

    const db = openDb(path);
    const syncedAt = db.prepare("SELECT synced_at FROM sync WHERE repo = ?");
    assert.equal((syncedAt.get("example/stale") as Row).synced_at, 5, "never moves forward");
    await syncRepo(db, fakeGitHub({ pulls, commits: lock, calls }), REPO, merged + 2 * DAY);
    assert.equal(
      calls.filter((c) => c.includes("/events")).length,
      1,
      "re-reads only the loop's time",
    );
    assert.deepEqual(
      { ...db.prepare("SELECT fix_tag, fix_synced_at, deployed_at FROM prs").get() },
      { fix_tag: "blocked:guard:push-pipe", fix_synced_at: t0 + 299_000, deployed_at: 42 },
    );
    db.close();
    const again = openDb(path);
    assert.equal(
      (again.prepare("SELECT synced_at FROM sync WHERE repo = ?").get(REPO) as Row).synced_at,
      merged + 2 * DAY,
    );
    again.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("counts a tag's sessions since its latest merged fix, and sorts by them", () => {
    const { db, cleanup } = tempDb();
    const scored: [string, number | null, string[]][] = [
      ["s1", t0 - 1, ["fixed", "back", "never", "a-rare"]],
      ["s2", null, ["fixed", "back", "never"]],
      ["s3", t0 - 1, ["fixed"]],
      ["s4", t0, ["back"]],
      ["s5", t0 + 5, []],
    ];
    scored.forEach(([session, syncedAt, tags], i) => {
      addPr(db, { number: i + 1, session });
      recordVerdicts(
        db,
        run(
          i + 1,
          tags.map((t) => verdict(t)),
          { syncedAt },
        ),
      );
    });
    addPr(db, { number: 6, session: "s4" }); // a second run of s4 is the same session
    recordVerdicts(db, run(6, [verdict("back")], { syncedAt: t0 }));
    addFix(db, 50, "fixed", t0);
    addFix(db, 51, "back", t0 - 10);
    addFix(db, 52, "back", t0); // the latest fix counts, not the first
    addFix(db, 53, "never", null); // not merged
    assert.deepEqual(
      patterns(db).map((p) => [p.tag, p.since_fix, p.scored_since_fix, p.sessions, p.fix_number]),
      [
        ["never", 2, 5, 2, null],
        ["back", 1, 2, 3, 52], // ties a-rare since the fix, and leads it on all time
        ["a-rare", 1, 5, 1, null],
        ["fixed", 0, 2, 3, 50],
      ],
    );
    cleanup();
  });
});

describe("GitHub", () => {
  it("reads the session line and tier from a PR body", () => {
    const two = "x https://claude.ai/code/session_A\ny https://claude.ai/code/session_B";
    assert.equal(sessionFromBody(two), "B");
    assert.equal(sessionFromBody("no session"), null);
    assert.equal(tierFromBody("**Tier:** go-ahead, yes"), "go-ahead");
    assert.equal(tierFromBody(""), null);
  });

  it("counts send-backs before the merge only, and takes the last ready label", () => {
    const row = prRow(REPO, pull(), readyEvents);
    assert.equal(row.sendBacks, 1);
    assert.equal(row.readyAt, t0 + 200_000);
    assert.equal(row.session, SESSION);
    assert.equal(row.tier, "look");
    assert.equal(row.mergeSha, "abc123");
    assert.equal(prRow(REPO, pull({ merged_at: null, state: "open" }), readyEvents).mergeSha, null);
  });

  it("takes the deploy time from a successful deploy workflow run, not CI", () => {
    assert.equal(deployTime(RUNS, /deploy/i), t0 + 360_000);
    assert.equal(deployTime(RUNS.slice(0, 2), /deploy/i), null);
    assert.equal(deployTime(RUNS, /^Test$/), t0 + 305_000);
  });

  it("checks a merge's runs once per sync, and fills a deploy that lands later", async () => {
    const { db, cleanup } = tempDb();
    loadFixtures(db);
    const calls: string[] = [];
    await syncRepo(db, fakeGitHub({ runs: [], calls }), REPO, t0 + DAY);
    assert.equal(calls.filter((c) => c.includes("/actions/runs")).length, 1);
    assert.equal((db.prepare("SELECT deployed_at FROM prs").get() as Row).deployed_at, null);
    await syncRepo(db, fakeGitHub({ pulls: [] }), REPO, t0 + DAY);
    const s = summary(db, { from: t0 - DAY, repo: REPO });
    assert.equal(s.merged, 1);
    assert.equal(s.prs[0].deployed_at, t0 + 360_000);
    assert.ok(s.costPerPr! > 0);
    assert.equal(s.sendBackRate, 1);
    assert.equal(s.unshipped, 0);
    cleanup();
  });

  it("checks an old merge's deploy once, then leaves it", async () => {
    const { db, cleanup } = tempDb();
    const old = t0 - 30 * DAY;
    const pulls = [pull({ merged_at: iso(old), created_at: iso(old - 1), updated_at: iso(old) })];
    const calls: string[] = [];
    await syncRepo(db, fakeGitHub({ pulls, runs: [], calls }), REPO, t0);
    await syncRepo(db, fakeGitHub({ pulls: [], runs: [], calls }), REPO, t0 + 1000);
    assert.equal(calls.filter((c) => c.includes("/actions/runs")).length, 1);
    cleanup();
  });

  it("pages through a PR's events", async () => {
    const { db, cleanup } = tempDb();
    const many = Array.from({ length: 100 }, () => label("labeled", "other", t0));
    const get = async (path: string) => {
      if (path.includes("/pulls?")) return [pull()];
      if (path.includes("/events")) return path.endsWith("page=1") ? many : readyEvents;
      return { workflow_runs: [] };
    };
    await syncRepo(db, get, REPO, t0 + DAY);
    assert.equal((db.prepare("SELECT send_backs FROM prs").get() as Row).send_backs, 1);
    cleanup();
  });
});

describe("metrics", () => {
  it("counts working from the first prompt since the session's previous PR merged, without its idle gaps", () => {
    const { db, cleanup } = tempDb();
    const MIN = 60_000;
    const at = (minutes: number) => t0 - 1000 - minutes * MIN;
    // PR 1 opens 400 minutes before PR 2, which opens at t0 - 1000 (addPr's created_at).
    for (const m of [460, 450, 420]) addEvent(db, { name: "user_prompt", ts: at(m) });
    db.prepare(
      `INSERT INTO prs (repo, number, title, url, session, created_at, merged_at, state, updated_at)
       VALUES (?, 1, 'PR 1', 'u', 's1', ?, ?, 'merged', ?)`,
    ).run(REPO, at(400), at(390), at(390));
    addEvent(db, { name: "tool_result", ts: at(389.5) }); // before the first prompt: not PR 2's
    // PR 1 merges at 390. After it: a near 6-hour idle gap, then 34 active minutes, one gap exactly IDLE.
    for (const m of [399, 390, 389, 44, 29, 25, 20, 10])
      addEvent(db, { name: "user_prompt", ts: at(m) });
    addEvent(db, { name: "user_prompt", ts: t0 + MIN }); // after PR 2 opened: not its work
    addPr(db, { number: 2, session: "s1" });
    const prs = mergedPrs(db, { from: t0 - DAY });
    const two = prs.find((p) => p.number === 2)!;
    assert.equal(two.started_at, at(389));
    assert.equal(two.stages.working, 44 * MIN);
    assert.equal(two.active, 44 * MIN + two.stages.review!);
    assert.equal(two.prompts, 7); // after PR 1's merge at 390, the one after PR 2 opened included
    const one = prs.find((p) => p.number === 1)!;
    assert.equal(one.started_at, at(460));
    assert.equal(one.stages.working, 10 * MIN); // the gap to its opening left out
    assert.equal(one.prompts, 5); // up to its merge, the one at that instant included
    addPr(db, { number: 3 }); // no session: no active time
    const three = mergedPrs(db, { from: t0 - DAY }).find((p) => p.number === 3)!;
    assert.equal(three.stages.working, null);
    assert.equal(three.active, null);
    assert.equal(three.prompts, null);
    cleanup();
  });

  it("leaves idle time out of the stage it falls in, up to the ready label", () => {
    const { db, cleanup } = tempDb();
    const MIN = 60_000;
    addPr(db, { number: 1, session: "s1" });
    const opened = t0 - 1000;
    db.prepare("UPDATE prs SET ready_at = ?, merged_at = ?, deployed_at = ?").run(
      opened + 100 * MIN,
      opened + 130 * MIN,
      opened + 135 * MIN,
    );
    // Active 5m, idle 60m across the opening, active 10m, then idle until the label.
    for (const m of [-25, -20, 40, 50]) addEvent(db, { name: "user_prompt", ts: opened + m * MIN });
    addEvent(db, { name: "user_prompt", ts: opened + 120 * MIN }); // in the queue: not the session's
    const [pr] = mergedPrs(db, { from: 0 });
    const minutes = (o: object) =>
      Object.fromEntries(Object.entries(o).map(([k, ms]) => [k, ms / MIN]));
    assert.deepEqual(minutes(pr.stages), { working: 5, review: 10 });
    assert.equal(pr.active! / MIN, 15);
    assert.equal(recentPrs(db)[0].active, pr.active);
    assert.deepEqual(summary(db, { from: 0 }).stages, pr.stages);

    const pages = (["/", "/metrics", "/runs"] as const).map((path) =>
      render(db, path, { login: "me", days: 7, now: t0 + DAY }),
    );
    for (const html of pages) {
      for (const title of ["Working: 5m", "Review and proof: 10m"])
        assert.ok(html.includes(`title="${title}"`), title);
      assert.doesNotMatch(html, /lead time|captain queue|, waiting/i);
      assert.match(html, />15m</);
    }
    cleanup();
  });

  it("takes medians over the PRs whose session was seen, and ends an unlabeled PR's review at its merge", () => {
    const { db, cleanup } = tempDb();
    const MIN = 60_000;
    const opened = t0 - 1000;
    const pr = (number: number, session: string | undefined, prompts: number[]) => {
      addPr(db, { number, session });
      db.prepare("UPDATE prs SET merged_at = ? WHERE number = ?").run(opened + 100 * MIN, number);
      for (const m of prompts) addEvent(db, { session, name: "user_prompt", ts: opened + m * MIN });
    };
    pr(1, "a", [-10, 0, 10]);
    pr(2, "b", [-30, -20, 0, 14]); // a 20m gap before it opens
    pr(3, undefined, []);
    pr(4, "unseen", []);
    const { active, stages } = summary(db, { from: 0 });
    assert.deepEqual([active! / MIN, stages.working! / MIN, stages.review! / MIN], [22, 10, 12]);
    cleanup();
  });

  it("counts a session's time once when it opens a PR before its last one is done", () => {
    const { db, cleanup } = tempDb();
    const MIN = 60_000;
    for (let m = 0; m <= 70; m += 5) addEvent(db, { name: "user_prompt", ts: t0 + m * MIN });
    for (const [number, opened, merged] of [
      [1, 10, 60],
      [2, 30, 70],
    ]) {
      addPr(db, { number, session: "s1" });
      db.prepare("UPDATE prs SET created_at = ?, merged_at = ? WHERE number = ?").run(
        t0 + opened * MIN,
        t0 + merged * MIN,
        number,
      );
    }
    const active = () => mergedPrs(db, { from: 0 }).map((p) => p.active! / MIN);
    assert.deepEqual(active(), [55, 10]);
    db.prepare("UPDATE prs SET ready_at = ? WHERE number = 1").run(t0 + 40 * MIN);
    assert.deepEqual(active(), [55, 10]); // labeled after the next PR opened
    cleanup();
  });

  it("counts no review when the ready label came before the opening", () => {
    const { db, cleanup } = tempDb();
    addPr(db, { number: 1, session: "s1" });
    const opened = t0 - 1000;
    db.prepare("UPDATE prs SET ready_at = ?").run(opened - 50 * 60_000);
    for (const m of [60, 20, 10]) addEvent(db, { name: "user_prompt", ts: opened - m * 60_000 });
    const [pr] = mergedPrs(db, { from: 0 });
    assert.deepEqual(pr.stages, { working: 20 * 60_000, review: 0 });
    assert.equal(pr.active, 20 * 60_000);
    cleanup();
  });

  type SessionPr = [number: number, msToOpen: number, msToMerge: number | null, state: string];
  function addSessionPrs(db: DatabaseSync, prs: SessionPr[]) {
    const set = db.prepare(
      "UPDATE prs SET created_at = ?, merged_at = ?, state = ? WHERE number = ?",
    );
    for (const [number, opened, merged, state] of prs) {
      addPr(db, { number, session: "s1" });
      set.run(t0 + opened, merged && t0 + merged, state, number);
    }
  }
  const sharesOf = (db: DatabaseSync) =>
    mergedPrs(db, { from: t0 }).sort((a, b) => a.number - b.number);
  const went = (db: DatabaseSync) => {
    const { total, inOpenPrs, unshipped } = summary(db, { from: t0 });
    return { total, inOpenPrs, unshipped };
  };

  it("splits a session's cost across its PRs without counting any twice", () => {
    const { db, cleanup } = tempDb();
    // PR 1 merges before PR 2 opens; PR 3 opens before PR 2 merges; PR 4 opens as PR 3 does and
    // PR 5 as PR 4 merges.
    addSessionPrs(db, [
      [1, 100, 200, "merged"],
      [2, 300, 500, "merged"],
      [3, 400, 450, "merged"],
      [4, 400, 600, "merged"],
      [5, 600, 800, "merged"],
    ]);
    const costs = [
      [50, 1],
      [200, 2], // on a boundary: the share it ends
      [250, 4],
      [300, 8],
      [350, 16],
      [400, 32],
      [500, 128],
      [700, 64],
    ];
    for (const [at, value] of costs) addCost(db, { ts: t0 + at, value });
    assert.deepEqual(
      sharesOf(db).map((p) => p.cost),
      [3, 12, 48, 128, 64],
    );
    assert.deepEqual(went(db), { total: 255, inOpenPrs: 0, unshipped: 0 });
    cleanup();
  });

  it("carries a closed PR's spend to its replacement and keeps an open PR's apart", () => {
    const { db, cleanup } = tempDb();
    addSessionPrs(db, [
      [1, 100, null, "closed"],
      [2, 200, 300, "merged"],
      [3, 400, null, "open"],
      [4, 500, 600, "merged"],
      [5, 700, null, "open"],
    ]);
    const costs = [
      [50, 1],
      [150, 2],
      [250, 4],
      [350, 8],
      [450, 16],
      [650, 32],
    ];
    for (const [at, value] of costs) addCost(db, { ts: t0 + at, value });
    assert.deepEqual(
      sharesOf(db).map((p) => p.cost),
      [7, 16],
    );
    assert.deepEqual(went(db), { total: 63, inOpenPrs: 40, unshipped: 0 });
    cleanup();
  });

  it("counts a closed PR's spend in its replacement while that is still open", () => {
    const { db, cleanup } = tempDb();
    addSessionPrs(db, [
      [1, 100, null, "closed"],
      [2, 200, null, "open"],
    ]);
    for (const at of [50, 150, 250]) addCost(db, { ts: t0 + at, value: 1 });
    assert.deepEqual(went(db), { total: 3, inOpenPrs: 3, unshipped: 0 });
    cleanup();
  });

  it("counts a closed PR as unshipped when the PR before it had merged, though an older one is open", () => {
    const { db, cleanup } = tempDb();
    addSessionPrs(db, [
      [1, 100, null, "open"],
      [2, 200, 300, "merged"],
      [3, 400, null, "closed"],
    ]);
    addCost(db, { ts: t0 + 50, value: 1 });
    addCost(db, { ts: t0 + 150, value: 2 });
    addCost(db, { ts: t0 + 350, value: 4 });
    assert.deepEqual(
      sharesOf(db).map((p) => p.cost),
      [2],
    );
    assert.deepEqual(went(db), { total: 7, inOpenPrs: 1, unshipped: 4 });
    cleanup();
  });

  it("counts a closed PR nothing replaced as unshipped, not as the previous PR's", () => {
    const { db, cleanup } = tempDb();
    addSessionPrs(db, [
      [1, 100, 200, "merged"],
      [2, 300, null, "closed"],
    ]);
    addCost(db, { ts: t0 + 50, value: 1 });
    addCost(db, { ts: t0 + 250, value: 2 });
    addCost(db, { ts: t0 + 350, value: 4 });
    assert.deepEqual(
      sharesOf(db).map((p) => p.cost),
      [1],
    );
    assert.deepEqual(went(db), { total: 7, inOpenPrs: 0, unshipped: 6 });
    // Opened as PR 1 merged: still not PR 1's.
    db.exec(`UPDATE prs SET created_at = ${t0 + 200} WHERE number = 2`);
    assert.deepEqual(went(db), { total: 7, inOpenPrs: 0, unshipped: 6 });
    // Opened while PR 1 still was: its work is PR 1's.
    db.exec(`UPDATE prs SET created_at = ${t0 + 150} WHERE number = 2`);
    assert.deepEqual(
      sharesOf(db).map((p) => p.cost),
      [7],
    );
    assert.deepEqual(went(db), { total: 7, inOpenPrs: 0, unshipped: 0 });
    cleanup();
  });

  it("gives untagged spend to the project of the PR whose share it falls in", () => {
    const { db, cleanup } = tempDb();
    addSessionPrs(db, [[1, 100, 200, "merged"]]);
    addPr(db, { number: 2, session: "s1", repo: "other/repo" });
    db.exec(`UPDATE prs SET created_at = ${t0 + 300}, merged_at = ${t0 + 400} WHERE number = 2`);
    addCost(db, { ts: t0 + 50, repo: null, value: 1 });
    addCost(db, { ts: t0 + 350, repo: null, value: 2 });
    const totals = [REPO, "other/repo"].map((repo) => summary(db, { from: t0, repo }).total);
    assert.deepEqual(totals, [1, 2]);
    const bySkill = [REPO, "other/repo"].map((repo) =>
      costBy(db, { from: t0, repo }, "skill.name").get(""),
    );
    assert.deepEqual(bySkill, totals);
    cleanup();
  });

  it("tells a share with no prompts from one with no telemetry", () => {
    const { db, cleanup } = tempDb();
    addSessionPrs(db, [
      [1, 100, 200, "merged"],
      [2, 300, 400, "merged"],
    ]);
    addEvent(db, { name: "tool_result", ts: t0 + 50 });
    assert.deepEqual(
      sharesOf(db).map((p) => p.prompts),
      [0, null],
    );
    db.exec("DELETE FROM events");
    addEvent(db, { name: "tool_result", ts: t0 + 250 });
    addEvent(db, { name: "tool_result", ts: t0 + 450 });
    assert.deepEqual(
      sharesOf(db).map((p) => p.started_at),
      [null, t0 + 250],
    );
    db.exec(`DELETE FROM events WHERE ts = ${t0 + 250}`);
    assert.equal(sharesOf(db)[1].started_at, null); // its only event came after it merged
    cleanup();
  });

  it("keeps spend with no session unshipped, whatever PRs name none", () => {
    const { db, cleanup } = tempDb();
    addPr(db, { number: 1 });
    addPr(db, { number: 2 });
    db.exec("UPDATE prs SET merged_at = NULL, state = 'open' WHERE number = 2");
    addCost(db, { value: 5 });
    db.exec("UPDATE points SET session = NULL");
    assert.deepEqual(went(db), { total: 5, inOpenPrs: 0, unshipped: 5 });
    const html = render(db, "/metrics", { login: "me", days: 7, now: t0 + 1 });
    assert.doesNotMatch(html, /of unshipped spend has no project/);
    cleanup();
  });

  it("gives the Overview's recent PRs the active time the Runs page shows", () => {
    const { db, cleanup } = tempDb();
    addPr(db, { number: 1, session: "s1" });
    for (const ago of [600_000, 300_000]) addEvent(db, { name: "user_prompt", ts: t0 - ago });
    const [run] = mergedPrs(db, { from: 0 });
    assert.equal(run.active, 600_000);
    assert.equal(recentPrs(db)[0].active, run.active);
    db.exec("UPDATE prs SET merged_at = NULL, state = 'open'");
    assert.equal(recentPrs(db)[0].active, null); // still open: its time isn't settled
    db.exec(`UPDATE prs SET merged_at = ${t0}, state = 'merged'`);
    // An earlier PR in the session takes the work up to its merge.
    addPr(db, { number: 2, session: "s1" });
    db.exec(
      `UPDATE prs SET created_at = ${t0 - 400_000}, merged_at = ${t0 - 310_000} WHERE number = 2`,
    );
    const second = (prs: MergedPr[]) => prs.find((p) => p.number === 1)!.active;
    assert.deepEqual(
      [second(mergedPrs(db, { from: 0 })), second(recentPrs(db))],
      [300_000, 300_000],
    );
    cleanup();
  });

  it("calls spend unshipped only when its session has no merged or open PR anywhere", () => {
    const { db, cleanup } = tempDb();
    const other = "other/repo";
    addCost(db, { session: "here", value: 1 });
    addCost(db, { session: "elsewhere", value: 2 }); // ran here, merged there
    addCost(db, { session: "earlier", value: 4 }); // merged before the range
    addCost(db, { session: "open", value: 8 });
    addCost(db, { session: "dropped", value: 16 }); // its PR was closed
    addCost(db, { session: "none", value: 32 });
    addCost(db, { session: "homeless", repo: null, value: 64 });
    addCost(db, { session: "none", value: 128, ts: t0 - 8 * DAY }); // before the range
    addCost(db, { session: "open", repo: null, value: 256 }); // its project comes from its PR
    addPr(db, { number: 1, session: "here" });
    addPr(db, { number: 1, session: "elsewhere", repo: other });
    addPr(db, { number: 2, session: "earlier" });
    addPr(db, { number: 3, session: "open" });
    addPr(db, { number: 4, session: "dropped" });
    db.prepare("UPDATE prs SET merged_at = ? WHERE number = 2").run(t0 - 2 * DAY);
    db.exec("UPDATE prs SET merged_at = NULL, state = 'open' WHERE number = 3");
    db.exec("UPDATE prs SET merged_at = NULL, state = 'closed' WHERE number = 4");
    const from = t0 - DAY;
    const all = summary(db, { from });
    assert.deepEqual([all.total, all.unshipped, all.inOpenPrs], [383, 112, 264]);
    const mine = summary(db, { from, repo: REPO });
    assert.deepEqual([mine.total, mine.unshipped, mine.inOpenPrs], [319, 48, 264]);
    const html = render(db, "/metrics", { login: "me", days: 7, now: t0 + 1 });
    assert.match(
      html,
      /\$112\.00<\/span><span class="note">29% of all spend, plus \$264\.00 in open PRs/,
    );
    assert.match(html, /Another \$64\.00 of unshipped spend has no project/);
    cleanup();
  });

  it("sums cost by attribute per repo, taking an untagged session's repo from its PR", () => {
    const { db, cleanup } = tempDb();
    addCost(db, { session: "a", value: 1, attrs: { "skill.name": "review" } });
    addCost(db, { session: "a", value: 2 });
    addCost(db, { session: "b", repo: null, value: 4, attrs: { "skill.name": "review" } });
    addCost(db, { session: "c", repo: "other/repo", value: 8, attrs: { "skill.name": "review" } });
    addPr(db, { number: 1, session: "b" });
    const mine = costBy(db, { from: t0 - DAY, repo: REPO }, "skill.name");
    assert.deepEqual([...mine].sort(), [
      ["", 2],
      ["review", 5],
    ]);
    assert.equal(costBy(db, { from: t0 - DAY }, "skill.name").get("review"), 13);
    cleanup();
  });

  it("buckets cost per merged PR into whole weeks ending now", () => {
    const now = t0 + 56 * DAY;
    const prs = [
      { merged_at: now - 56 * DAY, cost: 1 },
      { merged_at: now - 7 * DAY - 1, cost: 3 },
      { merged_at: now - 7 * DAY, cost: 5 },
      { merged_at: now - 1, cost: 7 },
      { merged_at: now - 1, cost: null },
    ];
    const weeks = weeklyCostPerPr(prs, now, 8);
    assert.deepEqual(
      weeks.map((w) => w.value),
      [1, null, null, null, null, null, 3, 6],
    );
    assert.equal(weeks[7].count, 2);
  });

  it("folds each idle gap out of a run's time axis and keeps busy time to scale", () => {
    const m = 60_000;
    const long = 2 * IDLE;
    // Busy 10m, a short gap (under IDLE) of 5m, busy 10m, a long gap, busy 10m, then a long tail.
    const spans = [
      { start: long, end: long + 10 * m },
      { start: long + 5 * m, end: long + 10 * m },
      { start: long + 15 * m, end: long + 25 * m },
      { start: 2 * long + 25 * m, end: 2 * long + 35 * m },
    ];
    const axis = idleAxis(spans, 0, 3 * long + 35 * m);
    assert.deepEqual(axis.gaps, [
      [0, long],
      [long + 25 * m, 2 * long + 25 * m],
      [2 * long + 35 * m, 3 * long + 35 * m],
    ]);
    // 35 minutes stay on the axis: 10 + 5 + 10 + 10.
    assert.equal(axis.at(0), 0);
    assert.equal(axis.at(long), 0);
    assert.equal(axis.at(long + 25 * m), (25 / 35) * 100);
    assert.equal(axis.at(long + 25 * m + IDLE), (25 / 35) * 100);
    assert.equal(axis.at(2 * long + 30 * m), (30 / 35) * 100);
    assert.equal(axis.at(3 * long + 35 * m), 100);
    assert.equal(axis.at(-m), 0);
    assert.deepEqual(idleAxis([], 0, IDLE).gaps, []);
  });

  it("builds a session timeline from its spans and events", () => {
    const { db, cleanup } = tempDb();
    loadFixtures(db);
    addEvent(db, { name: "hook_execution_complete", session: SESSION });
    addEvent(db, { name: "tool_decision", session: SESSION });
    db.prepare(
      "UPDATE events SET attrs = json_object('duration_ms', 1500) WHERE name = 'hook_execution_complete'",
    ).run();
    db.prepare(
      "UPDATE events SET attrs = json_object('source', 'user_temporary') WHERE name = 'tool_decision' AND attrs = '{}'",
    ).run();
    const wholeSession = { session: SESSION, share_from: 0, share_to: Number.MAX_SAFE_INTEGER };
    const t = timeline(db, wholeSession);
    assert.equal(t.working.length, 1);
    // Both of the fixture's permission checks were settled by config, so neither waited on anyone.
    assert.equal(t.waiting.length, 0);
    const waitingFor = (source: string | null) => {
      db.prepare(
        "UPDATE spans SET attrs = json_set(attrs, '$.source', ?) WHERE name = 'claude_code.tool.blocked_on_user'",
      ).run(source);
      return timeline(db, wholeSession).waiting.length;
    };
    for (const source of ["config", "hook", null]) assert.equal(waitingFor(source), 0, `${source}`);
    // Last, so the empty shares below have waits to leave out.
    for (const source of ["user_temporary", "user_permanent", "user_reject", "user_abort"])
      assert.equal(waitingFor(source), 2, source);
    assert.deepEqual(
      t.subagents.map((s) => s.attrs.subagent_type),
      ["general-purpose"],
    );
    assert.equal(t.slowestTool!.tool, "Agent");
    assert.deepEqual({ ...t.hooks }, { runs: 1, ms: 1500 });
    assert.equal(t.permissionAsks, 1);
    // A turn that runs past the share, at either end, shows only its part inside.
    const { start, end } = t.working[0];
    const cut = { session: SESSION, share_from: start + 1, share_to: end - 1 };
    const [part] = timeline(db, cut).working;
    assert.deepEqual([part.start, part.end], [start + 1, end - 1]);
    const none = timeline(db, { ...wholeSession, share_to: 0 });
    const after = timeline(db, { ...wholeSession, share_from: Number.MAX_SAFE_INTEGER });
    for (const t of [none, after]) {
      assert.deepEqual([t.slowestTool, t.hooks.runs, t.permissionAsks], [null, 0, 0]);
      assert.deepEqual([t.working, t.waiting, t.subagents], [[], [], []]);
    }
    cleanup();
  });

  it("reads the Runs page's session facts from an index alone, never another session's rows", () => {
    const { db, cleanup } = tempDb();
    const ran: string[] = [];
    const spy = {
      prepare: (sql: string) => {
        ran.push(sql);
        return db.prepare(sql);
      },
    } as unknown as DatabaseSync;
    const plan = (sql: string) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Row[]).map((r) => r.detail);
    const byFacts =
      /USING COVERING INDEX events_share_facts \(session=\? AND name=\? AND ts>\? AND ts<\?\)/;
    timeline(spy, { session: SESSION, share_from: 0, share_to: 1 });
    const facts = ran.filter((sql) => sql.includes("FROM events"));
    assert.equal(facts.length, 3);
    for (const sql of facts) assert.match(plan(sql)[0], byFacts, sql);
    ran.length = 0;
    mergedPrs(spy, { from: 0 });
    assert.equal(ran.length, 1);
    const eventReads = plan(ran[0]).filter((d) => /^(SEARCH|SCAN) e\b/.test(d));
    assert.equal(eventReads.length, 4);
    for (const d of eventReads)
      assert.match(d, /USING COVERING INDEX events_share(_facts)? \(session=\?/);
    const costReads = plan(ran[0]).filter((d) => /^(SEARCH|SCAN) pt\b/.test(d));
    assert.equal(costReads.length, 1);
    assert.match(
      costReads[0],
      /USING COVERING INDEX points_share \(session=\? AND metric=\? AND ts/,
    );
    cleanup();
  });
});

describe("query", () => {
  const cases: [string, RegExp | null][] = [
    ["select 1", null],
    ["  with x as (select 1) select * from x", null],
    ["explain query plan select 1", null],
    ["select replace(name, 'a', 'b') from events", null],
    ["select 'update' as word", null],
    ["", /required/],
    ["delete from events", /only SELECT/],
    ["select 1; attach database 'x' as y", /ATTACH/],
    ["select 1; detach database y", /DETACH/],
    ["select name from pragma_table_info('events')", null],
    ["explain pragma writable_schema = 1", /PRAGMA/],
  ];
  for (const [sql, problem] of cases) {
    it(`${problem ? "refuses" : "allows"} ${JSON.stringify(sql)}`, () => {
      const found = readOnlyProblem(sql);
      if (problem) assert.match(found ?? "", problem);
      else assert.equal(found, null);
    });
  }

  it("caps rows, refuses writes on the read-only connection, and returns SQL errors", () => {
    const { db, path, cleanup } = tempDb();
    loadFixtures(db);
    const ro = openReadOnly(path);
    const capped = runQuery(ro, "select name from events", 2);
    assert.equal(capped.rows!.length, 2);
    assert.equal(capped.truncated, true);
    assert.match(runQuery(ro, "select nope from events").error ?? "", /no such column/);
    assert.match(runQuery(ro, "with x as (select 1) delete from events").error ?? "", /readonly/);
    assert.throws(() => ro.exec("delete from events"));
    cleanup();
  });
});

describe("auth", () => {
  it("accepts its own signed cookie for the allowed login until it expires", () => {
    const cookie = sessionCookie("s3cret", "octo", 0).split(";")[0];
    const req = { headers: { cookie } };
    assert.equal(signedInLogin(req, "s3cret", "Octo", 1), "octo");
    assert.equal(signedInLogin(req, "s3cret", "someone-else", 1), null);
    assert.equal(signedInLogin(req, "other", "octo", 1), null);
    assert.equal(signedInLogin(req, "s3cret", "octo", 31 * DAY), null);
    const forged = { headers: { cookie: cookie.replace("octo", "evil") } };
    assert.equal(signedInLogin(forged, "s3cret", "evil", 1), null);
    const malformed = { headers: { cookie: "ft_session=%E0%A4%A" } };
    assert.equal(signedInLogin(malformed, "s3cret", "octo", 1), null);
  });

  it("checks the bearer token", () => {
    assert.equal(bearerOk({ headers: { authorization: "Bearer t" } }, "t"), true);
    assert.equal(bearerOk({ headers: { authorization: "Bearer x" } }, "t"), false);
    assert.equal(bearerOk({ headers: {} }, "t"), false);
    assert.equal(bearerOk({ headers: { authorization: "Bearer " } }, ""), false);
  });

  const config = {
    origin: "https://t.example",
    clientId: "id",
    clientSecret: "cs",
    allowedLogin: "octo",
  };
  const callback = (state: string, cookieState = state) => ({
    url: `/auth/callback?code=c&state=${state}`,
    headers: { cookie: `ft_oauth_state=${cookieState}` },
  });
  const github = ({ token = "gho_x" as string | null, login = "octo" } = {}) =>
    asFetch(async (url) => ({
      json: async () =>
        String(url).includes("access_token") ? { access_token: token } : { login },
    }));

  it("signs in only the allowed GitHub login, with a matching state", async () => {
    assert.equal(await finishLogin(callback("s1"), config, github()), "octo");
    assert.equal(await finishLogin(callback("s1"), config, github({ login: "OCTO" })), "OCTO");
    assert.equal(await finishLogin(callback("s1"), config, github({ login: "mallory" })), null);
    assert.equal(await finishLogin(callback("s1", "s2"), config, github()), null);
    const noState = { url: "/auth/callback?code=c", headers: {} };
    assert.equal(await finishLogin(noState, config, github()), null);
    assert.equal(await finishLogin(callback("s1"), config, github({ token: null })), null);
  });
});

describe("dashboard", () => {
  function addOpenPr(
    db: DatabaseSync,
    {
      number,
      title = `PR ${number}`,
      readyAt = null,
      sendBacks = 0,
      repo = REPO,
      createdAt = t0,
      updatedAt = t0,
    }: {
      number: number;
      title?: string;
      readyAt?: number | null;
      sendBacks?: number;
      repo?: string;
      createdAt?: number;
      updatedAt?: number;
    },
  ) {
    db.prepare(
      `INSERT INTO prs (repo, number, title, url, created_at, ready_at, send_backs, state, updated_at)
       VALUES (?, ?, ?, 'https://github.com/x', ?, ?, ?, 'open', ?)`,
    ).run(repo, number, title, createdAt, readyAt, sendBacks, updatedAt);
  }

  async function seeded() {
    const tmp = tempDb();
    loadFixtures(tmp.db);
    await syncRepo(tmp.db, fakeGitHub(), REPO, t0 + DAY);
    addOpenPr(tmp.db, { number: 20, title: "Ready one", readyAt: t0 });
    addOpenPr(tmp.db, { number: 21, title: "Sent back one", sendBacks: 2, createdAt: t0 + 1000 });
    addOpenPr(tmp.db, { number: 22, title: "Still working", updatedAt: t0 + DAY });
    addOpenPr(tmp.db, { number: 23, title: "Other project", readyAt: t0, repo: "example/other" });
    addOpenPr(tmp.db, { number: 24, title: "Factory fix: explain the blocked push" });
    tmp.db.exec("UPDATE prs SET fix_tag = 'blocked:guard:push-pipe' WHERE number = 24");
    return tmp;
  }
  const view = (repo: string | null = null) => ({
    login: "octo",
    days: 30,
    repo,
    prNumber: 7,
    now: t0 + DAY,
  });

  it("folds a run's idle gap on the Runs page and drops spans outside its window", async () => {
    const { db, cleanup } = await seeded();
    const pr = db.prepare("SELECT created_at, deployed_at FROM prs WHERE number = 7").get() as {
      created_at: number;
      deployed_at: number;
    };
    const span = db
      .prepare("SELECT * FROM spans WHERE name = 'claude_code.interaction' LIMIT 1")
      .get() as Record<string, SQLInputValue>;
    const cols = Object.keys(span);
    const insert = db.prepare(
      `INSERT INTO spans (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`,
    );
    const later = pr.created_at + 3 * IDLE;
    for (const [id, start, end] of [
      ["later", later, later + 7 * 60_000],
      ["outside", pr.deployed_at + DAY, pr.deployed_at + DAY + 13 * 60_000],
    ] as const)
      insert.run(...cols.map((c) => ({ ...span, span_id: id, start, end })[c] ?? null));
    db.prepare("UPDATE prs SET deployed_at = ? WHERE number = 7").run(later + 8 * 60_000);
    const html = render(db, "/runs", view());
    assert.match(html, /<span title="7m" style="left:/);
    assert.doesNotMatch(html, /<span title="13m"/);
    assert.match(html, /<i class="idle" title="Idle \d+m" style="left:\d/);
    assert.match(html, /Idle over 15m, folded away/);
    cleanup();
  });

  it("keeps a pressed run's row where it was pressed", async () => {
    const { db, cleanup } = await seeded();
    const script = render(db, "/runs", view()).match(/<script>(.*?)<\/script>/s)![1];
    cleanup();
    const url = "/runs?days=30&pr=7";
    const load = (saved: object | null, rowTop = 500) => {
      const store = new Map(saved ? [["pressedRun", JSON.stringify(saved)]] : []);
      const scrolls: number[][] = [];
      let focused = false;
      let onClick = (_: object) => {};
      const location = { pathname: "/runs", search: "?days=30&pr=7", href: "" };
      const row = {
        getBoundingClientRect: () => ({ top: rowTop }),
        querySelector: () => ({ focus: () => (focused = true) }),
      };
      const anchor = { pathname: "/runs", search: "?days=30&pr=8", closest: () => row };
      runInNewContext(script, {
        location,
        scrollBy: (...by: number[]) => scrolls.push(by),
        sessionStorage: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => store.set(k, v),
          removeItem: (k: string) => store.delete(k),
        },
        document: {
          getElementById: (id: string) => (id === "run" ? row : null),
          querySelector: () => ({
            addEventListener: (_: string, listener: typeof onClick) => (onClick = listener),
          }),
        },
      });
      const press = (event: object) => {
        let prevented = false;
        onClick({
          detail: 1,
          target: { closest: (s: string) => (s === 'a[href$="#run"]' ? anchor : null) },
          preventDefault: () => (prevented = true),
          ...event,
        });
        return { prevented, href: location.href, saved: store.get("pressedRun") };
      };
      return { scrolls, focused, left: store.size, press };
    };

    const restored = load({ url, top: 380, keyboard: false });
    assert.deepEqual(restored.scrolls, [[0, 120]]);
    assert.equal(restored.focused, false);
    assert.equal(restored.left, 0);
    assert.equal(load({ url, top: 380, keyboard: true }).focused, true);
    assert.deepEqual(load(null).scrolls, []);
    const stale = load({ url: "/runs?days=30&pr=9", top: 380, keyboard: true });
    assert.deepEqual([stale.scrolls, stale.focused, stale.left], [[], false, 0]);

    for (const [detail, keyboard] of [
      [1, false],
      [0, true],
    ] as const) {
      const pressed = load(null).press({ detail });
      assert.equal(pressed.prevented, true);
      assert.equal(pressed.href, "/runs?days=30&pr=8");
      assert.deepEqual(JSON.parse(pressed.saved!), { url: pressed.href, top: 500, keyboard });
    }
    const untouched = { prevented: false, href: "", saved: undefined };
    for (const key of ["ctrlKey", "metaKey", "shiftKey", "altKey"])
      assert.deepEqual(load(null).press({ [key]: true }), untouched);
    assert.deepEqual(load(null).press({ target: { closest: () => null } }), untouched);
  });

  it("splits open PRs into waiting on you and working, per project", async () => {
    const { db, cleanup } = await seeded();
    const all = inbox(db);
    assert.deepEqual(
      all.waiting.map((p) => p.number),
      [20, 23, 21],
    );
    assert.deepEqual(
      all.working.map((p) => p.number),
      [22, 24],
    );
    assert.deepEqual(
      inbox(db, "example/other").waiting.map((p) => p.number),
      [23],
    );
    assert.deepEqual(
      loopPrs(db).map((p) => p.number),
      [24],
    );
    cleanup();
  });

  it("lists the most recently updated PRs, per project", () => {
    const { db, cleanup } = tempDb();
    for (let n = 1; n <= 7; n++)
      addOpenPr(db, { number: n, repo: n % 2 ? REPO : "example/other", updatedAt: t0 + n });
    assert.deepEqual(
      recentPrs(db).map((p) => p.number),
      [7, 6, 5, 4, 3],
    );
    assert.deepEqual(
      recentPrs(db, "example/other").map((p) => p.number),
      [6, 4, 2],
    );
    cleanup();
  });

  it("names each PR's kind from its state, label and send-backs", () => {
    const pr = (fields: Partial<PrRecord>) =>
      ({
        state: "open",
        ready_at: null,
        send_backs: 0,
        tier: null,
        deployed_at: null,
        ...fields,
      }) as PrRecord;
    const cases: [Partial<PrRecord>, string, string][] = [
      [{ state: "merged", deployed_at: t0 }, "Deployed", "ok"],
      [{ state: "merged" }, "Merged", "ok"],
      [{ send_backs: 1 }, "Sent back", "warn"],
      [{ send_backs: 1, ready_at: t0, tier: "look" }, "look", "info"],
      [{ ready_at: t0 }, "Ready", "info"],
      [{}, "Working", "info"],
      [{ state: "closed" }, "Closed", "info"],
    ];
    for (const [fields, label, tone] of cases)
      assert.deepEqual(kindOf(pr(fields)), { label, tone }, label);
  });

  it("names enforcers and a loop title that exist in the factory", () => {
    const enforcers: [string, string][] = [
      ["shell guard", "files/.claude/hooks/shell-guard.mts"],
      ["stop-check hook", "files/.claude/hooks/stop-check.mts"],
      ["owed hook", "files/.claude/hooks/owed.mts"],
      ["review skill", "files/.claude/skills/review/SKILL.md"],
      ["release-captain skill", "files/.claude/skills/release-captain/SKILL.md"],
    ];
    for (const [name, path] of enforcers) {
      assert.ok(
        BLUEPRINT.some((b) => b.enforcedBy.includes(name)),
        name,
      );
      assert.ok(existsSync(new URL(`../${path}`, import.meta.url)), path);
    }
    const loop = readFileSync(new URL("../improve/loop.md", import.meta.url), "utf8");
    assert.ok(loop.includes(`Label: \`${FIX_LABEL}\``), FIX_LABEL);
    assert.ok(loop.includes(`judged once at least **${MEASURED}** sessions`), String(MEASURED));
  });

  it("renders empty states on an empty database", () => {
    const { db, cleanup } = tempDb();
    const pages = Object.fromEntries(
      Object.keys(PAGES).map((path) => [path, render(db, path as PagePath, view())]),
    );
    assert.match(pages["/"], /Nothing is waiting on you\./);
    assert.match(pages["/inbox"], /Nothing is waiting on you\./);
    assert.match(pages["/improve"], /The loop has opened no PRs yet\./);
    for (const path of ["/", "/improve"])
      assert.match(pages[path], /No sessions scored yet\./, path);
    assert.match(pages["/"], /<h2>Active time by stage, median per merged PR<\/h2>/);
    assert.doesNotMatch(pages["/metrics"], /By tier:/);
    cleanup();
  });

  it("shows how full the disk is: normal, nearly full and unknown", async () => {
    const total = 2 * 2 ** 30;
    const at = (percent: number, reusable = 0) =>
      diskPanel({ used: (total * percent) / 100 + reusable, reusable, total });
    assert.match(at(50), /<div class="meter"><div style="width:50\.0%">/);
    assert.match(at(50), />50%<\/span> used, 1\.0 GB of 2\.0 GB</);
    assert.doesNotMatch(at(84.9), /Nearly full|warn/);
    assert.match(at(85), /class="meter warn".*Nearly full\. Extend the volume/s);
    const mostlyFreePages = at(40, total * 0.6);
    assert.match(mostlyFreePages, />40%<\/span> used, 0\.8 GB of 2\.0 GB</);
    assert.doesNotMatch(mostlyFreePages, /Nearly full/);
    assert.match(diskPanel(null), /Disk use unknown/);
    assert.doesNotMatch(diskPanel(null), /meter|%/);
    const { db, cleanup } = await seeded();
    for (const path of Object.keys(PAGES))
      assert.match(
        render(db, path as PagePath, view()),
        /<div class="disk">.*?class="meter/s,
        path,
      );
    cleanup();
  });

  it("shows no figure for a period whose rows are gone", async () => {
    const { db, cleanup } = tempDb();
    const now = t0;
    const limit = now - RETENTION.rowDays * DAY;
    const merged = (number: number, session: string, created: number) => {
      addPr(db, { number, session });
      db.prepare(
        "UPDATE prs SET created_at = ?, merged_at = ?, state = 'merged', updated_at = ? WHERE number = ?",
      ).run(created, Math.max(created, limit) + 3 * DAY, now + number, number);
      for (const ts of [created - 1000, created + 3 * DAY - 1000]) {
        addEvent(db, { name: "user_prompt", session, ts });
        addCost(db, { session, value: number, ts });
      }
    };
    merged(1, "opened before the limit", limit - DAY);
    merged(2, "began before the limit", limit + 2 * DAY);
    addCost(db, { session: "began before the limit", ts: limit - 1 });
    merged(3, "began on the limit", limit + 1000);
    merged(4, "two PRs", limit - 2 * DAY);
    merged(5, "two PRs", limit + 2 * DAY);
    merged(6, "lost an event after its last lost point", limit - 2.5 * DAY);
    merged(7, "lost an event after its last lost point", limit + DAY);
    addEvent(db, {
      name: "e",
      session: "lost an event after its last lost point",
      ts: limit - DAY,
    });
    merged(8, "lost only a span", limit + 2 * DAY);
    db.prepare(
      `INSERT INTO spans (trace_id, span_id, name, start, end, session, attrs)
       VALUES ('t', 's', 'n', ?, ?, 'lost only a span', '{}')`,
    ).run(limit - 1, limit);
    addPr(db, { number: 9 });
    db.prepare("UPDATE prs SET merged_at = ? WHERE number = 9").run(limit + 3 * DAY);
    addPr(db, { number: 10, session: "no cost" });
    addEvent(db, { name: "user_prompt", session: "no cost", ts: limit + 3 * DAY });
    db.prepare(
      "UPDATE prs SET created_at = ?, merged_at = ?, state = 'merged' WHERE number = 10",
    ).run(limit + 3 * DAY + 1000, limit + 4 * DAY);
    const expired = () =>
      mergedPrs(db, { from: limit })
        .filter((p) => p.expired)
        .map((p) => p.number)
        .sort();
    assert.deepEqual(expired(), []);
    await prune(db, now);
    assert.deepEqual(expired(), [1, 2, 4, 6, 7, 8]);
    const all = mergedPrs(db, { from: limit });
    const having = (prs: MergedPr[], figure: "cost" | "prompts" | "active") =>
      prs
        .filter((p) => p[figure] != null)
        .map((p) => p.number)
        .sort((a, b) => a - b);
    assert.deepEqual(having(all, "cost"), [3, 5]);
    assert.deepEqual(having(all, "prompts"), [3, 5, 10]);
    assert.deepEqual(having(all, "active"), [3, 5, 10]);
    assert.deepEqual(having(recentPrs(db, null, 10), "active"), [3, 5, 10]);
    const days = (n: number, path: PagePath, pr: number | null = null) =>
      render(db, path, { login: "me", days: n, now, prNumber: pr });
    assert.match(days(45, "/runs", 1), /past the 45 days kept, so its figures are left out/);
    assert.doesNotMatch(days(45, "/runs", 3), /past the 45 days kept/);
    const metrics = days(45, "/metrics");
    assert.match(metrics, /Cost per merged PR<\/span><span class="num">\$10\.00/);
    assert.match(metrics, /median of 2 of 10 PRs, estimated/);
    assert.match(metrics, /median of 3 of 10 PRs, idle left out/);
    assert.match(metrics, /median of 3 of 10 PRs, incl\. automated/);
    assert.match(days(45, "/runs"), /#1 (?:(?!<\/tr>).)*<td data-label="Stages" class="ph">—</s);
    const chart = metrics.slice(metrics.indexOf("by week</h2>"));
    const weeks = [...chart.matchAll(/<span>(\d\d-\d\d)<\/span>/g)].map((m) => m[1]);
    assert.equal(weeks.length, 6);
    assert.equal(weeks[0], iso(now - 42 * DAY).slice(5, 10));
    await prune(db, now + 2 * DAY);
    assert.deepEqual(expired(), [1, 2, 3, 4, 5, 6, 7, 8], "a later prune moves the mark on");
    cleanup();
  });

  it("maps every failure tag family to a blueprint stage", () => {
    const stages = new Set(BLUEPRINT.map((b) => b.stage));
    const cases: [string, string][] = [
      ["skipped-skill:stage-release", "Stage release"],
      ["skipped-skill:review", "Review"],
      ["skipped-step:release-captain:confirm-prod", "Captain"],
      ["skipped-step:stage-release:proof", "Stage release"],
      ["user-correction:scope", "Session"],
      ["review:tests", "Review"],
      ["send-back:conflict", "Captain"],
      ["blocked:guard:push-pipe", "Session"],
      ["loop:command", "Session"],
      ["rule:no-final-line", "Session"],
      ["other:anything", "Session"],
    ];
    for (const [tag, stage] of cases) {
      assert.equal(stageOfTag(tag), stage, tag);
      assert.ok(stages.has(stageOfTag(tag)));
    }
  });

  it("renders every page from synced data, filtered by project", async () => {
    const { db, cleanup } = await seeded();
    const pages = Object.fromEntries(
      Object.keys(PAGES).map((path) => [path, render(db, path as PagePath, view())]),
    );
    for (const [path, html] of Object.entries(pages)) {
      assert.match(html, /<aside class="side">/, path);
      assert.match(html, new RegExp(`href="${path}\\?days=30" aria-current="page"`), path);
      assert.match(html, /<span>Waiting on you<\/span><span class="badge">3<\/span>/, path);
      assert.match(html, new RegExp(`href="${path}\\?days=30&amp;repo=example%2Fdemo"`), path);
    }
    assert.match(pages["/"], /<h2>Waiting on you <span class="num"[^>]*>3<\/span><\/h2>/);
    assert.match(
      pages["/"],
      /<a href="https:\/\/github.com\/x">#21 Sent back one<\/a><span class="note">demo<\/span><span class="pill warn">Sent back/,
    );
    assert.match(
      pages["/"],
      /<h2>Active time by stage, median per merged PR<\/h2>(?:(?!<\/section>).)*<div class="legend"><span><span class="sw"[^>]*><\/span><span class="num"[^>]*>[^<]+<\/span>Working<\/span>/s,
    );
    assert.match(
      pages["/"],
      /href="\/runs\?days=30&amp;pr=7&amp;pr_repo=example%2Fdemo#run">#7 Add a thing/,
    );
    assert.match(pages["/"], /href="https:\/\/github.com\/x">#22 Still working/);
    assert.match(
      pages["/"],
      /#20 Ready one<\/a><span class="note">demo<\/span><span class="pill info">/,
    );
    assert.match(pages["/"], /<div class="rows four">/);
    assert.match(pages["/"], /#7 Add a thing<\/a><span class="note">demo<\/span><span class="pill/);
    assert.doesNotMatch(pages["/"], /rows two/);
    const demo = render(db, "/", view("example/demo"));
    assert.match(demo, /#20 Ready one<\/a><span class="pill info">/);
    assert.match(demo, /<div class="rows two">/);
    assert.match(pages["/inbox"], /Ready one/);
    assert.match(pages["/inbox"], /class="pill warn">Sent back/);
    assert.match(
      pages["/inbox"],
      /<div><a href="https:\/\/github.com\/x">#22 Still working<\/a><span class="note">demo<\/span><span class="num">opened /,
    );
    assert.doesNotMatch(pages["/inbox"], /Last 24 hours/);
    assert.doesNotMatch(pages["/metrics"], /Most expensive/);
    assert.match(pages["/improve"], /Factory fix: explain the blocked push/);
    assert.match(
      pages["/metrics"],
      /By tier: [\w -]+ \d+ PRs? <span class="num">[^<]+<\/span>(?: · [\w -]+ \d+ PRs? <span class="num">[^<]+<\/span>)*<\/p>/,
    );
    assert.match(pages["/metrics"], /data-label="Active time"/);
    assert.doesNotMatch(render(db, "/metrics", view("example/demo")), /<h2>Projects<\/h2>/);
    assert.match(pages["/runs"], /<td data-label="Tier" class="ph"><span class="pill info">/);
    assert.match(
      pages["/runs"],
      /<tr id="run" aria-current="true"><td data-label="PR"><a [^>]*>#7 Add a thing/,
    );
    assert.match(
      pages["/runs"],
      /href="\/runs\?days=30&amp;pr=7&amp;pr_repo=example%2Fdemo#run"[^>]*>#7 Add a thing/,
    );
    const picked = render(db, "/runs", { ...view(), prNumber: 7, prRepo: "example/demo" });
    assert.match(picked, /href="\/runs\?days=30" aria-current="true"><span>All projects/);
    assert.match(
      picked,
      /<tr id="run" aria-current="true"><td data-label="PR"><a [^>]*>#7 Add a thing/,
    );
    const filtered = render(db, "/", view("example/demo"));
    assert.match(
      filtered,
      /href="\/runs\?days=30&amp;repo=example%2Fdemo&amp;pr=7&amp;pr_repo=example%2Fdemo#run"/,
    );
    addPr(db, { number: 7, session: "s-other", repo: "example/other" });
    const current = (v: object) =>
      render(db, "/runs", { ...view(), ...v }).match(
        /<tr id="run" aria-current="true"><td data-label="PR"><a [^>]*>(#7 [^<]*)/,
      )?.[1];
    assert.equal(current({ prRepo: "example/other" }), "#7 PR 7");
    assert.equal(current({ prRepo: "example/demo" }), "#7 Add a thing");
    assert.equal(current({ repo: "example/other" }), "#7 PR 7");
    assert.equal(current({ repo: "example/other", prRepo: "example/demo" }), undefined);
    assert.match(pages["/runs"], /general-purpose/);
    assert.match(
      pages["/runs"],
      /<tr id="run" aria-current="true">(?:(?!<\/tr>).)*<\/tr><tr class="detail"><td colspan="9"><section class="card"/s,
    );
    assert.equal(pages["/runs"].match(/id="run"/g)!.length, 1);
    addCost(db, { session: "s-other", repo: "example/other", value: 999 });
    const byCost = render(db, "/runs", { ...view(), sort: "cost" });
    const costs = [...byCost.matchAll(/<td data-label="Cost"><span class="num">\$([\d.]+)/g)].map(
      (m) => Number(m[1]),
    );
    assert.ok(costs.length > 1);
    assert.deepEqual(
      costs,
      [...costs].sort((a, b) => b - a),
    );
    assert.match(byCost, /href="\/runs\?days=30&amp;sort=cost" aria-current="true">Cost/);
    assert.match(byCost, /href="\/runs\?days=30&amp;sort=cost&amp;pr=\d+/);
    assert.match(byCost, /href="\/runs\?days=7&amp;sort=cost"/);
    assert.match(byCost, /href="\/runs\?days=30&amp;repo=example%2Fdemo&amp;sort=cost"/);
    assert.match(byCost, /href="\/runs\?days=30">Newest</);
    assert.match(pages["/improve"], /release-captain skill/);
    assert.match(pages["/improve"], /No sessions scored yet\./);
    assert.match(
      render(db, "/runs", { ...view(), prNumber: 22 }),
      /<section id="run" class="card"><p class="note"[^>]*>PR #22 has no merged run with a session in the last 30 days\./,
    );
    addPr(db, { number: 30 });
    const sessionless = render(db, "/runs", { ...view(), prNumber: 30 });
    assert.match(
      sessionless,
      /<tr id="run" aria-current="true">(?:(?!<\/tr>).)*#30 (?:(?!<\/tr>).)*<\/tr><tr class="detail"><td colspan="9"><p class="note"[^>]*>PR #30 has no merged run/s,
    );
    assert.equal(sessionless.match(/id="run"/g)!.length, 1);

    const other = render(db, "/inbox", view("example/other"));
    assert.match(other, /Other project/);
    assert.doesNotMatch(other, /Ready one/);
    assert.match(other, /<span>Waiting on you<\/span><span class="badge">1<\/span>/);

    for (let n = 101; n <= 106; n++) {
      addPr(db, { number: n, session: `v${n}` });
      recordVerdicts(
        db,
        run(n, n < 106 ? [verdict("review:tests"), verdict("review:security")] : []),
        t0,
      );
    }
    assert.deepEqual({ ...scoring(db) }, { scored: 6, clean: 1 });
    const improve = render(db, "/improve", view());
    assert.match(
      improve,
      /<td data-label="Failure">review:tests<\/td><td data-label="Stage" class="ph">Review<\/td>/,
    );
    assert.match(
      improve,
      /<td data-label="Since fix"><span class="num">5 of 6<\/span><\/td><td data-label="All time"><span class="num">5<\/span><\/td><td data-label="Fix"><span>none<\/span><\/td>/,
    );
    assert.match(improve, /<div class="warn"><strong>Review<\/strong><span class="num">5<\/span>/);
    assert.match(
      render(db, "/", view()),
      /<div class="warn"><strong>Review<\/strong><span class="num">5<\/span><\/div>/,
    );
    assert.match(render(db, "/", view()), /Top tags: <span class="warn">review:\w+ 5 of 6<\/span>/);
    cleanup();
  });

  it("links a failure's fix, says it is measuring until enough sessions, and leads with no fixed failure", () => {
    const { db, cleanup } = tempDb();
    const score = (n: number, tags: string[], syncedAt: number) => {
      addPr(db, { number: n, session: `s${n}` });
      recordVerdicts(
        db,
        run(
          n,
          tags.map((t) => verdict(t)),
          { syncedAt },
        ),
      );
    };
    score(1, ["fixed"], t0 - 1);
    addFix(db, 50, "fixed", t0);
    assert.match(render(db, "/", view()), /No failure has come back since its fix\./);
    score(2, ["fixed"], t0 - 1);
    score(3, ["open"], t0 - 1);
    for (let n = 101; n < 100 + MEASURED; n++) score(n, [], t0);
    const fix = (html: string) => html.match(/data-label="Fix"><span><a .*?<\/span>/)?.[0];
    assert.equal(
      fix(render(db, "/improve", view())),
      'data-label="Fix"><span><a href="https://github.com/example/demo/pull/50?a&#38;&#34;b" style="font-weight:600">#50</a> merged, measuring</span>',
    );
    assert.match(
      render(db, "/", view()),
      /Top tags: <span class="warn">open 1 of 12<\/span> scored sessions/,
    );
    score(200, [], t0);
    assert.match(fix(render(db, "/improve", view())) ?? "", /#50<\/a> merged<\/span>/);
    addFix(db, 51, "fixed", null, t0 + 1);
    assert.match(
      render(db, "/improve", view()),
      /"num">2 of 13<\/span>.*?#51<\/a> merged, date unknown<\/span>/,
    );
    cleanup();
  });

  it("formats durations and medians", () => {
    assert.equal(duration(null), "—");
    assert.equal(duration(702), "1s");
    assert.equal(duration(5 * 60_000), "5m");
    assert.equal(duration(125 * 60_000), "2h 5m");
    assert.equal(duration(3 * DAY), "3d");
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([1, 2, 3, 4]), 2.5);
    assert.equal(median([]), null);
  });
});

describe("server", () => {
  let server: Server;
  let base: string;
  let tmp: ReturnType<typeof tempDb>;
  let app: ReturnType<typeof createApp>;
  const config = {
    ingestToken: "ingest",
    sessionSecret: "secret",
    origin: "http://localhost",
    clientId: "id",
    clientSecret: "client-secret",
    allowedLogin: "octo",
    githubToken: "gh",
    repos: [REPO],
    deployWorkflow: /deploy/i,
  };
  const fetchImpl = asFetch(async (url) => {
    const target = String(url);
    if (target.includes("login/oauth/access_token")) {
      return { json: async () => ({ access_token: "t" }) };
    }
    if (target.endsWith("/user")) return { json: async () => ({ login: "octo" }) };
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { ok: false, status: 503, json: async () => ({}) };
  });

  before(async () => {
    tmp = tempDb();
    loadFixtures(tmp.db);
    app = createApp(config, { db: tmp.db, readDb: openReadOnly(tmp.path), fetchImpl });
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${portOf(server)}`;
  });
  after(() => {
    server.close();
    tmp.cleanup();
  });

  const post = (
    path: string,
    payload: string | Buffer,
    token?: string | null,
    headers: Record<string, string> = {},
  ) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: payload,
    });
  const cookie = (login = "octo") => sessionCookie("secret", login).split(";")[0];
  const gzip = { "content-encoding": "gzip" };

  it("takes OTLP only with the token, gzipped or not, and refuses a bad body", async () => {
    assert.equal((await post("/v1/logs", fixture("logs"))).status, 401);
    assert.equal((await post("/v1/logs", fixture("logs"), "wrong")).status, 401);
    assert.equal((await post("/v1/traces", fixture("traces"), "ingest")).status, 200);
    const zipped = gzipSync(`${fixture("metrics")} `);
    assert.equal((await post("/v1/metrics", zipped, "ingest", gzip)).status, 200);
    assert.equal((await post("/v1/logs", fixture("logs"), "ingest", gzip)).status, 400);
    assert.equal((await post("/v1/logs", "not json", "ingest")).status, 400);
    assert.equal((await post("/v1/logs", '{"resourceLogs":[]}', "ingest")).status, 200);
    assert.equal((await post("/v1/logs", "null", "ingest")).status, 400);
    assert.equal((await post("/query", "null", "ingest")).status, 400);
    assert.equal((await post("/v1/other", "{}", "ingest")).status, 405);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
  });

  it("answers read-only queries with the token", async () => {
    const ask = (sql: string, token: string | null = "ingest") =>
      post("/query", JSON.stringify({ sql }), token);
    const res = await ask("select count(*) as n from events");
    assert.equal(res.status, 200);
    assert.ok(((await res.json()) as Row).rows[0].n > 0);
    assert.equal((await ask("drop table events")).status, 400);
    assert.equal((await ask("select nope")).status, 400);
    assert.equal((await post("/query", "{", "ingest")).status, 400);
    assert.equal((await ask("select 1", null)).status, 401);
  });

  it("stores verdicts only with the token, a well-formed run and a synced PR", async () => {
    const send = (payload: unknown, token: string | null = "ingest") =>
      post("/verdicts", JSON.stringify(payload), token);
    addPr(tmp.db, { number: 1, session: "s1" });
    const unknown = await send(run(2, [verdict("a")]));
    assert.equal(unknown.status, 400);
    assert.match(await unknown.text(), /no synced PR/);
    assert.equal((await send(run(1, [verdict("a")]), null)).status, 401);
    assert.equal((await send(run(1, [verdict("a")]), "wrong")).status, 401);
    const refused = await send(run(1, [verdict("Bad Tag")]));
    assert.equal(refused.status, 400);
    assert.match(await refused.text(), /tag/);
    assert.equal((await post("/verdicts", "[1]", "ingest")).status, 400);
    assert.equal((await send(run(1, [verdict("a")]))).status, 200);
    const res = await post("/query", JSON.stringify({ sql: "select * from patterns" }), "ingest");
    assert.deepEqual(
      ((await res.json()) as Row).rows.map((r: Row) => [r.tag, r.sessions]),
      [["a", 1]],
    );
  });

  it("serves the telemetry-query skill's script", async () => {
    const parsed = { statements: ["select 1"], limit: 3 };
    assert.deepEqual(parseArgs(["--limit", "3", "select 1"]), parsed);
    assert.deepEqual(parseArgs(["select 1", "--limit", "3"]), parsed);
    for (const bad of [[], ["--limit", "0", "select 1"], ["--limit", "abc", "select 1"]]) {
      assert.throws(() => parseArgs(bad), /usage/);
    }
    const [result] = await query(base, ["select count(*) as n from points"], 5, "ingest");
    assert.ok((result as Row).rows[0].n > 0);
    await assert.rejects(query(base, ["select 1"], 5, null), /401/);
    await assert.rejects(query(base, ["select nope"], 5, "ingest"), /400 on "select nope"/);
  });

  it("shows sign-in on every page until a cookie for the allowed login", async () => {
    for (const path of Object.keys(PAGES)) {
      for (const headers of [{}, { cookie: cookie("mallory") }]) {
        const html = await (await fetch(`${base}${path}`, { headers })).text();
        assert.match(html, /Sign in with GitHub/);
        assert.doesNotMatch(html, /example\/demo|Merged PRs/);
      }
    }
    const res = await fetch(`${base}/metrics?days=7&repo=example/demo`, {
      headers: { cookie: cookie() },
    });
    const html = await res.text();
    assert.match(html, /Metrics, last 7 days/);
    assert.match(html, /<p class="note" style="font-size:14px">demo\./);
    const mixed = await fetch(`${base}/metrics?days=7&repo=Example/Demo`, {
      headers: { cookie: cookie() },
    });
    assert.equal(await mixed.text(), html);
    for (const repo of ["example/demo", "example/other"])
      tmp.db
        .prepare(
          `INSERT INTO prs (repo, number, title, url, session, created_at, merged_at, state, updated_at)
           VALUES (?, 7, ?, 'u', 's7', ?, ?, 'merged', ?)`,
        )
        .run(repo, `Run in ${repo}`, Date.now() - 1000, Date.now(), Date.now());
    for (const repo of ["Example/Demo", "Example/Other"]) {
      const run = await fetch(`${base}/runs?pr=7&pr_repo=${repo}`, {
        headers: { cookie: cookie() },
      });
      assert.match(
        await run.text(),
        new RegExp(
          `<tr id="run" aria-current="true"><td data-label="PR"><a [^>]*>#7 Run in ${repo.toLowerCase()}<`,
        ),
      );
    }
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    for (const sort of ["cost", "bogus"]) {
      const sorted = await (
        await fetch(`${base}/runs?sort=${sort}`, { headers: { cookie: cookie() } })
      ).text();
      const current = sort === "cost" ? "&amp;sort=cost" : "";
      assert.match(
        sorted,
        new RegExp(`href="/runs\\?days=\\d+${current}" aria-current="true">`),
        sort,
      );
    }
    for (const path of ["/nope", "/p/example", "/toString", "/blueprint"]) {
      const missing = await fetch(`${base}${path}`, { headers: { cookie: cookie() } });
      assert.equal(missing.status, 404, path);
    }
    const moved = await fetch(`${base}/p/example/demo`, {
      redirect: "manual",
      headers: { cookie: cookie() },
    });
    assert.equal(moved.status, 302);
    assert.equal(moved.headers.get("location"), "/?repo=example%2Fdemo");
    const fallback = await (
      await fetch(`${base}/metrics?days=5`, { headers: { cookie: cookie() } })
    ).text();
    assert.match(fallback, /Metrics, last 30 days/);
  });

  it("signs in through GitHub and out again", async () => {
    const login = await fetch(`${base}/auth/login`, { redirect: "manual" });
    assert.match(
      login.headers.get("location") ?? "",
      /^https:\/\/github\.com\/login\/oauth\/authorize/,
    );
    const state = login.headers.get("set-cookie")!.match(/ft_oauth_state=([^;]+)/)![1];
    const back = await fetch(`${base}/auth/callback?code=c&state=${state}`, {
      redirect: "manual",
      headers: { cookie: `ft_oauth_state=${state}` },
    });
    assert.equal(back.status, 302);
    const set = back.headers.getSetCookie();
    assert.ok(set.some((c) => c.startsWith("ft_session=octo.")));
    assert.ok(set.some((c) => c.startsWith("ft_oauth_state=;")));
    const refused = await fetch(`${base}/auth/callback?code=c&state=x`, {
      headers: { cookie: "ft_oauth_state=y" },
    });
    assert.equal(refused.status, 403);
    const out = await fetch(`${base}/auth/logout`, { method: "POST", redirect: "manual" });
    assert.match(out.headers.get("set-cookie") ?? "", /ft_session=;.*Max-Age=0/);
  });

  it("renders from stored data while one GitHub sync runs, and waits before retrying a failure", async () => {
    const own = tempDb();
    loadFixtures(own.db);
    let clock = t0;
    let calls = 0;
    const failing = asFetch(async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 20));
      return { ok: false, status: 503, json: async () => ({}) };
    });
    const ownApp = createApp(config, {
      db: own.db,
      readDb: openReadOnly(own.path),
      fetchImpl: failing,
      now: () => clock,
    });
    const ownServer = createServer(ownApp);
    await new Promise<void>((resolve) => ownServer.listen(0, "127.0.0.1", resolve));
    const page = () =>
      fetch(`http://127.0.0.1:${portOf(ownServer)}/`, {
        headers: { cookie: sessionCookie("secret", "octo", clock).split(";")[0] },
      });
    const loads = await Promise.all([page(), page(), page()]);
    assert.deepEqual(
      loads.map((r) => r.status),
      [200, 200, 200],
    );
    await ownApp.startSyncIfStale();
    assert.equal(calls, 1);
    await page();
    await ownApp.startSyncIfStale();
    assert.equal(calls, 1);
    clock += 6 * 60_000;
    await page();
    await ownApp.startSyncIfStale();
    assert.equal(calls, 2);
    ownServer.close();
    own.cleanup();
  });

  it("answers while a prune runs, prunes once at a time, daily, and retries a failed one later", async (t) => {
    const own = tempDb();
    t.after(own.cleanup);
    t.mock.method(console, "error", () => {});
    const addOld = (n: number) => {
      for (let i = 0; i < n; i++)
        own.db
          .prepare("INSERT INTO raw (received_at, signal, hash, body) VALUES (0, 'logs', ?, '')")
          .run(`old ${i}`);
    };
    const old = () =>
      (own.db.prepare("SELECT COUNT(*) AS n FROM raw WHERE received_at = 0").get() as Row).n;
    const settled = async (done: () => boolean) => {
      const deadline = Date.now() + 10_000;
      while (!done()) {
        assert.ok(Date.now() < deadline, "the prune never finished");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    };
    let prunes = 0;
    let failing = false;
    const prepare = own.db.prepare.bind(own.db);
    own.db.prepare = (sql: string) => {
      if (sql.startsWith("DELETE FROM raw")) {
        prunes++;
        if (failing) throw new Error("disk is full");
      }
      return prepare(sql);
    };
    let clock = t0;
    const app = createApp(config, {
      db: own.db,
      readDb: openReadOnly(own.path),
      fetchImpl,
      now: () => clock,
    });
    const leftAtAnswer: number[] = [];
    const ownServer = createServer((req, res) => {
      const end = res.end.bind(res) as (...args: unknown[]) => typeof res;
      res.end = ((...args: unknown[]) => {
        leftAtAnswer.push(old());
        return end(...args);
      }) as typeof res.end;
      return app(req, res);
    });
    t.after(() => ownServer.close());
    await new Promise<void>((resolve) => ownServer.listen(0, "127.0.0.1", resolve));
    let sent = 0;
    const send = async () => {
      const res = await fetch(`http://127.0.0.1:${portOf(ownServer)}/v1/logs`, {
        method: "POST",
        headers: { authorization: "Bearer ingest" },
        body: JSON.stringify({ resourceLogs: [], n: sent++ }),
      });
      assert.equal(res.status, 200);
    };

    addOld(400);
    await Promise.all([send(), send(), send()]);
    assert.ok(leftAtAnswer[0] > 0, "the first answer didn't wait for the prune");
    clock += 5 * 60_000;
    await send();
    assert.equal(prunes, 1, "none starts while one runs, however long it takes");
    await settled(() => prunedAt(own.db) === t0);
    assert.equal(old(), 0);

    addOld(1);
    clock = t0 + DAY;
    await send();
    assert.equal(prunes, 1, "not due yet");
    failing = true;
    clock += 1;
    await send();
    assert.equal(prunes, 2);
    failing = false;
    clock += 5 * 60_000 - 1;
    await send();
    assert.equal(prunes, 2, "a failed prune waits before it is tried again");
    clock += 1;
    await send();
    await settled(() => prunedAt(own.db) === clock);
    assert.equal(old(), 0);
    assert.equal(prunes, 3);
  });

  it("syncs stale PRs on POST /sync before it answers, and names a repo whose sync fails", async (t) => {
    const own = tempDb();
    t.after(own.cleanup);
    let clock = t0;
    let failing = "example/broken";
    let during = async () => {};
    const calls: string[] = [];
    const github = asFetch(async (url) => {
      const repo = String(url).match(/repos\/([\w-]+\/[\w-]+)/)![1];
      calls.push(repo);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await during();
      if (repo === failing) return { ok: false, status: 503, json: async () => ({}) };
      return { ok: true, json: async () => [] };
    });
    const ownServer = createServer(
      createApp(
        { ...config, repos: ["example/broken", REPO] },
        { db: own.db, readDb: openReadOnly(own.path), fetchImpl: github, now: () => clock },
      ),
    );
    t.after(() => ownServer.close());
    await new Promise<void>((resolve) => ownServer.listen(0, "127.0.0.1", resolve));
    const sync = (token = "ingest") =>
      fetch(`http://127.0.0.1:${portOf(ownServer)}/sync`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      });
    const synced = async () => {
      const res = await sync();
      assert.equal(res.status, 200);
      return ((await res.json()) as Row).repos;
    };

    assert.equal((await sync("wrong")).status, 401);
    assert.deepEqual(calls, []);

    const partly = [
      { repo: "example/broken", synced_at: null, fresh: false },
      { repo: REPO, synced_at: t0, fresh: true },
    ];
    assert.deepEqual(await Promise.all([synced(), synced()]), [partly, partly]);
    assert.deepEqual(calls, ["example/broken", REPO], "two calls at once sync once");

    clock += 60_000;
    assert.deepEqual(await synced(), partly);
    assert.equal(calls.length, 2, "a fresh list is not synced again");

    clock = t0 + 5 * 60_000;
    failing = REPO;
    assert.deepEqual(await synced(), [
      { repo: "example/broken", synced_at: clock, fresh: true },
      { repo: REPO, synced_at: t0, fresh: false },
    ]);
    assert.equal(calls.length, 4);

    clock += 10 * 60_000;
    failing = "";
    const started = clock;
    during = async () => {
      clock += 6 * 60_000;
    };
    const slow = [
      { repo: "example/broken", synced_at: started, fresh: true },
      { repo: REPO, synced_at: started + 6 * 60_000, fresh: true },
    ];
    const first = synced();
    while (clock === started) await new Promise((resolve) => setTimeout(resolve, 1));
    assert.deepEqual(await Promise.all([first, synced()]), [slow, slow], "a sync past the limit");
    assert.equal(calls.length, 6);
  });

  it("syncs a repo that never synced though the others are fresh, and sends bytes while it does", async (t) => {
    const own = tempDb();
    t.after(own.cleanup);
    own.db.prepare("INSERT INTO sync VALUES (?, ?)").run(REPO, t0);
    t.mock.timers.enable({ apis: ["setInterval"] });
    const github = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const ownServer = createServer(
      createApp(
        { ...config, repos: [REPO, "example/new"] },
        {
          db: own.db,
          readDb: openReadOnly(own.path),
          fetchImpl: asFetch(async () => {
            asked.resolve();
            await github.promise;
            return { ok: true, json: async () => [] };
          }),
          now: () => t0,
        },
      ),
    );
    t.after(() => ownServer.close());
    await new Promise<void>((resolve) => ownServer.listen(0, "127.0.0.1", resolve));
    const answer = fetch(`http://127.0.0.1:${portOf(ownServer)}/sync`, {
      method: "POST",
      headers: { authorization: "Bearer ingest" },
    });
    await asked.promise;
    t.mock.timers.tick(15_000);
    const res = await answer; // the headers came with the first space, before GitHub answered
    github.resolve();
    const text = await res.text();
    assert.match(text, /^ \{/);
    assert.deepEqual(JSON.parse(text).repos, [
      { repo: REPO, synced_at: t0, fresh: true },
      { repo: "example/new", synced_at: t0, fresh: true },
    ]);
  });
});
