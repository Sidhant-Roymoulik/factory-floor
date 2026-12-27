import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseConfig } from "./files/.claude/hooks/config.mts";
import type { Owed } from "./files/.claude/hooks/owed.mts";
import {
  addNotes,
  addReports,
  chatNote,
  checkBody,
  handedOff,
  parseSection,
  parseSettled,
  place,
  render,
  unfinished,
  unmarked,
} from "./files/.claude/skills/review/review-report.mts";
import type { Note, Review } from "./files/.claude/skills/review/review-report.mts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FACTORY_JSON = readFileSync(join(HERE, ".claude/factory.json"), "utf8");
const config = parseConfig(FACTORY_JSON);
const owes = (...names: string[]): Owed[] =>
  names.map((name) => ({ kind: "review", name, path: "a.ts" }));
const section = (name: string, verdict: string, ...bullets: string[]) =>
  `## ${name}\n\n${bullets.map((b) => `- ${b}`).join("\n")}\n\nVerdict: ${verdict}`;
const review = (): Review => ({ passes: [], findings: [] });
const LINK = "https://claude.ai/code/session_01Abc";
const FIELDS = `What it does.\n\n**Proof:** no screen changed.\n\n**Tier:** auto.\n\n${LINK}\n`;

/** tests blocks on pass 1 and passes the fix on pass 2; security leaves a declined minor. */
function finished() {
  const r = review();
  addReports(r, "aaaaaaa1", [
    [section("tests", "blocking", "**should fix** No test, `a.ts:1`: x | y.")],
    [section("security", "pass", "**minor** Token in the log, `a.ts:2`: SECRETDETAIL.")],
  ]);
  addReports(r, "aaaaaaa1", [["F1 — **Confirmed**: broke it and the suite passed.\n\n$ npm test"]]);
  addNotes(
    r,
    {
      F1: { fixed: "bbbbbbb" },
      F2: { mark: "Confirmed", evidence: "SECRETDETAIL is printed.", declined: "SECRETDETAIL" },
    },
    config,
  );
  addReports(r, "bbbbbbb2", [[section("tests", "pass")]]);
  return r;
}
const complete = () => place(FIELDS, render(finished(), "claude/x"));

test("a section gives its verdict and each whole finding", () => {
  const text = [
    "Done.",
    "## tests",
    "",
    "- **should fix** First line",
    "  goes on.",
    "",
    "  ```ts",
    "- **minor** not a finding, in a fence",
    "  ```",
    "- **minor** (security) Second.",
    "",
    "### Fixed since",
    "The earlier finding is fixed.",
    "",
    "**Verdict: blocking**",
  ].join("\n");
  const s = parseSection(text);
  assert.ok(s && typeof s !== "string");
  assert.equal(s.verdict, "blocking");
  assert.deepEqual(
    s.findings.map((f) => f.severity),
    ["should fix", "minor"],
  );
  assert.match(s.findings[0].text, /^First line goes on\./);
  assert.equal(s.findings[1].text, "(security) Second.");
});

