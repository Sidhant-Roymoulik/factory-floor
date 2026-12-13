import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { parseConfig } from "./files/.claude/hooks/config.mjs";
import { owedFor, parseRules } from "./files/.claude/hooks/owed.mjs";
import { gate, guardFor } from "./files/.claude/hooks/shell-guard.mjs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const BASE = {
  project: "demo",
  repo: "owner/demo",
  defaultBranch: "main",
  policyDoc: "README.md",
  owed: { lookReviewers: [], proofWidths: { phone: 402, desktop: 1440 } },
  guard: { deployCommands: ["fly deploy"], allowCommands: [], checks: [] },
  stop: { code: "\\.mjs$", factoryOnly: "^\\.claude/", commands: [] },
  docs: { root: "^README", code: "\\.mjs$" },
  setup: { blankEnvKeys: [], steps: [] },
};
const parse = (config) => parseConfig(JSON.stringify(config));

test("factory-floor's own config parses, and its synced copy owes only the user's yes", () => {
  parseConfig(read(".claude/factory.json"));
  const rules = parseRules(read(".claude/project/owed.json"));
  for (const path of [".claude/settings.json", ".claude/hooks/shell-guard.mjs"]) {
    assert.deepEqual(
      owedFor(rules, [path]).map((o) => o.kind),
      ["yes"],
      path,
    );
  }
  assert.ok(owedFor(rules, ["sync.mjs"]).some((o) => o.name === "correctness"));
});

test("captain is optional, and names its cloud environment when given", () => {
  assert.equal(parse(BASE).captain, undefined);
  assert.equal(parse({ ...BASE, captain: { environment: "Rally" } }).captain.environment, "Rally");
  for (const captain of [{}, { environment: "" }, { environment: 5 }, "Rally", 5, null]) {
    assert.throws(() => parse({ ...BASE, captain }), /captain\.environment/);
  }
});

test("only a project with a captain lets the captain's landing skip the ask", () => {
  const sha = "a".repeat(40);
  const landings = [
    ["git push origin HEAD:main", "ship/1"],
    [`gh api -X PUT repos/owner/demo/pulls/1/merge -f merge_method=rebase -f sha=${sha}`, "ship/1"],
  ];
  const withCaptain = guardFor(parse({ ...BASE, captain: { environment: "Rally" } }));
  const without = guardFor(parse(BASE));
  for (const [command, branch] of landings) {
    assert.equal(
      gate(
        command,
        () => branch,
        () => "auto",
        withCaptain,
      ),
      null,
      command,
    );
    assert.match(
      gate(
        command,
        () => branch,
        () => "auto",
        without,
      ),
      /can land on main/,
      command,
    );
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
  const owed = (files) => owedFor(rules, files).map((o) => `${o.kind} ${o.name}`);
  assert.deepEqual(owed([".claude/hooks/owed.mjs"]), ["yes guardrails"]);
  assert.deepEqual(owed(["sync.mjs"]), ["review correctness"]);
});
test("a push is judged by the branch it names, or else the branch of the folder it runs in", () => {
  const guard = guardFor(parse(BASE));
  const asks = (command, branches) =>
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
