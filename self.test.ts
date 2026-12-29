import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

test("only a captain's merge from its ship branch skips the ask, whatever the tier", () => {
  const merge = `gh api -X PUT repos/owner/demo/pulls/1/merge -f merge_method=rebase -f sha=${"a".repeat(40)}`;
  const withCaptain = guardFor(parse({ ...BASE, captain: { environment: "Rally" } }));
  const asks = (command: string, branch = "ship/1", guard = withCaptain) =>
    gate(command, () => branch, guard) !== null;
  assert.equal(asks(merge), false);
  for (const branch of ["ship/2", "main", ""]) assert.equal(asks(merge, branch), true);
  assert.equal(asks(merge, "ship/1", guardFor(parse(BASE))), true, "no captain");
  for (const command of [
    merge.replace("rebase", "squash"),
    merge.replace("owner/demo", "owner/other"),
    `${merge} && npm test`,
    "gh pr merge 1 --rebase",
    "gh api -X POST repos/owner/demo/merges -f base=main -f head=x",
    "gh api -X PATCH repos/owner/demo/git/refs/heads/main -f sha=x",
    "gh api -X PUT repos/owner/demo/contents/a -f branch=main",
    "fly deploy -a demo",
  ])
    assert.equal(asks(command), true, command);
  for (const read of [
    "gh api repos/owner/demo/git/refs/heads/main",
    "gh api -X GET repos/owner/demo/commits -f branch=main",
  ])
    assert.equal(asks(read), false, read);
  const onMaster = guardFor(parse({ ...BASE, defaultBranch: "master" }));
  const patch = (ref: string) => `gh api -X PATCH repos/owner/demo/git/refs/heads/${ref} -f sha=x`;
  assert.equal(asks(patch("master"), "x", onMaster), true);
  assert.equal(asks(patch("main"), "x", onMaster), false);
});

test("main's rules set the tier of a PR that drops its own", () => {
  const root = mkdtempSync(join(tmpdir(), "tier-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
      cwd: root,
      encoding: "utf8",
    });
  const skill = read("files/.claude/skills/release-captain/SKILL.md");
  const byMain = skill.match(/^M="[\s\S]*?--print/m)![0];
  const tier = (command: string) =>
    execFileSync("bash", ["-c", command], { cwd: root, encoding: "utf8" }).split(":")[0];
  const rules = (userYes: object) =>
    writeFileSync(
      join(root, ".claude/project/owed.json"),
      JSON.stringify({ reviewers: {}, userYes }),
    );
  try {
    git("init", "-q", "-b", "main");
    cpSync(new URL("files/.claude/hooks", import.meta.url), join(root, ".claude/hooks"), {
      recursive: true,
    });
    mkdirSync(join(root, ".claude/project"));
    writeFileSync(join(root, ".claude/factory.json"), JSON.stringify(BASE));
    rules({ guardrails: { paths: [".claude/**"] } });
    git("add", ".claude");
    git("commit", "-qm", "main");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("switch", "-qc", "ship/1");
    rules({});
    git("commit", "-qam", "drop the rule");
    assert.equal(tier("node .claude/hooks/owed.mts --print"), "Tier auto");
    assert.equal(tier(byMain), "Tier go-ahead");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a push never asks: the repository refuses one to the default branch", () => {
  const guard = guardFor(parse(BASE));
  for (const command of ["git push", "git push origin HEAD:main", "git push origin $B"])
    assert.equal(
      gate(command, () => "main", guard),
      null,
      command,
    );
});

test("the hook reads the ship branch from the session's folder", async () => {
  const root = mkdtempSync(join(tmpdir(), "guard-"));
  try {
    execFileSync("git", ["init", "-q", "-b", "ship/1"], { cwd: root });
    const merge = `gh api -X PUT repos/owner/demo/pulls/1/merge -f merge_method=rebase -f sha=${"a".repeat(40)}`;
    const load = () => parse({ ...BASE, captain: { environment: "Rally" } });
    assert.deepEqual(await decide("Bash", merge, root, load), []);
    assert.equal((await decide("Bash", merge.replace("/1/", "/2/"), root, load))[0], "ask");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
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