test("a section with no verdict, or one its findings contradict, is refused", () => {
  assert.equal(parseSection("Nothing to see"), null);
  assert.match(String(parseSection("## tests\n\nAll fine.")), /not a verdict/);
  assert.match(String(parseSection(section("tests", "blocking"))), /don't match/);
  assert.match(String(parseSection(section("tests", "pass", "**blocking** x"))), /don't match/);
});

test("the verifier's marks are read with their one-line reason", () => {
  assert.deepEqual(
    parseSettled(
      "F1 — **Confirmed**: it threw.\n$ node x\n\n**F12** - **Rejected**\nLine 4 guards it.",
    ),
    [
      { id: "F1", mark: "Confirmed", evidence: "it threw." },
      { id: "F12", mark: "Rejected", evidence: "Line 4 guards it." },
    ],
  );
});

test("a pass names the reviewer, mark and evidence it still lacks", () => {
  const r = review();
  addReports(r, "a", [[section("tests", "blocking", "**should fix** x", "**minor** y")]]);
  assert.deepEqual(unmarked(r, owes("tests", "correctness")), [
    "correctness: no report from this reviewer, owed for a.ts",
    "F1 (should fix, tests): no mark",
    "F2 (minor, tests): no mark",
  ]);
});

test("the session can't mark a serious finding, decline one, or mark without evidence", () => {
  const refusals: [string, Note, RegExp][] = [
    ["F1", { mark: "Rejected", evidence: "I say so" }, /the verifier settles it/],
    ["F1", { declined: "too much work" }, /only a minor/],
    ["F1", { same: "F2" }, /verifier settles this one/],
    ["F2", { mark: "Confirmed" }, /needs its evidence/],
    ["F2", { mark: "Fine", evidence: "x" }, /mark is one of/],
    ["F2", { grade: "should fix", declined: "small" }, /only a minor/],
    ["F2", { fixed: "nope" }, /not a commit/],
    ["F2", { fixed: "abc1234", declined: "x" }, /more than one/],
    ["F2", { declined: " " }, /needs its reason/],
    ["F2", { outcome: "fixed" } as Note, /unknown outcome/],
    ["F9", {}, /not a finding/],
  ];
  for (const [id, note, why] of refusals) {
    const r = review();
    addReports(r, "a", [
      [section("tests", "blocking", "**should fix** x", "**minor** y", "**minor** z")],
    ]);
    addNotes(r, { F2: { mark: "Confirmed", evidence: "seen" } }, config);
    const refused = addNotes(r, { [id]: note }, config, (sha) => sha === "abc1234");
    assert.match(refused.join("\n"), why, JSON.stringify(note));
  }
});

test("the session marks the visual reviewer's findings at any severity", () => {
  const r = review();
  addReports(r, "a", [[section("visual", "blocking", "**should fix** wraps at 1440")]]);
  assert.deepEqual(addNotes(r, { F1: { mark: "Confirmed", evidence: "seen" } }, config), []);
});

test("a finding raised twice shares its twin's mark and later outcome", () => {
  const r = review();
  addReports(r, "a", [
    [section("tests", "blocking", "**should fix** x")],
    [section("correctness", "blocking", "**should fix** also x")],
  ]);
  addReports(r, "a", [["F1 — **Confirmed**: ran it"]]);
  assert.deepEqual(addNotes(r, { F2: { same: "F1" } }, config), []);
  addNotes(r, { F1: { fixed: "abc" } }, config);
  assert.equal(r.findings[1].mark, "Confirmed");
  assert.equal(r.findings[1].outcome?.kind, "fixed");
});

test("a fix counts only once the reviewer that raised it has reviewed again", () => {
  const r = finished();
  assert.deepEqual(unfinished(r, owes("tests", "security")), []);
  r.passes.pop();
  assert.deepEqual(unfinished(r, owes("tests")), [
    "F1 (should fix, tests): fixed, but tests has not reviewed the fix",
  ]);
  delete r.findings[1].outcome;
  assert.match(unfinished(r, []).join("\n"), /F2 .*no outcome/);
});

test("the chat note has each verdict, the counts, what holds, and what the PR body leaves out", () => {
  const r = finished();
  r.passes.pop();
  const note = chatNote(r);
  assert.match(note, /Review pass 1: blocking\.\*\* tests blocking, security pass/);
  assert.match(note, /2 findings: 2 confirmed, 0 rejected, 0 unverified/);
  assert.match(note, /To fix: F1 .*No test/);
  assert.match(note, /Kept out of the PR body: F2 .*SECRETDETAIL/);
});

test("the report goes above the session link, and a new one replaces it", () => {
  const body = complete();
  assert.ok(body.trimEnd().endsWith(LINK));
  assert.ok(body.indexOf("**Tier:**") < body.indexOf("**Review:**"));
  assert.equal(place(body, render(finished(), "claude/x")), body);
  const both = place(body, render(finished(), "ship/1"));
  assert.equal(both.match(/<!-- review-report /g)?.length, 2);
});

test("a security finding left open or already there keeps its details out of the PR", () => {
  assert.doesNotMatch(complete(), /SECRETDETAIL/);
  assert.match(complete(), /F2 · minor · security · pass 1 · Confirmed\*\* withheld/);
  const r = finished();
  r.findings[1].outcome = { kind: "fixed", note: "abc" };
  assert.match(render(r, "k"), /SECRETDETAIL/);
  r.findings[1].text += " Pre-existing.";
  assert.doesNotMatch(render(r, "k"), /SECRETDETAIL/);
});

test("a finding's text can't end the report, mention, link or close anything", () => {
  const r = finished();
  r.findings[0].text =
    "Fixes #12 for @someone --> `<!-- /review-report -->` `@code` " + "z".repeat(900);
  const out = render(r, "k");
  assert.equal(out.match(/<!-- \/review-report -->/g)?.length, 1);
  assert.doesNotMatch(out, /#12|@someone/);
  assert.match(out, /`@code`/);
  assert.deepEqual(checkBody(place(FIELDS, out), owes("tests", "security"), config), []);
});

test("a complete PR body passes, and one lacking anything says what", () => {
  const owed = owes("tests", "security");
  assert.deepEqual(checkBody(complete(), owed, config), []);
  assert.deepEqual(checkBody(complete().replace(/\n/g, "\r\n"), owed, config), []);
  const without: [string | RegExp, string, RegExp][] = [
    [/<!-- review-report[\s\S]*\/review-report -->/, "", /no review report/],
    [/- \*\*security:\*\*.*\n/, "", /security: no verdict/],
    [", pass 2 pass", "", /F1: fixed, but tests has no later verdict/],
    [/  - Evidence: broke.*\n/, "", /F1: no evidence/],
    [/  - Outcome: fixed.*\n/, "", /F1: no outcome/],
    ["Outcome: fixed", "Outcome: declined", /F1: should fix, so it can't be declined/],
    [" · Confirmed", "", /can't read this line/],
    ["**Proof:** no screen changed.", "**Proof:**", /no \*\*Proof/],
    ["**Tier:** auto.", "", /no \*\*Tier/],
    ["**Tier:** auto.", "**Tier:** look.", /needs the user's words/],
  ];
  for (const [from, to, why] of without) {
    const body = complete().replace(from, to);
    assert.notEqual(body, complete(), String(from));
    assert.match(checkBody(body, owed, config).join("\n"), why);
  }
});

test("the tier must be at least what the paths make it, with the user's words", () => {
  const owed: Owed[] = [...owes("tests"), { kind: "yes", name: "engines", path: "a.ts" }];
  const says = (tier: string) =>
    checkBody(complete().replace("**Tier:** auto.", `**Tier:** ${tier}`), owed, config);
  assert.match(says("auto").join(), /make it go-ahead/);
  assert.match(says("go-ahead, engines").join(), /user's words/);
  assert.deepEqual(says('go-ahead, engines. The user: "ship it"'), []);
});

test("a PR that owes no reviewer still needs its report, proof and tier", () => {
  const body = place(FIELDS, render(review(), "claude/sync"));
  assert.match(body, /no reviewer owed/);
  assert.deepEqual(checkBody(body, [], config), []);
  assert.match(checkBody(FIELDS, [], config).join(), /no review report/);
});

test("the check waits for the label, or for a ready PR where no captain lands it", () => {
  const pull = (draft: boolean, ...names: string[]) => ({
    body: "",
    draft,
    labels: names.map((name) => ({ name })),
  });
  const captain = { captain: { environment: "x" } };
  assert.equal(handedOff(pull(false), captain), false);
  assert.equal(handedOff(pull(false, "ready-to-ship"), captain), true);
  assert.equal(handedOff(pull(true), {}), false);
  assert.equal(handedOff(pull(false), {}), true);
});

// --- The commands, in a scratch project

const SCRIPT = ".claude/skills/review/review-report.mts";

function project() {
  const root = mkdtempSync(join(tmpdir(), "review-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  cpSync(join(HERE, "files"), root, { recursive: true });
  writeFileSync(join(root, ".claude/factory.json"), FACTORY_JSON);
  mkdirSync(join(root, ".claude/project"));
  writeFileSync(
    join(root, ".claude/project/owed.json"),
    JSON.stringify({ reviewers: { tests: { paths: ["*.ts"] } }, userYes: {} }),
  );
  git("init", "-qb", "main");
  git("add", ".");
  git("commit", "-qm", "base");
  git("switch", "-qc", "claude/x");
  writeFileSync(join(root, "a.ts"), "1");
  git("add", ".");
  git("commit", "-qm", "change");
  const home = join(root, ".git/home");
  const dir = join(home, "projects/-p/sid/subagents");
  mkdirSync(dir, { recursive: true });
  const line = (type: string, content: unknown) =>
    JSON.stringify({ type, message: { content } }) + "\n";
  const agent = (name: string, prompt: string, ...blocks: object[]) =>
    writeFileSync(
      join(dir, `agent-${name}.jsonl`),
      line("user", prompt) + blocks.map((b) => line("assistant", [b])).join(""),
    );
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: "sid" },
    });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  return { root: git("rev-parse", "--show-toplevel"), git, agent, run };
}
const text = (t: string) => ({ type: "text", text: t });
const handback = (message: string) => ({
  type: "tool_use",
  name: "SubagentHandback",
  input: { message },
});

test("a review runs from the subagents' own transcripts to a PR body that passes", () => {
  const { root, git, agent, run } = project();
  const at = `Review ${root}`;
  const first = section("tests", "blocking", "**should fix** no test");
  const body = join(root, ".git/BODY");
  const notes = join(root, ".git/notes.json");
  writeFileSync(body, FIELDS);

  assert.match(run("collect").out, /tests: no report/);
  agent("other", "Review /elsewhere", handback(first));
  assert.match(run("collect").out, /1 reports left out/);

  agent("r", at, text(first), handback(first), text("Sent."));
  const collected = run("collect");
  assert.equal(collected.status, 1);
  assert.match(collected.out, /F1 \(should fix, tests\): no test/);
  assert.doesNotMatch(run("collect").out, /F2/);
  assert.equal(run("report", body).status, 1);
  assert.equal(readFileSync(body, "utf8"), FIELDS);

  agent("v", at, handback("F1 — **Confirmed**: it is untested."));
  assert.match(run("collect").out, /Review pass 1: blocking/);

  writeFileSync(join(root, "a.test.ts"), "2");
  git("add", ".");
  git("commit", "-qm", "fix");
  writeFileSync(notes, JSON.stringify({ F1: { fixed: "0000000" } }));
  assert.match(run("note", notes).out, /not a commit on this branch/);
  writeFileSync(notes, JSON.stringify({ F1: { fixed: git("rev-parse", "--short", "HEAD") } }));
  assert.equal(run("note", notes).status, 0);
  assert.match(run("report", body).out, /tests has not reviewed the fix/);

  // the same reviewer, resumed
  agent("r", at, text(first), handback(first), text("Sent."), handback(section("tests", "pass")));
  assert.match(run("collect").out, /Review pass 2: pass\.\*\* tests pass/);
  assert.equal(run("report", body).status, 0);
  assert.equal(run("check", body).status, 0);

  writeFileSync(body, FIELDS);
  assert.equal(run("check", body).status, 1);
});

test("collect reads a saved report when there is no transcript", () => {
  const { root, run } = project();
  writeFileSync(join(root, ".git/tests.md"), section("tests", "pass"));
  assert.match(run("collect", "--from", join(root, ".git/tests.md")).out, /Review pass 1: pass/);
});

test("ci reads the live PR, every page of its files, and fails an incomplete body", async () => {
  const { root } = project();
  const event = join(root, ".git/event.json");
  writeFileSync(event, JSON.stringify({ pull_request: { number: 7, body: "stale", labels: [] } }));
  let pull = { body: "", draft: false, labels: [] as { name: string }[] };
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    assert.equal(req.headers.authorization, "Bearer t");
    const page = url.searchParams.get("page");
    const files =
      page === "1"
        ? Array.from({ length: 100 }, (_, i) => ({ filename: `${i}.md` }))
        : [{ filename: "a.md", previous_filename: "a.ts" }];
    res.end(JSON.stringify(url.pathname.endsWith("/files") ? files : pull));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const ci = () =>
    new Promise<{ status: number | null; out: string }>((done) => {
      const child = spawn(process.execPath, [SCRIPT, "ci"], {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          GITHUB_EVENT_PATH: event,
          GITHUB_REPOSITORY: "o/r",
          GITHUB_TOKEN: "t",
          GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        },
      });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (status) => done({ status, out }));
    });
  try {
    assert.deepEqual(await ci(), {
      status: 0,
      out: "Not handed off yet, so nothing to check.\n",
    });
    pull = { ...pull, labels: [{ name: "ready-to-ship" }], body: FIELDS };
    const bad = await ci();
    assert.equal(bad.status, 1);
    assert.match(bad.out, /no review report/);
    pull.body = place(FIELDS, render(review(), "k"));
    assert.match((await ci()).out, /tests: no verdict, owed for a\.ts/);
    pull.body = complete();
    assert.deepEqual(await ci(), { status: 0, out: "The PR body is complete.\n" });
  } finally {
    server.close();
  }
});
