import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";

import { bearerOk, sessionCookie, signedInLogin } from "./auth.mjs";
import { duration, overview, project } from "./dashboard.mjs";
import { ingest, openDb, openReadOnly, prune } from "./db.mjs";
import { prRow, sessionFromBody, syncRepo, tierFromBody } from "./github.mjs";
import { keptToolFields, logRows, metricRows, spanRows } from "./ingest.mjs";
import { median, summary } from "./metrics.mjs";
import { readOnlyProblem, runQuery } from "./query.mjs";
import { parseArgs, query } from "../files/.claude/skills/telemetry-query/telemetry-query.mjs";
import { createApp } from "./server.mjs";

const fixture = (name) => readFileSync(new URL(`fixtures/${name}.json`, import.meta.url), "utf8");
const SESSION = "01FIXTURESESSION0000000";
const REPO = "example/demo";
const DAY = 86_400_000;

function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), "telemetry-"));
  const path = join(dir, "t.db");
  return { path, db: openDb(path), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function loadFixtures(db, now) {
  for (const signal of ["logs", "metrics", "traces"]) ingest(db, signal, fixture(signal), now);
}

const firstTs = () => Math.min(...logRows(JSON.parse(fixture("logs"))).map((r) => r.ts));

function pull(overrides = {}) {
  const t0 = firstTs();
  return {
    number: 7,
    title: "Add a thing",
    html_url: "https://github.com/example/demo/pull/7",
    body: `Does a thing.\n\n**Tier:** look, user said yes\n\nhttps://claude.ai/code/session_${SESSION}`,
    state: "closed",
    created_at: new Date(t0 + 60_000).toISOString(),
    updated_at: new Date(t0 + 400_000).toISOString(),
    merged_at: new Date(t0 + 300_000).toISOString(),
    merge_commit_sha: "abc123",
    ...overrides,
  };
}

const readyEvents = (t0) => [
  {
    event: "labeled",
    label: { name: "ready-to-ship" },
    created_at: new Date(t0 + 100_000).toISOString(),
  },
  {
    event: "unlabeled",
    label: { name: "ready-to-ship" },
    created_at: new Date(t0 + 150_000).toISOString(),
  },
  {
    event: "labeled",
    label: { name: "ready-to-ship" },
    created_at: new Date(t0 + 200_000).toISOString(),
  },
  {
    event: "unlabeled",
    label: { name: "ready-to-ship" },
    created_at: new Date(t0 + 310_000).toISOString(),
  },
  { event: "labeled", label: { name: "other" }, created_at: new Date(t0).toISOString() },
];

const runs = (t0) => ({
  workflow_runs: [
    { conclusion: "failure", updated_at: new Date(t0 + 320_000).toISOString() },
    { conclusion: "success", updated_at: new Date(t0 + 360_000).toISOString() },
  ],
});

function fakeGitHub(t0) {
  return async (path) => {
    if (path.includes("/pulls?")) return [pull()];
    if (path.includes("/events")) return readyEvents(t0);
    if (path.includes("/actions/runs")) return runs(t0);
    throw new Error(`unexpected ${path}`);
  };
}

describe("ingest", () => {
  it("reads every signal Claude Code sent, tagged with the session and repo", () => {
    const logs = logRows(JSON.parse(fixture("logs")));
    const points = metricRows(JSON.parse(fixture("metrics")));
    const spans = spanRows(JSON.parse(fixture("traces")));
    assert.ok(logs.some((r) => r.name === "tool_result"));
    assert.ok(logs.some((r) => r.name === "subagent_completed"));
    assert.ok(points.some((r) => r.metric === "claude_code.cost.usage" && r.value > 0));
    assert.ok(spans.some((r) => r.name === "claude_code.interaction"));
    for (const row of [
      ...logs.filter((r) => r.name !== "managed_settings_resolved"),
      ...points,
      ...spans,
    ]) {
      assert.equal(row.session, SESSION);
      if (row.name !== "plugin_loaded") assert.equal(row.repo, REPO);
    }
  });

  it("drops identity and content, keeping only commands, paths and names from tool input", () => {
    const stored = JSON.stringify([
      ...logRows(JSON.parse(fixture("logs"))),
      ...metricRows(JSON.parse(fixture("metrics"))),
      ...spanRows(JSON.parse(fixture("traces"))),
    ]);
    for (const key of [
      "user.email",
      "user.account_uuid",
      "organization.id",
      '"prompt"',
      '"response"',
    ]) {
      assert.ok(!stored.includes(key), key);
    }
    const results = logRows(JSON.parse(fixture("logs"))).filter((r) => r.name === "tool_result");
    const input = (tool) =>
      JSON.parse(results.find((r) => r.attrs.tool_name === tool).attrs.tool_input);
    assert.deepEqual(input("Bash"), { command: "echo hello" });
    assert.deepEqual(input("Agent"), { subagent_type: "general-purpose" });
  });

  it("drops tool input with no kept field, or that isn't JSON", () => {
    assert.equal(keptToolFields('{"content":"secret"}'), undefined);
    assert.equal(keptToolFields("not json"), undefined);
    assert.equal(keptToolFields('{"file_path":"a.ts","content":"x"}'), '{"file_path":"a.ts"}');
  });
});

describe("storage", () => {
  it("stores rows and rolls cost up by week, and prunes by age", () => {
    const { db, cleanup } = tempDb();
    const now = firstTs() + DAY;
    loadFixtures(db, now);
    const count = (table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
    assert.ok(count("events") > 0 && count("points") > 0 && count("spans") > 0);
    const weekly = db
      .prepare("SELECT value FROM weekly WHERE metric = 'claude_code.cost.usage'")
      .get();
    const points = db
      .prepare("SELECT SUM(value) AS v FROM points WHERE metric = 'claude_code.cost.usage'")
      .get();
    assert.ok(Math.abs(weekly.value - points.v) < 1e-9);
    prune(db, now + 31 * DAY);
    assert.equal(count("raw"), 0);
    assert.ok(count("events") > 0);
    prune(db, now + 400 * DAY);
    assert.equal(count("events") + count("points") + count("spans"), 0);
    assert.ok(count("weekly") > 0);
    cleanup();
  });
});

describe("GitHub", () => {
  it("reads the session line and tier from a PR body", () => {
    assert.equal(
      sessionFromBody(`x https://claude.ai/code/session_A\ny https://claude.ai/code/session_B`),
      "B",
    );
    assert.equal(sessionFromBody("no session"), null);
    assert.equal(tierFromBody("**Tier:** go-ahead, yes"), "go-ahead");
    assert.equal(tierFromBody(""), null);
  });

  it("counts send-backs before the merge and takes the successful deploy", () => {
    const t0 = firstTs();
    const row = prRow(REPO, pull(), readyEvents(t0), runs(t0).workflow_runs);
    assert.equal(row.sendBacks, 1);
    assert.equal(row.readyAt, t0 + 200_000);
    assert.equal(row.deployedAt, t0 + 360_000);
    assert.equal(row.session, SESSION);
    assert.equal(row.tier, "look");
  });

  it("syncs PRs, joins them to session cost, and fills a deploy that lands later", async () => {
    const { db, cleanup } = tempDb();
    const t0 = firstTs();
    loadFixtures(db, t0);
    const noDeployYet = async (path) =>
      path.includes("/actions/runs") ? { workflow_runs: [] } : fakeGitHub(t0)(path);
    await syncRepo(db, noDeployYet, REPO, t0 + DAY);
    assert.equal(db.prepare("SELECT deployed_at FROM prs").get().deployed_at, null);
    await syncRepo(
      db,
      async (path) => (path.includes("/pulls?") ? [] : fakeGitHub(t0)(path)),
      REPO,
      t0 + DAY,
    );
    const s = summary(db, { from: t0 - DAY, repo: REPO });
    assert.equal(s.merged, 1);
    assert.ok(s.costPerPr > 0);
    assert.equal(s.prs[0].deployed_at, t0 + 360_000);
    assert.equal(s.sendBackRate, 1);
    assert.equal(s.unshipped, 0);
    db.prepare(
      `INSERT INTO prs (repo, number, title, url, created_at, merged_at, state, updated_at)
       VALUES (?, 8, 'No telemetry', 'u', ?, ?, 'merged', ?)`,
    ).run(REPO, t0, t0 + 1000, t0);
    const withUntracked = summary(db, { from: t0 - DAY, repo: REPO });
    assert.equal(withUntracked.merged, 2);
    assert.equal(withUntracked.costPerPr, s.costPerPr);
    assert.equal(withUntracked.promptsPerPr, s.promptsPerPr);
    cleanup();
  });
});

describe("query", () => {
  it("refuses anything but one read", () => {
    assert.equal(readOnlyProblem("select 1"), null);
    assert.match(readOnlyProblem("delete from events"), /only SELECT/);
    assert.match(readOnlyProblem("select 1; select 2"), /one statement/);
    assert.match(readOnlyProblem("with x as (select 1) insert into raw select 1"), /write/);
  });

  it("caps rows on a read-only connection", () => {
    const { db, path, cleanup } = tempDb();
    loadFixtures(db, Date.now());
    const result = runQuery(openReadOnly(path), "select name from events", 2);
    assert.equal(result.rows.length, 2);
    assert.equal(result.truncated, true);
    assert.throws(() => openReadOnly(path).exec("delete from events"));
    cleanup();
  });
});

describe("auth", () => {
  it("accepts its own signed cookie until it expires", () => {
    const cookie = sessionCookie("s3cret", "octo", 0).split(";")[0];
    const req = { headers: { cookie } };
    assert.equal(signedInLogin(req, "s3cret", 1), "octo");
    assert.equal(signedInLogin(req, "other", 1), null);
    assert.equal(signedInLogin(req, "s3cret", 31 * DAY), null);
    assert.equal(
      signedInLogin({ headers: { cookie: cookie.replace("octo", "evil") } }, "s3cret", 1),
      null,
    );
  });

  it("checks the bearer token", () => {
    assert.equal(bearerOk({ headers: { authorization: "Bearer t" } }, "t"), true);
    assert.equal(bearerOk({ headers: { authorization: "Bearer x" } }, "t"), false);
    assert.equal(bearerOk({ headers: {} }, "t"), false);
    assert.equal(bearerOk({ headers: { authorization: "Bearer " } }, ""), false);
  });
});

describe("dashboard", () => {
  it("renders the overall and project pages from synced data", async () => {
    const { db, cleanup } = tempDb();
    const t0 = firstTs();
    loadFixtures(db, t0);
    await syncRepo(db, fakeGitHub(t0), REPO, t0 + DAY);
    const all = overview(db, { login: "octo", days: 30, now: t0 + DAY });
    assert.match(all, /All projects, last 30 days/);
    assert.match(all, /href="\/p\/example\/demo\?days=30"/);
    const one = project(db, { login: "octo", days: 30, repo: REPO, prNumber: 7, now: t0 + DAY });
    assert.match(one, /#7 Add a thing: sessions over time/);
    assert.match(one, /general-purpose/);
    assert.match(one, /class="pill look"/);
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
  let server;
  let base;
  let tmp;
  const config = {
    ingestToken: "ingest",
    sessionSecret: "secret",
    origin: "http://localhost",
    clientId: "id",
    clientSecret: "client-secret",
    allowedLogin: "octo",
    githubToken: null,
    repos: [],
  };

  before(async () => {
    tmp = tempDb();
    server = createServer(createApp(config, { db: tmp.db, readDb: openReadOnly(tmp.path) }));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => {
    server.close();
    tmp.cleanup();
  });

  const post = (path, body, token) =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body,
    });

  it("takes OTLP only with the token", async () => {
    assert.equal((await post("/v1/logs", fixture("logs"))).status, 401);
    assert.equal((await post("/v1/logs", fixture("logs"), "wrong")).status, 401);
    for (const signal of ["logs", "metrics", "traces"]) {
      assert.equal((await post(`/v1/${signal}`, fixture(signal), "ingest")).status, 200);
    }
    assert.equal((await post("/v1/other", "{}", "ingest")).status, 405);
  });

  it("answers read-only queries with the token", async () => {
    const res = await post(
      "/query",
      JSON.stringify({ sql: "select count(*) as n from events" }),
      "ingest",
    );
    assert.equal(res.status, 200);
    assert.ok((await res.json()).rows[0].n > 0);
    assert.equal(
      (await post("/query", JSON.stringify({ sql: "drop table events" }), "ingest")).status,
      400,
    );
    assert.equal((await post("/query", JSON.stringify({ sql: "select 1" }))).status, 401);
  });

  it("serves the telemetry-query skill's script", async () => {
    assert.deepEqual(parseArgs(["--limit", "3", "select 1"]), { statements: ["select 1"], limit: 3 });
    assert.throws(() => parseArgs([]), /usage/);
    const [result] = await query(base, ["select count(*) as n from points"], 5, "ingest");
    assert.ok(result.rows[0].n > 0);
    await assert.rejects(query(base, ["select 1"], 5, null), /401/);
  });

  it("shows sign-in until a valid session cookie, then the dashboard", async () => {
    assert.match(await (await fetch(`${base}/`)).text(), /Sign in with GitHub/);
    const cookie = sessionCookie("secret", "octo").split(";")[0];
    const res = await fetch(`${base}/?days=7`, { headers: { cookie } });
    assert.match(await res.text(), /All projects, last 7 days/);
    assert.equal((await fetch(`${base}/nope`, { headers: { cookie } })).status, 404);
    const login = await fetch(`${base}/auth/login`, { redirect: "manual" });
    assert.match(
      login.headers.get("location"),
      /^https:\/\/github\.com\/login\/oauth\/authorize\?client_id=id/,
    );
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
  });
});
