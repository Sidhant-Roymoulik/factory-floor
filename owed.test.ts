import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "owed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: root });
  const write = (path: string, text = "x\n") => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  git("init", "-q", "-b", "main");
  cpSync(join(HERE, "files/.claude/hooks"), join(root, ".claude/hooks"), { recursive: true });
  cpSync(join(HERE, ".claude/factory.json"), join(root, ".claude/factory.json"));
  const except = ["**/*.md", "gen/**"];
  const everything = { paths: ["**"], except };
  write(
    ".claude/project/owed.json",
    JSON.stringify({
      reviewers: {
        tests: everything,
        security: everything,
        money: { paths: ["pay/**"] },
        flags: { paths: ["gen/**"], contains: "flag" },
        documentation: { paths: ["**/*.md"] },
      },
      userYes: {},
    }),
  );
  write(".claude/factory.lock", JSON.stringify({ files: { "synced.ts": "hash" } }));
  const section = (question: string) =>
    `# x\n\n## Ask while building\n\n- ${question}\n\n## Other\n\nOnly for the reviewer.\n`;
  write(".claude/skills/review/reviewers/tests.md", section("Which test fails?"));
  write(".claude/skills/review/reviewers/documentation.md", section("Which line is stale?"));
  write(".claude/project/reviewers/common.local.md", section("Does it work offline?"));
  write(".claude/project/reviewers/flags.md", "## Ask while building");
  write(".claude/project/reviewers/tests.local.md", section("Does the seed show it?"));
  write(".claude/project/reviewers/money.md", section("Who is charged?"));
  for (const f of ["old.ts", "moved.ts"]) write(f, `export const name = "${f}";\n`);
  git("add", "-A");
  git("commit", "-qm", "base");
  git("switch", "-qc", "work");
  const hook = (agent: { agent_id?: string; agent_type?: string } = {}, session = "s") => {
    const r = spawnSync(process.execPath, [join(root, ".claude/hooks/owed.mts")], {
      encoding: "utf8",
      input: JSON.stringify({ cwd: root, session_id: session, ...agent }),
    });
    assert.equal(r.status, 0, r.stderr);
    const out = r.stdout ? JSON.parse(r.stdout) : {};
    return {
      user: (out.systemMessage ?? "") as string,
      session: (out.hookSpecificOutput?.additionalContext ?? "") as string,
    };
  };
  return { root, git, write, hook };
}

const BUILDER = { agent_id: "b1", agent_type: "builder" };
const QUESTIONS = /Settle these while you build/;
const SUGGESTION = /source files yourself/;

test("a newly owed reviewer's questions reach the session once, from every file that has some", (t) => {
  const { root, write, hook } = project(t);
  assert.equal(hook().session, "");
  write("a.ts");
  const first = hook();
  assert.match(
    first.session,
    /newly owed tests, security[^]*offline\?[^]*Which test[^]*Does the seed/,
  );
  assert.doesNotMatch(first.session, /Only for the reviewer/);
  assert.doesNotMatch(first.user, QUESTIONS, "the user sees only what is owed");
  assert.equal(hook().session, "");

  write("pay/a.md");
  const next = hook().session;
  assert.match(next, /Who is charged\?/);
  assert.match(next, /Which line is stale\?/);
  assert.doesNotMatch(next, /Which test|offline/);

  rmSync(join(root, "pay"), { recursive: true });
  hook();
  write("pay/a.md");
  const again = hook().session;
  assert.match(again, /newly owed money, documentation/);
  assert.doesNotMatch(again, QUESTIONS);
  assert.match(hook({}, "another").session, QUESTIONS);
});

test("each builder gets the questions and no debts, and other subagents hear and use up nothing", (t) => {
  const { write, hook } = project(t);
  write("a.ts");
  assert.deepEqual(hook({ agent_id: "r1", agent_type: "reviewer" }), { user: "", session: "" });
  for (const agent of [BUILDER, { ...BUILDER, agent_id: "b2" }]) {
    const { user, session } = hook(agent);
    assert.match(session, /^Settle these[^]*Which test/);
    assert.equal(user, "");
    assert.equal(hook(agent).session, "");
  }
  assert.match(hook().session, /newly owed tests[^]*Which test/);
});

test("the builder is suggested once, at the fourth source file, counting committed ones", (t) => {
  const { root, git, write, hook } = project(t);
  for (const f of ["a.ts", "synced.ts", "gen/g.ts", "notes.md"]) write(f);
  write("old.ts", "edited\n");
  renameSync(join(root, "moved.ts"), join(root, "renamed.ts"));
  assert.doesNotMatch(hook().session, SUGGESTION);
  git("add", "-A");
  git("commit", "-qm", "three");
  write("gen/f.ts", "flag\n");
  assert.match(hook().session, /changed 4 source files yourself/);
  write("e.ts");
  assert.equal(hook().session, "");
});

test("files a merge brings in don't count", (t) => {
  const { git, write, hook } = project(t);
  git("switch", "-qc", "theirs");
  for (const f of ["a.ts", "b.ts", "c.ts", "d.ts"]) write(f);
  git("add", "-A");
  git("commit", "-qm", "theirs");
  git("switch", "-q", "work");
  git("merge", "-q", "--no-commit", "--no-ff", "theirs");
  assert.doesNotMatch(hook().session, SUGGESTION);
});

test("a question section with nothing in it shows nothing", (t) => {
  const { write, hook } = project(t);
  write("a.ts");
  hook();
  write("gen/f.ts", "flag\n");
  const { session } = hook();
  assert.match(session, /newly owed flags/);
  assert.doesNotMatch(session, QUESTIONS);
});

test("the builder is not suggested once one was used, nor to one", (t) => {
  const { write, hook } = project(t);
  hook(BUILDER);
  for (const f of ["a.ts", "b.ts", "c.ts", "d.ts"]) write(f);
  assert.doesNotMatch(hook().session, SUGGESTION);
  assert.doesNotMatch(hook({ ...BUILDER, agent_id: "b2" }, "third").session, SUGGESTION);
  assert.match(hook({}, "another").session, SUGGESTION);
});

test("files a branch already had when it was checked out don't count", (t) => {
  const { git, write, hook } = project(t);
  for (const f of ["a.ts", "b.ts", "c.ts", "d.ts"]) write(f);
  git("add", "-A");
  git("commit", "-qm", "another session's");
  assert.doesNotMatch(hook().session, SUGGESTION);
});

test("a lock left in conflict doesn't stop the hook", (t) => {
  const { write, hook } = project(t);
  write(".claude/factory.lock", "<<<<<<< HEAD\n");
  write("a.ts");
  assert.match(hook().session, /newly owed tests/);
});
