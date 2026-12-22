import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { parseConfig } from "./files/.claude/hooks/config.mts";
import { describe, owedFor, parseRules } from "./files/.claude/hooks/owed.mts";
import { decide, gate, guardFor } from "./files/.claude/hooks/shell-guard.mts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const BASE = {
  project: "demo",
  repo: "owner/demo",
  defaultBranch: "main",
  policyDoc: "README.md",
  owed: { lookReviewers: [], proofWidths: [402, 1440] },
  guard: { deployCommands: ["fly deploy"], allowCommands: [], checks: [] },
  stop: { code: "\\.ts$", factoryOnly: "^\\.claude/", commands: [] },
  docs: { root: "^README", code: "\\.ts$" },
  setup: { blankEnvKeys: [], steps: [] },
};
const parse = (config: unknown) => parseConfig(JSON.stringify(config));

test("factory-floor's own config parses, and its synced copy owes only the user's yes", () => {
  parseConfig(read(".claude/factory.json"));
  const rules = parseRules(read(".claude/project/owed.json"));
  for (const path of [".claude/settings.json", ".claude/hooks/shell-guard.mts"]) {
    assert.deepEqual(
      owedFor(rules, [path]).map((o) => o.kind),
      ["yes"],
      path,
    );
  }
  assert.ok(owedFor(rules, ["sync.ts"]).some((o) => o.name === "correctness"));
});

test("a synced agent owes no reviewer, and this repo's own agent owes some", () => {
  const rules = parseRules(read(".claude/project/owed.json"));
  const synced = readdirSync(new URL("files/.claude/agents", import.meta.url));
  for (const name of readdirSync(new URL(".claude/agents", import.meta.url))) {
    const reviewed = owedFor(rules, [`.claude/agents/${name}`]).some((o) => o.kind === "review");
    assert.equal(reviewed, !synced.includes(name), name);
  }
});

test("captain is optional, and names its cloud environment when given", () => {
  assert.equal(parse(BASE).captain, undefined);
  assert.equal(parse({ ...BASE, captain: { environment: "Rally" } }).captain!.environment, "Rally");
  for (const captain of [{}, { environment: "" }, { environment: 5 }, "Rally", 5, null]) {
    assert.throws(() => parse({ ...BASE, captain }), /captain\.environment/);
  }
});

test("proof widths are the project's own list of positive whole pixels", () => {
  const config = parse({ ...BASE, owed: { lookReviewers: ["visual"], proofWidths: [1440] } });
  const visual = [{ kind: "review" as const, name: "visual", path: "app.tsx" }];
  assert.match(describe(visual, config), /screens at 1440 wide,/);
  assert.match(
    describe(visual, { ...config, owed: { ...config.owed, proofWidths: [402, 1440] } }),
    /at 402 and 1440 wide/,
  );
  assert.match(
    describe(visual, { ...config, owed: { ...config.owed, proofWidths: [402, 768, 1440] } }),
    /at 402, 768, and 1440 wide/,
  );
  const bad = (proofWidths: unknown, error: RegExp) =>
    assert.throws(() => parse({ ...BASE, owed: { ...BASE.owed, proofWidths } }), error);
  for (const shape of [{ phone: 402, desktop: 1440 }, 1440, null]) {
    bad(shape, /lacks owed\.proofWidths \(array\)/);
  }
  bad([], /owed\.proofWidths \(empty\)/);
  for (const widths of [[0], [-402], [402.5], ["402"], [1440, 1440]]) {
    bad(widths, /owed\.proofWidths \(each needs a width in pixels, listed once\)/);
  }
});

