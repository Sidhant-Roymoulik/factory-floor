import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { parseConfig } from "./files/.claude/hooks/config.mts";
import type { Owed } from "./files/.claude/hooks/owed.mts";
import { place, render } from "./files/.claude/skills/review/review-report.mts";
import { handOff } from "./files/.claude/skills/stage-release/hand-off.mts";
import type { Task } from "./files/.claude/skills/stage-release/hand-off.mts";

const config = parseConfig(readFileSync(new URL(".claude/factory.json", import.meta.url), "utf8"));
const HEAD = "a".repeat(40);
const body = (tier = "auto.") =>
  place(
    `What it does.\n\n**Proof:** no screen changed.\n\n**Tier:** ${tier}\n`,
    render({ passes: [], findings: [] }, "claude/x"),
  );
const green = [{ name: "test", status: "completed", conclusion: "success" }];
const goAhead: Owed[] = [{ kind: "yes", name: "engines", path: "a.ts" }];

type Fake = {
  pull?: object;
  runs?: object[];
  statuses?: object[];
  total?: number;
  statusTotal?: number;
  after?: object;
  task?: Partial<Task>;
};
function run({
  pull = {},
  runs = green,
  statuses = [],
  total,
  statusTotal,
  after = {},
  task = {},
}: Fake) {
  const now = {
    state: "open",
    draft: true,
    body: body(),
    html_url: "https://github.com/o/r/pull/7",
    head: { sha: HEAD },
    base: { ref: "main" },
    ...pull,
  };
  const writes: string[] = [];
  const gh = (...args: string[]) => {
    const call = args.join(" ");
    if (args.length === 2 && call.includes("/check-runs")) {
      assert.ok(call.includes(HEAD), "CI is read on the head commit");
      return JSON.stringify({ total_count: total ?? runs.length, check_runs: runs });
    }
    if (args.length === 2 && call.includes(`/${HEAD}/status`))
      return JSON.stringify({ total_count: statusTotal ?? statuses.length, statuses });
    if (args.length === 2) return JSON.stringify(now);
    writes.push(call.replace(`repos/${config.repo}`, "R"));
    if (/ready/.test(call) && !/labels/.test(call)) Object.assign(now, { draft: false }, after);
    return "{}";
  };
  let said: string;
  try {
    said = handOff(
      { number: "7", head: HEAD, owed: [], config, cloud: true, ciSkipped: false, ...task },
      gh,
    );
  } catch (e) {
    said = `STOP ${(e as Error).message}`;
  }
  return { said, writes };
}
const READY = "api -X POST R/pulls/7/ccr/ready_for_review";
const LABEL = "api R/issues/7/labels -f labels[]=ready-to-ship";

test("a complete PR is marked ready, then labeled, and the captain's wake-up is spelled out", () => {
  const cloud = run({});
  assert.deepEqual(cloud.writes, [READY, LABEL]);
  for (const part of [
    '"Release Captain (factory-floor)"',
    '"PR #7 is ready to ship: https://github.com/o/r/pull/7"',
    'environment named "Default"',
    `source_url "https://github.com/${config.repo}"`,
  ])
    assert.ok(cloud.said.includes(part), part);
  const local = run({ task: { cloud: false } });
  assert.deepEqual(local.writes, [`pr ready 7 --repo ${config.repo}`, LABEL]);
  assert.match(local.said, /ListAgents/);
  assert.deepEqual(run({ pull: { draft: false } }).writes, [LABEL], "a second run only labels");
});

test("with no captain the owner merges, and nothing is labeled", () => {
  const { said, writes } = run({ task: { config: { ...config, captain: undefined } } });
  assert.deepEqual(writes, [READY]);
  assert.match(said, /ready for you to merge/);
  assert.doesNotMatch(said, /captain:/);
});

