import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { gzipSync } from "node:zlib";

import { parseArgs, query } from "../files/.claude/skills/telemetry-query/telemetry-query.mts";
import { bearerOk, finishLogin, sessionCookie, signedInLogin } from "./auth.ts";
import { duration, overview, project } from "./dashboard.ts";
import { ingest, openDb, openReadOnly, prune, prunedAt, recordVerdicts, runProblem } from "./db.ts";
import { deployTime, prRow, sessionFromBody, syncRepo, tierFromBody } from "./github.ts";
import { keptToolFields, logRows, metricRows, redact, spanRows } from "./ingest.ts";
import {
  costBy,
  leadOf,
  median,
  patterns,
  stagesOf,
  summary,
  timeline,
  weeklyCostPerPr,
} from "./metrics.ts";
import { readOnlyProblem, runQuery } from "./query.ts";
import { configFromEnv, createApp } from "./server.ts";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import type { Otlp } from "./ingest.ts";
import type { Run, Signal } from "./db.ts";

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
  { name, session = "s1", repo = REPO }: { name: string; session?: string; repo?: string },
) {
  db.prepare(
    "INSERT INTO events (ts, name, session, repo, tool, tool_input, attrs) VALUES (?, ?, ?, ?, ?, ?, '{}')",
  ).run(t0, name, session, repo, null, null);
}

function addCost(
  db: DatabaseSync,
  {
    session = "s1",
    repo = REPO,
    value = 1,
    attrs = {},
  }: { session?: string; repo?: string | null; value?: number; attrs?: object },
) {
  db.prepare(
    "INSERT INTO points (ts, metric, value, session, repo, attrs) VALUES (?, 'claude_code.cost.usage', ?, ?, ?, ?)",
  ).run(t0, value, session, repo, JSON.stringify(attrs));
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
  calls = [],
}: { pulls?: Row[]; runs?: Row[]; calls?: string[] } = {}) {
  return async (path: string) => {
    calls.push(path);
    if (path.includes("/pulls?")) return pulls;
    if (path.includes("/events")) return readyEvents;
    if (path.includes("/actions/runs")) return { workflow_runs: runs };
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

  it("prunes raw after 30 days and rows after a year, keeping weekly sums", () => {
    const { db, cleanup } = tempDb();
    loadFixtures(db);
    assert.equal(prunedAt(db), 0);
    prune(db, t0 + 31 * DAY);
    assert.equal(count(db, "raw"), 0);
    assert.ok(count(db, "events") > 0);
    assert.equal(prunedAt(db), t0 + 31 * DAY);
    prune(db, t0 + 400 * DAY);
    assert.equal(count(db, "events") + count(db, "points") + count(db, "spans"), 0);
    assert.ok(count(db, "weekly") > 0);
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

  it("replaces a rescored run, counts distinct sessions per tag, and keeps clean runs", () => {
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
          scored: 3,
          projects: 1,
          repos: REPO,
          last_scored: t0 + 3,
        },
      ],
    );
    prune(db, t0 + 365 * DAY + 3);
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
  it("gives null stages and lead where a time is missing or out of order", () => {
    const pr = { started_at: null, created_at: 10, ready_at: 5, merged_at: 20, deployed_at: null };
    assert.deepEqual(stagesOf(pr), { working: null, review: null, queue: 15, deploy: null });
    assert.equal(leadOf({ started_at: 1, created_at: 5, merged_at: 9, deployed_at: 11 }), 10);
    assert.equal(leadOf({ started_at: null, created_at: 5, merged_at: 9, deployed_at: null }), 4);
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
    ];
    const weeks = weeklyCostPerPr(prs, now);
    assert.deepEqual(
      weeks.map((w) => w.value),
      [1, null, null, null, null, null, 3, 6],
    );
    assert.equal(weeks[7].count, 2);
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
    const t = timeline(db, SESSION);
    assert.equal(t.working.length, 1);
    assert.equal(t.waiting.length, 2);
    assert.deepEqual(
      t.subagents.map((s) => s.attrs.subagent_type),
      ["general-purpose"],
    );
    assert.equal(t.slowestTool!.tool, "Agent");
    assert.deepEqual({ ...t.hooks }, { runs: 1, ms: 1500 });
    assert.equal(t.permissionAsks, 1);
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
  it("renders the overall and project pages from synced data", async () => {
    const { db, cleanup } = tempDb();
    loadFixtures(db);
    await syncRepo(db, fakeGitHub(), REPO, t0 + DAY);
    const all = overview(db, { login: "octo", days: 30, now: t0 + DAY });
    assert.match(all, /All projects, last 30 days/);
    assert.match(all, /href="\/p\/example\/demo\?days=30"/);
    const one = project(db, { login: "octo", days: 30, repo: REPO, prNumber: 7, now: t0 + DAY });
    assert.match(one, /#7 Add a thing: sessions over time/);
    assert.match(one, /general-purpose/);
    assert.match(one, /class="pill look"/);
    assert.match(one, /data-label="Lead time"/);
    assert.doesNotMatch(all, /Repeated failures/);
    assert.doesNotMatch(all, /Worth a look/);
    assert.doesNotMatch(one, /Worth a look/);
    for (let n = 101; n <= 106; n++) {
      addPr(db, { number: n, session: `v${n}` });
      recordVerdicts(db, run(n, n < 106 ? [verdict("a:b")] : [verdict("c")]), t0);
    }
    const withPatterns = overview(db, { login: "octo", days: 30, now: t0 + DAY });
    assert.match(withPatterns, /Repeated failures/);
    assert.match(
      withPatterns,
      /<td data-label="Failure"><span style="text-align:right;max-width:60%">a:b<\/span><\/td>/,
    );
    assert.match(withPatterns, /<td data-label="Sessions"><span class="num">5<\/span><\/td>/);
    assert.match(withPatterns, /<td data-label="Share of scored">83%<\/td>/);
    assert.match(
      withPatterns,
      /<td data-label="Failure"><span style="text-align:right;max-width:60%">c<\/span><\/td>/,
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
    for (const path of ["/", "/p/example/demo"]) {
      for (const headers of [{}, { cookie: cookie("mallory") }]) {
        const html = await (await fetch(`${base}${path}`, { headers })).text();
        assert.match(html, /Sign in with GitHub/);
        assert.doesNotMatch(html, /example\/demo|Merged PRs/);
      }
    }
    const res = await fetch(`${base}/p/example/demo?days=7`, { headers: { cookie: cookie() } });
    const html = await res.text();
    assert.match(html, /demo, last 7 days/);
    const mixed = await fetch(`${base}/p/Example/Demo?days=7`, { headers: { cookie: cookie() } });
    assert.equal(await mixed.text(), html);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff");
    const missing = await fetch(`${base}/nope`, { headers: { cookie: cookie() } });
    assert.equal(missing.status, 404);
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
});
