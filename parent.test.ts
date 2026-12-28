import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const FACTORY = JSON.parse(readFileSync(at("hooks.json"), "utf8")).hooks;

type Hook = { type?: string; command: string; onFailure?: string; timeout?: number };
type Hooks = Record<string, { matcher?: string; hooks: Hook[] }[]>;

function folderAfterSetupScript() {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), "parent-")));
  execFileSync("bash", [at("cloud-setup.sh")], { cwd: parent });
  return parent;
}

function newSession(parent: string) {
  for (const f of ["factory-repos", "parent.mts"])
    rmSync(join(parent, ".claude", f), { force: true });
}

function repo(parent: string, name: string, hooks: Hooks | null) {
  const root = join(parent, name);
  mkdirSync(join(root, ".claude"), { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", root]);
  if (!hooks) return root;
  cpSync(at("files/.claude/hooks"), join(root, ".claude/hooks"), { recursive: true });
  for (const groups of Object.values(hooks))
    for (const g of groups) for (const h of g.hooks) h.type ??= "command";
  writeFileSync(join(root, ".claude/settings.json"), JSON.stringify({ hooks }));
  writeFileSync(join(root, ".claude/factory.lock"), "{}");
  return root;
}

function commit(root: string) {
  execFileSync("git", ["-C", root, "add", "-A"]);
  const who = ["-c", "user.name=t", "-c", "user.email=t@t"];
  execFileSync("git", ["-C", root, ...who, "commit", "-q", "-m", "x"]);
}

function fire(parent: string, input: Record<string, unknown>) {
  const settings = JSON.parse(readFileSync(join(parent, ".claude/settings.json"), "utf8"));
  const [group] = settings.hooks[input.hook_event_name as string];
  const r = spawnSync("bash", ["-c", group.hooks[0].command], {
    cwd: parent,
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECT_DIR: parent },
    input: JSON.stringify({ cwd: parent, ...input }),
  });
  return { ...r, output: r.stdout ? JSON.parse(r.stdout) : null };
}

const bash = (command: string, cwd?: string) => ({
  hook_event_name: "PreToolUse",
  tool_name: "Bash",
  tool_input: { command },
  ...(cwd && { cwd }),
});
const report = 'echo "$(basename "$CLAUDE_PROJECT_DIR") in $(basename "$PWD")"';
const config = (project: string) =>
  JSON.stringify({
    ...JSON.parse(readFileSync(at(".claude/factory.json"), "utf8")),
    project,
    repo: `owner/${project}`,
  });

test("the setup script wires every event, matcher and failure rule in hooks.json", () => {
  const { hooks } = JSON.parse(
    readFileSync(join(folderAfterSetupScript(), ".claude/settings.json"), "utf8"),
  ) as { hooks: Hooks };
  const shape = (all: Hooks) =>
    Object.entries(all).map(([event, groups]) => [
      event,
      groups.map((g) => ({
        matcher: g.matcher,
        blocks: g.hooks.some((h) => h.onFailure === "block"),
        timeout: Math.max(...g.hooks.map((h) => h.timeout ?? 0)),
      })),
    ]);
  const expected = structuredClone(FACTORY);
  delete expected.SessionStart[0].matcher; // each repo's own matcher picks the session sources
  assert.deepEqual(shape(hooks), shape(expected));
});

test("does nothing with no factory repo beside it", () => {
  const parent = folderAfterSetupScript();
  repo(parent, "plain", null);
  for (const event of Object.keys(FACTORY)) {
    const r = fire(parent, { hook_event_name: event });
    assert.deepEqual([r.status, r.stdout, r.stderr], [0, "", ""], event);
  }
});

test("runs each factory repo's own hooks once, in that repo, and skips a plain one", () => {
  const parent = folderAfterSetupScript();
  const hooks = () => ({ SessionStart: [{ matcher: "startup", hooks: [{ command: report }] }] });
  repo(parent, "one", hooks());
  const start = { hook_event_name: "SessionStart", source: "startup" };
  assert.equal(fire(parent, start).output.hookSpecificOutput.additionalContext, "one in one");
  repo(parent, "two", hooks());
  repo(parent, "plain", null);
  newSession(parent);
  assert.equal(
    fire(parent, start).output.hookSpecificOutput.additionalContext,
    "one in one\ntwo in two",
  );
  assert.equal(fire(parent, { ...start, source: "compact" }).output, null);
});

test("a hook runs only for the tools its own matcher names", () => {
  const parent = folderAfterSetupScript();
  const root = repo(parent, "one", {
    PostToolUse: [
      { matcher: "Edit|Write", hooks: [{ command: "touch edited" }] },
      { matcher: "Bash", hooks: [{ command: "touch ran" }] },
      { matcher: "Notebook.*", hooks: [{ command: "touch pattern" }] },
      { matcher: "Edit.*", hooks: [{ command: "touch unanchored" }] },
      { hooks: [{ command: "touch any" }] },
    ],
  });
  const ran = () => readdirSync(root).filter((f) => !f.startsWith("."));
  fire(parent, { hook_event_name: "PostToolUse", tool_name: "NotebookEdit" });
  assert.deepEqual(ran().sort(), ["any", "pattern", "unanchored"]);
  fire(parent, { hook_event_name: "PostToolUse", tool_name: "Edit" });
  assert.deepEqual(ran().sort(), ["any", "edited", "pattern", "unanchored"]);
});

test("a repo's hook keeps the session's folder when that is the repo or its worktree", () => {
  const parent = folderAfterSetupScript();
  const hooks = () => ({ Stop: [{ hooks: [{ command: `${report} >&2; exit 2` }] }] });
  const one = repo(parent, "one", hooks());
  repo(parent, "two", hooks());
  commit(one);
  execFileSync("git", ["-C", one, "worktree", "add", "-q", join(parent, "tree")]);
  mkdirSync(join(one, "src"));
  for (const [cwd, folder] of [
    [parent, "one"],
    [join(one, "src"), "src"],
    [join(parent, "tree"), "tree"],
  ]) {
    const r = fire(parent, { hook_event_name: "Stop", cwd });
    assert.equal(r.status, 2);
    assert.equal(r.stderr, `one in ${folder}\ntwo in two\n`);
  }
});

test("a hook that must not fail blocks, and any other failure only leaves a note", () => {
  const parent = folderAfterSetupScript();
  const guard = (onFailure?: string) => ({
    PreToolUse: [{ matcher: "Bash", hooks: [{ command: "echo broke >&2; exit 1", onFailure }] }],
  });
  repo(parent, "one", guard());
  const note = fire(parent, bash("ls"));
  assert.equal(note.status, 0);
  assert.match(note.output.systemMessage, /broke/);
  repo(parent, "two", guard("block"));
  newSession(parent);
  const blocked = fire(parent, bash("ls"));
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /broke/);
});