test("anything missing stops it before it marks or labels", () => {
  const pending = { name: "lint", status: "in_progress", conclusion: null };
  const cases: [string, Fake, RegExp][] = [
    ["merged", { pull: { state: "closed" } }, /is closed/],
    ["stacked", { pull: { base: { ref: "claude/y" } } }, /merges into claude\/y, not main/],
    ["unpushed", { pull: { head: { sha: "b".repeat(40) } } }, /at bbbbbbb and this checkout at aa/],
    ["empty body", { pull: { body: null } }, /no review report[^]*no \*\*Proof/],
    ["no words", { task: { owed: goAhead }, pull: { body: body("go-ahead.") } }, /user's words/],
    ["low tier", { task: { owed: goAhead } }, /make it go-ahead/],
    ["no CI", { runs: [] }, /No check has run on aaaaaaa[^]*--ci-skipped/],
    ["red status", { statuses: [{ context: "ext", state: "failure" }] }, /CI failed.*: ext/],
    ["status error", { statuses: [{ context: "ext", state: "error" }] }, /CI failed.*: ext/],
    ["status due", { statuses: [{ context: "ext", state: "pending" }] }, /still running.*: ext/],
    ["unread page", { total: 101 }, /more than 100 checks/],
    ["unread statuses", { statusTotal: 101 }, /more than 100 checks/],
    ["running", { runs: [...green, pending] }, /still running on aaaaaaa: lint/],
    ...["failure", "cancelled", "timed_out", "action_required", "stale", "startup_failure"].map(
      (conclusion): [string, Fake, RegExp] => [
        conclusion,
        { runs: [...green, pending, { name: "e2e", status: "completed", conclusion }] },
        /CI failed on aaaaaaa: e2e/,
      ],
    ),
  ];
  for (const [name, fake, why] of cases) {
    const { said, writes } = run(fake);
    assert.match(said, /^STOP /, name);
    assert.match(said, why, name);
    assert.deepEqual(writes, [], name);
  }
});

test("a PR that didn't become ready, or moved meanwhile, isn't labeled", () => {
  for (const after of [{ draft: true }, { head: { sha: "c".repeat(40) } }]) {
    const { said, writes } = run({ after });
    assert.match(said, /still a draft|moved to another commit/);
    assert.deepEqual(writes, [READY]);
  }
});

test("skipped and neutral checks pass, and --ci-skipped covers only a commit with no checks", () => {
  const of = (conclusion: string) => ({ name: conclusion, status: "completed", conclusion });
  assert.equal(run({ runs: [of("skipped"), of("neutral"), ...green] }).writes.length, 2);
  assert.equal(run({ statuses: [{ context: "ext", state: "success" }] }).writes.length, 2);
  assert.equal(run({ runs: [], task: { ciSkipped: true } }).writes.length, 2);
  assert.match(run({ runs: [of("failure")], task: { ciSkipped: true } }).said, /CI failed/);
});

test("the user's quoted words let a go-ahead tier through", () => {
  const { writes } = run({
    task: { owed: goAhead },
    pull: { body: body('go-ahead, engines. The user: "ship it"') },
  });
  assert.deepEqual(writes, [READY, LABEL]);
});

function project(t: TestContext, changed: string) {
  const root = mkdtempSync(join(tmpdir(), "hand-off-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  cpSync(join(import.meta.dirname, "files"), root, { recursive: true });
  cpSync(join(import.meta.dirname, ".claude/factory.json"), join(root, ".claude/factory.json"));
  mkdirSync(join(root, ".claude/project"));
  const rules = { reviewers: {}, userYes: { engines: { paths: ["engine.ts"] } } };
  writeFileSync(join(root, ".claude/project/owed.json"), JSON.stringify(rules));
  git("init", "-qb", "main");
  git("add", ".");
  git("commit", "-qm", "base");
  git("switch", "-qc", "claude/x");
  writeFileSync(join(root, changed), "1");
  git("add", changed);
  git("commit", "-qm", "change");
  const bin = join(root, ".git/bin");
  mkdirSync(bin);
  const log = join(bin, "log");
  writeFileSync(
    join(bin, "gh"),
    `#!${process.execPath}
const fs = require("node:fs");
const call = process.argv.slice(2).join(" ");
const { runs, ...pull } = JSON.parse(fs.readFileSync(${JSON.stringify(join(bin, "pull"))}, "utf8"));
if (/check-runs/.test(call)) console.log(JSON.stringify({ total_count: runs.length, check_runs: runs }));
else if (/\\/status/.test(call)) console.log('{"total_count":0,"statuses":[]}');
else if (/^api \\S+$/.test(call)) console.log(JSON.stringify({ ...pull, draft: !fs.existsSync(${JSON.stringify(log)}) }));
else fs.appendFileSync(${JSON.stringify(log)}, call + "\\n");
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const env = { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` };
  const node = (script: string, args: string[], cloud = true) => {
    const r = spawnSync(process.execPath, [script, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...env, CLAUDE_CODE_REMOTE: String(cloud) },
    });
    return r.stdout + r.stderr;
  };
  const command = (tier: string, runs: object[], args: string[] = [], cloud = true) => {
    rmSync(log, { force: true });
    const pull = { state: "open", body: body(tier), html_url: "u", base: { ref: "main" } };
    const head = { sha: git("rev-parse", "HEAD") };
    writeFileSync(join(bin, "pull"), JSON.stringify({ ...pull, head, runs }));
    const said = node(".claude/skills/stage-release/hand-off.mts", ["7", ...args], cloud);
    return { said, writes: existsSync(log) ? readFileSync(log, "utf8") : "" };
  };
  return { git, command, print: () => node(".claude/hooks/owed.mts", ["--print"]) };
}

test("the command works out the tier, the place it runs and its flag for itself", (t) => {
  const { command } = project(t, "engine.ts");
  assert.match(command("auto.", green).said, /make it go-ahead/);
  const said = 'go-ahead. "ship it"';
  const noCi = command(said, []);
  assert.match(noCi.said, /No check has run/);
  assert.equal(noCi.writes, "");
  assert.match(command(said, [], ["--ci-skipped"]).writes, /ccr\/ready_for_review\n.*labels/);
  assert.match(command(said, green, [], false).writes, /^pr ready 7 .*\n.*labels/);
});

test("only an auto tier is told that no yes is needed", (t) => {
  const none = /needs no yes from the user/;
  const auto = project(t, "a.ts");
  assert.match(auto.print(), none);
  assert.match(auto.command("auto.", green).said, none);
  const engine = project(t, "engine.ts");
  assert.match(engine.print(), /^Tier go-ahead/);
  assert.doesNotMatch(engine.print(), none);
  assert.doesNotMatch(engine.command('go-ahead. "ship it"', green).said, none);
});

test("a change it can't work out stops it, instead of passing as auto", (t) => {
  const { git, command } = project(t, "engine.ts");
  git("branch", "-m", "main", "old");
  const { said, writes } = command("auto.", green);
  assert.match(said, /Can't tell what this PR changes/);
  assert.equal(writes, "");
});

test("the command takes a PR number and nothing else", () => {
  for (const args of [[], ["7/merge"], ["7", "--force"]]) {
    const r = spawnSync(
      process.execPath,
      ["files/.claude/skills/stage-release/hand-off.mts", ...args],
      { cwd: import.meta.dirname, encoding: "utf8" },
    );
    assert.equal(r.status, 1);
    assert.match(r.stderr, /usage/);
  }
});