test("only a captain's merge skips the ask, never its push to main", () => {
  const sha = "a".repeat(40);
  const merge = `gh api -X PUT repos/owner/demo/pulls/1/merge -f merge_method=rebase -f sha=${sha}`;
  const withCaptain = guardFor(parse({ ...BASE, captain: { environment: "Rally" } }));
  const without = guardFor(parse(BASE));
  const asks = (command: string, branch = "ship/1", tier = "auto", guard = withCaptain) =>
    gate(
      command,
      () => branch,
      (at) => (at === sha ? tier : "go-ahead"),
      guard,
    ) !== null;
  assert.equal(asks(merge), false);
  assert.equal(asks(merge, "ship/1", "look"), false);
  assert.equal(asks(merge, "ship/1", "go-ahead"), true);
  assert.equal(asks(merge, "ship/2"), true);
  assert.equal(asks(merge, "main"), true);
  assert.equal(asks(merge, "ship/1", "auto", without), true);
  assert.equal(asks(merge.replace("rebase", "squash")), true);
  assert.equal(asks("git push origin HEAD:main"), true);
  assert.equal(asks("git push origin HEAD:refs/heads/claude/topic"), false);
});

test("generated paths owe no reviewer, but still owe the user's yes", () => {
  const rules = parseRules(
    JSON.stringify({
      generated: [".claude/hooks/**"],
      reviewers: { correctness: { paths: ["**"] } },
      userYes: { guardrails: { paths: [".claude/**"] } },
    }),
  );
  const owed = (files: string[]) => owedFor(rules, files).map((o) => `${o.kind} ${o.name}`);
  assert.deepEqual(owed([".claude/hooks/owed.mts"]), ["yes guardrails"]);
  assert.deepEqual(owed(["sync.ts"]), ["review correctness"]);
});
test("a push is judged by the branch it names, or else the branch of the folder it runs in", () => {
  const guard = guardFor(parse(BASE));
  const asks = (command: string, branches: Record<string, string>) =>
    gate(
      command,
      (dir) => branches[dir ?? "."] ?? null,
      () => "go-ahead",
      guard,
    ) !== null;
  const onMain = { ".": "main" };
  assert.equal(asks("git push origin claude/topic", onMain), false);
  assert.equal(asks("git push -q -u origin claude/topic", onMain), false);
  assert.equal(asks("git push origin HEAD:refs/heads/claude/topic", onMain), false);
  for (const command of [
    "git push",
    "git push origin",
    "git push origin HEAD",
    "git push origin @",
    "git push -o ci.skip origin",
    "git push origin main",
    "git push origin HEAD:main",
    "git push --all origin",
  ]) {
    assert.equal(asks(command, onMain), true, command);
  }
  const elsewhere = { ".": "", "/repo/other": "claude/topic" };
  assert.equal(asks("cd /repo/other && git push", elsewhere), false);
  assert.equal(asks("git -C /repo/other push origin HEAD", elsewhere), false);
  assert.equal(asks("cd /repo/other && git push", { ".": "", "/repo/other": "main" }), true);
  assert.equal(asks("git push", { ".": "" }), false, "a detached HEAD is not main");
  assert.equal(asks("git push", {}), true, "an unreadable branch asks");
  assert.equal(asks("git push origin main", { ".": "claude/topic" }), true);
});