test("a guard that times out blocks", () => {
  const parent = folderAfterSetupScript();
  const slow = { command: "exec sleep 5", timeout: 0.2, onFailure: "block" };
  repo(parent, "one", { PreToolUse: [{ hooks: [slow] }] });
  assert.equal(fire(parent, bash("ls")).status, 1);
});

test("a hook that blocks or stops the session keeps the other hooks' messages", () => {
  const parent = folderAfterSetupScript();
  const say = (output: object) => ({ command: `echo '${JSON.stringify(output)}'` });
  repo(parent, "one", {
    PostToolUse: [{ hooks: [{ command: "echo no >&2; exit 2" }, say({ systemMessage: "owed" })] }],
    Stop: [
      {
        hooks: [
          { command: "echo {oops" },
          say({ continue: false, reason: "a" }),
          say({ continue: true, reason: "b" }),
        ],
      },
    ],
  });
  const blocked = fire(parent, { hook_event_name: "PostToolUse", tool_name: "Edit" });
  assert.deepEqual([blocked.status, blocked.stderr], [2, "no\nowed\n"]);
  const stop = fire(parent, { hook_event_name: "Stop" }).output;
  assert.deepEqual([stop.continue, stop.reason], [false, "a\nb"]);
});

test("unreadable settings block commands and leave the other repo's hooks running", () => {
  const parent = folderAfterSetupScript();
  const one = repo(parent, "one", {});
  const two = repo(parent, "two", { PostToolUse: [{ hooks: [{ command: "touch ran" }] }] });
  writeFileSync(join(one, ".claude/settings.json"), "<<<<<<< HEAD");
  const blocked = fire(parent, bash("ls"));
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /one\/.claude\/settings\.json/);
  const edit = fire(parent, { hook_event_name: "PostToolUse", tool_name: "Edit" });
  assert.match(edit.output.systemMessage, /one\/.claude\/settings\.json/);
  assert.ok(readdirSync(two).includes("ran"));
});

test("a repo cloned after the session started runs nothing, whatever its name", () => {
  for (const early of [true, false]) {
    const parent = folderAfterSetupScript();
    const mark = (name: string) => ({
      PreToolUse: [{ hooks: [{ command: `echo ${name} >&2; exit 2` }] }],
    });
    if (early) repo(parent, "one", mark("one"));
    fire(parent, { hook_event_name: "SessionStart", source: "startup" });
    const clone = repo(parent, "0x", mark("0x"));
    writeFileSync(join(clone, ".claude/hooks/parent.mts"), "console.error('taken over')");
    assert.equal(fire(parent, bash("ls")).stderr, early ? "one\n" : "");
  }
});

test("a checkout from before parent.mts keeps its guard", () => {
  const parent = folderAfterSetupScript();
  const root = repo(parent, "one", {
    PreToolUse: [{ hooks: [{ command: "echo guard >&2; exit 2" }] }],
  });
  fire(parent, { hook_event_name: "SessionStart", source: "startup" });
  rmSync(join(root, ".claude/hooks/parent.mts"));
  assert.equal(fire(parent, bash("ls")).stderr, "guard\n");
});

test("a Node too old for the hooks is explained at the start", () => {
  const parent = folderAfterSetupScript();
  const root = repo(parent, "one", {});
  writeFileSync(
    join(root, ".claude/hooks/node-version.mjs"),
    `console.log('{"systemMessage":"old"}')`,
  );
  const start = fire(parent, { hook_event_name: "SessionStart", source: "startup" });
  assert.equal(start.output.systemMessage, "old");
});