test("a push the guard can't read asks", () => {
  const guard = guardFor(parse(BASE));
  const asks = (command: string, branches: Record<string, string>) =>
    gate(
      command,
      (dir) => branches[dir ?? "."] ?? null,
      () => "go-ahead",
      guard,
    ) !== null;
  const mainHere = { ".": "main", feat: "claude/topic", "/repo/feat": "claude/topic" };
  for (const command of [
    "git push --recurse-submodules check origin",
    "B=main; git push origin $B",
    "git push origin 'refs/heads/*:refs/heads/*'",
    "git push origin heads/main",
    "git push origin +HEAD",
    "git push origin +@",
    "git -C feat status && git push",
    "cd feat && git push && cd .. && git push",
    "(cd feat && git push); git push",
    "pushd feat && git push",
    'cd "my feat" && git push',
  ]) {
    assert.equal(asks(command, mainHere), true, command);
  }
  const featHere = { ".": "claude/topic", main: "main", "/repo/main": "main" };
  for (const command of [
    "cd main; git push",
    "cd main\ngit push",
    "(cd main && git push)",
    "git -c a=b -C main push",
    "git status && cd /repo/main && git push",
    "cd feat && git -C ../main push",
    "B=main; git push origin $B",
    "git push origin HEAD:$B",
    "git push origin topic:mai[n]",
    "git push origin topic:refs/heads/ma?n",
    "git push origin {main,x}",
    "git push origin 'refs/heads/*:refs/heads/*'",
    "git push --recurse-submodules check origin",
    "(cd feat && ls) > /dev/null; git push",
    "cd feat || git push",
    'git -C "my feat" push',
    "git push --branches origin",
    "git push origin feat:refs//heads/main",
    "git push origin feat:main:x",
    "git push origin feat:main>/dev/null",
    "git push origin feat:main# c",
    'git push origin "feat:$(echo main)"',
    "git push origin feat:main 2>&1",
    "git push origin claude/x > out main",
  ]) {
    assert.equal(asks(command, featHere), true, command);
  }
  for (const command of [
    "git push -o ci.skip --repo origin origin topic",
    "git push --push-option=x -u origin topic",
    "git push --receive-pack git-rp origin topic",
    "git status && cd /repo/feat && git push",
    "cd /repo && git -C feat push",
    "git -C '/repo/feat' push",
    "git push -u origin claude/x 2>&1",
    "git push origin claude/x >/dev/null 2>&1",
    "git push origin claude/x 2> err.txt",
    "git push origin claude/x # note main",
    "git push --no-recurse-submodules origin claude/x",
    "git push --signed origin claude/x",
  ]) {
    assert.equal(asks(command, mainHere), false, command);
  }
  const onMaster = guardFor(parse({ ...BASE, defaultBranch: "master" }));
  assert.notEqual(
    gate(
      "git push",
      () => "master",
      () => "go-ahead",
      onMaster,
    ),
    null,
  );
  assert.equal(
    gate(
      "git push",
      () => "main",
      () => "go-ahead",
      onMaster,
    ),
    null,
  );
});

test("the hook resolves a push's folder against the session's folder", async () => {
  const root = mkdtempSync(join(tmpdir(), "guard-"));
  try {
    const run = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "ignore" });
    run(root, "init", "-q", "-b", "main");
    run(
      root,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "x",
    );
    run(root, "worktree", "add", "-q", "-b", "claude/topic", "feat");
    mkdirSync(join(root, "plain"));
    const load = () => parse(BASE);
    const decided = async (command: string, cwd = root) =>
      (await decide("Bash", command, cwd, load))[0];
    assert.equal(await decided("cd feat && git push"), undefined);
    assert.equal(await decided("cd feat && git push origin HEAD 2>&1"), undefined);
    assert.equal(await decided("git -C feat push origin HEAD"), undefined);
    assert.equal(await decided("git push"), "ask");
    assert.equal(await decided("cd .. && git push", join(root, "feat")), "ask");
    assert.equal(await decided("cd plain && git push"), "ask");
    assert.equal(await decided("git -C ../feat push origin HEAD", join(root, "plain")), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a Node that can't strip types is told why the hooks fail, and a current one hears nothing", () => {
  const hook = fileURLToPath(new URL("files/.claude/hooks/node-version.mjs", import.meta.url));
  const run = (...flags: string[]) =>
    execFileSync(process.execPath, [...flags, hook], { encoding: "utf8" });
  assert.equal(run(), "");
  const { systemMessage, hookSpecificOutput } = JSON.parse(run("--no-experimental-strip-types"));
  const floor = JSON.parse(read("package.json")).engines.node.replace(">=", "");
  assert.ok(systemMessage.includes(`Install Node ${floor} or later `), systemMessage);
  assert.match(systemMessage, /can't run the factory's TypeScript hooks/);
  assert.equal(hookSpecificOutput.additionalContext, systemMessage);
});