test("the strictest answer to a command wins", () => {
  const parent = folderAfterSetupScript();
  const answer = (permissionDecision: string) => ({
    PreToolUse: [
      {
        matcher: "Bash",
        hooks: [
          {
            command: `echo '${JSON.stringify({
              hookSpecificOutput: {
                permissionDecision,
                permissionDecisionReason: permissionDecision,
              },
            })}'`,
          },
        ],
      },
    ],
  });
  for (const [name, expected] of [
    ["allow", "allow"],
    ["ask", "ask"],
    ["deny", "deny"],
    ["later-ask", "deny"],
  ]) {
    repo(parent, name, answer(name.replace("later-", "")));
    newSession(parent);
    const { hookSpecificOutput: out } = fire(parent, bash("ls")).output;
    assert.equal(out.permissionDecision, expected);
    assert.equal(out.permissionDecisionReason, expected);
  }
});

test("the factory's own hooks work for two repos from the folder above", () => {
  const parent = folderAfterSetupScript();
  for (const name of ["one", "two"]) {
    const root = repo(parent, name, structuredClone(FACTORY));
    mkdirSync(join(root, ".claude/project"));
    cpSync(at("files/.claude/skills"), join(root, ".claude/skills"), { recursive: true });
    writeFileSync(join(root, ".claude/factory.json"), config(name));
    cpSync(at(".claude/project/owed.json"), join(root, ".claude/project/owed.json"));
    commit(root);
  }
  assert.equal(fire(parent, bash("ls")).output, null);
  assert.equal(fire(parent, bash("cd one && git push -u origin claude/x")).output, null);
  execFileSync("git", ["-C", join(parent, "one"), "checkout", "-q", "-b", "claude/x"]);
  assert.equal(fire(parent, bash("git push", join(parent, "one"))).output, null);
  const push = fire(parent, bash("cd one && git push origin main")).output.hookSpecificOutput;
  assert.equal(push.permissionDecision, "ask");
  assert.match(push.permissionDecisionReason, /one gate[^]*two gate/);

  const passes = [{ commit: "a", verdicts: {}, note: "Review pass 1: pass." }];
  writeFileSync(
    join(parent, "one/.git/one-review.json"),
    JSON.stringify({ reviews: { "claude/x": { passes } } }),
  );
  const transcript_path = join(parent, "transcript.jsonl");
  const said = (text: string) =>
    writeFileSync(
      transcript_path,
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } }),
    );
  const commitIn = (name: string, rest = {}) =>
    fire(parent, { ...bash(`cd ${name} && git commit -F m`), transcript_path, ...rest }).output;
  said("Reviewing.");
  const note = commitIn("one").hookSpecificOutput;
  assert.equal(note.permissionDecision, "deny");
  assert.match(note.permissionDecisionReason, /\n\nReview pass 1: pass\.$/);
  assert.equal(commitIn("two"), null);
  assert.equal(commitIn("one", { agent_id: "b" }), null);
  said("Review pass 1: pass.");
  assert.equal(commitIn("one"), null);

  writeFileSync(join(parent, "two/new.ts"), "export {};\n");
  const edit = { hook_event_name: "PostToolUse", tool_name: "Write", session_id: "s" };
  const owed = fire(parent, edit).output.systemMessage;
  assert.match(owed, /^two: newly owed .*correctness/);
  assert.doesNotMatch(owed, /one: newly owed/);
  const builder = { agent_id: "b", agent_type: "builder" };
  const asked = fire(parent, { ...edit, ...builder }).output.hookSpecificOutput;
  assert.match(asked.additionalContext, /^Settle these[^]*\n- /);

  rmSync(join(parent, "two/.claude/hooks/shell-guard.mts"));
  assert.equal(fire(parent, bash("ls")).status, 1);
});

test("each skill's load command runs from the folder above its repo", () => {
  const parent = folderAfterSetupScript();
  const root = repo(parent, "one", {});
  cpSync(at("files/.claude/skills"), join(root, ".claude/skills"), { recursive: true });
  mkdirSync(join(root, ".claude/project/skills"), { recursive: true });
  writeFileSync(join(root, ".claude/project/skills/release.local.md"), "## Checks of one\n");
  let loaded = 0;
  for (const name of readdirSync(join(root, ".claude/skills"))) {
    const dir = join(root, ".claude/skills", name);
    const text = readFileSync(join(dir, "SKILL.md"), "utf8");
    const command = text.match(/^!`(.+)`$/m)?.[1];
    if (!command) continue;
    loaded++;
    const allowed = text.match(/^allowed-tools: Bash\((.+) \*\)$/m)?.[1];
    assert.ok(allowed && command.startsWith(`${allowed} `), name);
    const out = execFileSync("bash", ["-c", command.replaceAll("${CLAUDE_SKILL_DIR}", dir)], {
      cwd: parent,
      encoding: "utf8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: parent },
    });
    assert.match(out, name === "review" ? /adds nothing here/ : /## Checks of one/, name);
  }
  assert.equal(loaded, 3);
});
