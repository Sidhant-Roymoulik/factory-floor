import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { parseConfig } from "./files/.claude/hooks/config.mts";
import { STAGE_RELEASE_ARGS } from "./files/.claude/hooks/local.mts";
import { check } from "./files/.claude/hooks/shell-guard.mts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FACTORY_JSON = readFileSync(join(HERE, ".claude/factory.json"), "utf8");
const config = parseConfig(FACTORY_JSON);
const REPO = `repos/${config.repo}`;

const refused = (command: string, loaded = false, given = config) =>
  check(command, [], {
    ours: (dir) => !dir.startsWith("/elsewhere"),
    loaded: () => loaded,
    config: given,
  });
const each = (commands: string[], why: RegExp | null, loaded = false) => {
  for (const command of commands) {
    const said = refused(command, loaded);
    if (why) assert.match(said ?? "allowed", why, command);
    else assert.equal(said, null, command);
  }
};

test("staging everything is refused, however it is spelled", () => {
  each(
    [
      "git add -A",
      "git add --all",
      "git add -u",
      "git add --update",
      "git add .",
      'git add "."',
      "git add ./",
      "git add :/",
      "git add *",
      "git add -fA",
      "git add -A app docs",
      "git -C /repo add -A",
      "cd /repo && git add -u && git diff --cached --stat",
      "cd /repo && git add -- $(git status --porcelain | awk '{print $2}') && git commit -F m",
      "git add `git diff --name-only`",
      "git diff --name-only | xargs git add",
      "git commit -a -F m",
      "git commit -qam 'Fix it'",
      "git commit -am x",
      "git commit --all -F m",
      "(cd /elsewhere/t && ls); git add -A",
      "(cd /elsewhere/t); git add -A",
      "git -c user.name=t commit -qa -F m",
    ],
    /Name each path/,
  );
});

test("staging named paths is allowed, and so is any staging in another repository", () => {
  each(
    [
      "git add a.ts app/b.ts .claude/factory.lock .github",
      "git add -- a.ts",
      "git add -p a.ts",
      "git add $F docs/c-spec.md",
      "git add app/routes/{a,b}.ts",
      "git commit -F .git/COMMIT_MSG_TMP",
      "git commit --amend --no-edit",
      "git commit -m 'Refuse git add -A and git commit -a'",
      "git commit -m all",
      'echo "git add -A"',
      "# git add -A",
      "cat > notes <<'EOF'\ngit add -A\nEOF",
      "git worktree add -q ../w origin/main",
      "cd /elsewhere/t && git init -q && git add -A && git commit -qam base",
      "git -C /elsewhere/t add .",
      'cd "$S" && git add -A',
      "(cd /elsewhere/t && git init -q && git add -A)",
      "cd $(mktemp -d) && git init -q && git add -A",
      "(cd $p && git add -A)",
    ],
    null,
  );
});

test("a push after anything but reading is refused", () => {
  each(
    [
      "npm test && git push origin HEAD",
      "npm test | tail -5 && git push",
      "set -o pipefail; npm test | tail && git push",
      "(npm run lint && npm test) 2>&1 | tail -4 && git push -u origin claude/x 2>&1 | tail -2",
      "git add a.ts && git commit -F m && git push origin HEAD",
      "git fetch origin main && git rebase origin/main; git push --force-with-lease origin HEAD",
      "cd /repo; sed -i s/a/b/ f; git -C /repo push",
      "FOO=1 npm test; git push",
      "(cd /elsewhere/t && ls) && npm test && git push",
      "git branch -f main HEAD~3 && git push origin HEAD",
      "git branch topic; git push",
      "for f in a b; do npx tsx $f; done; git push",
      "dotnet test; git push",
      "cdk deploy && git push",
      "timeout 60 npm test; git push",
      "git remote add up x; git push",
      "git remote set-url origin x; git push",
      "for k in a b; do npx tsx b.ts $k; done; git push",
    ],
    /`git push` runs after `.+` in the same command/,
  );
});

test("a push on its own, beside reads, or before other work is allowed", () => {
  each(
    [
      "git push origin HEAD",
      "git push -u origin HEAD 2>&1 | tail -3",
      "git push --force-with-lease=claude/x:abc origin claude/x",
      "GIT_SSH_COMMAND='ssh -v' git push",
      "export GIT_TRACE=1; git push",
      "cd /repo && git push origin HEAD",
      "git -c push.negotiate=true push -u origin HEAD",
      "git fetch -q origin main; git status --short; git log --oneline -3; git push origin HEAD",
      'B="$(git rev-parse --git-dir)/x"; H=$(git rev-parse HEAD); echo "$H"; git push',
      "for i in 1 2 3; do git push origin HEAD && break; sleep $((2**i)); done",
      "git push origin a; git push origin b",
      "git push origin HEAD && npm test",
      "# npm test first\ngit push",
      "cd /elsewhere/t && git commit -qm x && git push",
      "git commit -F m # then git push",
    ],
    null,
  );
});

test("every command that only reads may come before a push", () => {
  const words = `cd x|echo x|printf x|true|:|sleep 1|for i in 1; do ls; break; done|if true; then ls; else pwd; fi|while sleep 1; do ls; done|until ls; do pwd; done|time ls|! ls|{ ls; }|(ls)|(ls\n)|set -e|tail f|head f|grep x f|cat f|wc -l f|ls|pwd|test -f f|[ -f f ]|export A=b|A=b|H=$(git rev-parse HEAD)|export H=$(git rev-parse HEAD)|if ls a; then pwd; elif ls b; then pwd; fi|if [ -f a ]; then\n  cat a\nfi|for f in a b\ndo\n  cat $f\ndone|{\n  ls\n}|(\n  ls\n)`;
  const git = `fetch -q origin main|status --short|log -1|rev-parse HEAD|rev-list -1 HEAD|diff --stat|show HEAD|ls-remote origin|merge-base origin/main HEAD|branch|branch --show-current|branch -a|branch -r|branch -vv 2>&1|branch --list|branch -r --contains HEAD|remote|remote -v|remote show origin|remote get-url origin`;
  const reads = [
    ...words.split("|"),
    ...git.split("|").flatMap((sub) => [`git ${sub}`, `b=$(git ${sub})`, `(git -C x ${sub})`]),
  ];
  each(
    reads.map((read) => `${read}; git push origin HEAD`),
    null,
  );
});

const OPENS = [
  "gh pr create --draft --title 'x y' --body-file b",
  `gh pr create -R ${config.repo}`,
  `gh pr create -R github.com/${config.repo}`,
  "gh pr new --fill",
  "cd /home/me/repos/work/app && gh pr create --fill",
  "gh pr create --body-file /home/me/repos/work/app/.git/PR_BODY_TMP",
  "cp -R docs/a /tmp/b && gh pr create --fill",
  `S=/x/repos/a/b; R=${REPO}; gh api $R/pulls -F body=@/x/repos/a/b/f`,
  `gh api ${REPO.toLowerCase()}/pulls -f base=main -f head=claude/x -F body=@b --jq .number`,
  `R=${REPO}; gh api "$R/pulls" -f base=main -f head=claude/x`,
  `gh api -X POST ${REPO}/pulls --input b.json`,
  "git push origin HEAD && gh pr create --fill",
];

test("opening a PR needs stage-release, by gh or by REST", () => {
  each(OPENS, /needs its `stage-release` skill[^]*If it can't load, read .+SKILL\.md[^]*--loaded/);
  each(OPENS, null, true);
});

test("reading or editing PRs, and another repository's PRs, need no skill", () => {
  each(
    [
      `gh api ${REPO}/pulls --jq '.[].number'`,
      `gh api --method GET ${REPO}/pulls -f state=all`,
      `gh api "${REPO}/pulls?state=all"`,
      `gh api -X PATCH ${REPO}/pulls/5 -F body=@b`,
      "gh pr view 5; gh pr edit 5 --body-file b",
      "gh pr create -R someone/else",
      "gh pr create --repo someone/else",
      "gh api repos/someone/else/pulls -f head=x",
      "R=repos/someone/else; gh api $R/pulls -f head=x",
      "cd /elsewhere/t && gh pr create",
      "grep -rn 'gh pr create' files",
    ],
    null,
  );
});

test("only the hand-off command adds ready-to-ship, where there is a captain", () => {
  const adds = [
    `gh api ${REPO}/issues/5/labels -f 'labels[]=ready-to-ship' --jq '.[].name'`,
    `R=${REPO}; gh api -X POST $R/pulls/5/ccr/ready_for_review; gh api $R/issues/5/labels -f labels[]=ready-to-ship`,
    "gh pr edit 5 --add-label ready-to-ship",
    "gh pr edit 5 --add-label=bug,ready-to-ship",
    "gh issue edit 5 --add-label ready-to-ship",
    "gh pr create --label ready-to-ship",
    "gh pr create -l ready-to-ship",
    "gh pr new --label ready-to-ship",
  ];
  each(adds, /hand-off\.mts <N>[^]*add the label on GitHub/, true);
  for (const command of adds)
    assert.equal(refused(command, true, { ...config, captain: undefined }), null, command);
  each(
    [
      `gh api -X DELETE ${REPO}/issues/5/labels/ready-to-ship`,
      `gh api "${REPO}/issues?labels=ready-to-ship&state=open"`,
      `gh api ${REPO}/issues/5/labels -f 'labels[]=factory-improvement'`,
      "gh pr list --label ready-to-ship",
      "gh api repos/someone/else/issues/5/labels -f 'labels[]=ready-to-ship'",
      "node .claude/skills/stage-release/hand-off.mts 5",
    ],
    null,
    true,
  );
});

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "guard-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(join(HERE, "files"), root, { recursive: true });
  writeFileSync(join(root, ".claude/factory.json"), FACTORY_JSON);
  mkdirSync(join(root, "sub"));
  mkdirSync(join(root, "other"));
  for (const dir of [root, join(root, "other")])
    execFileSync("git", ["init", "-qb", "claude/x"], { cwd: dir });
  const guard = (command: string, session: string, cwd = root, rest: object = {}) => {
    const r = spawnSync(process.execPath, [join(root, ".claude/hooks/shell-guard.mts")], {
      input: JSON.stringify({
        tool_name: "Bash",
        tool_input: { command },
        cwd,
        session_id: session,
        ...rest,
      }),
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
  };
  return { root, guard };
}

test("the skill's own load command lets the session that ran it open a PR, and no other", (t) => {
  const { root, guard } = project(t);
  const skill = join(root, ".claude/skills/stage-release");
  const load = readFileSync(join(skill, "SKILL.md"), "utf8").match(/^!`(.+)`$/m)![1];
  assert.ok(load.endsWith(` ${STAGE_RELEASE_ARGS}`), "the refusal gives the skill's own arguments");
  const run = (command: string, session: string) =>
    execFileSync("bash", ["-c", command], {
      cwd: tmpdir(),
      env: { ...process.env, CLAUDE_CODE_SESSION_ID: session },
    });
  const refusal = guard("gh pr create", "s-1");
  assert.equal(refusal.permissionDecision, "deny");
  run(load.replaceAll("${CLAUDE_SKILL_DIR}", skill), "s-1");
  assert.equal(guard("gh pr create", "s-1"), null);
  assert.equal(guard("gh pr create", "s-2").permissionDecision, "deny");

  const byHand = refusal.permissionDecisionReason.match(/run `(node .+?)`/)[1];
  run(byHand, "s-2");
  assert.equal(guard("gh pr create", "s-2"), null, "the way out the refusal names");
});

test("the hook tells its own repository from another by git, not by path", (t) => {
  const { root, guard } = project(t);
  assert.equal(guard("git add -A", "s").permissionDecision, "deny");
  assert.equal(guard("git add -A", "s", join(root, "sub")).permissionDecision, "deny");
  assert.equal(guard("cd sub && git add -A", "s").permissionDecision, "deny");
  assert.equal(guard("cd other && git add -A", "s"), null);
  assert.equal(guard("git add -A", "s", join(root, "other")), null);
  assert.equal(guard("mkdir new; cd new && git init && git add -A", "s"), null);
});

test("a load that can't be recorded still gives the skill its project steps", (t) => {
  const { root, guard } = project(t);
  mkdirSync(join(root, ".claude/project/skills"), { recursive: true });
  writeFileSync(join(root, ".claude/project/skills/release.local.md"), "## Checks\n");
  const env = { ...process.env };
  delete env.CLAUDE_CODE_SESSION_ID;
  const r = spawnSync(
    process.execPath,
    [join(root, ".claude/hooks/local.mts"), ...STAGE_RELEASE_ARGS.split(" ")],
    { encoding: "utf8", env },
  );
  assert.equal(r.status, 0);
  assert.match(r.stdout, /## Checks/);
  assert.match(r.stderr, /Not recorded as loaded/);
  assert.equal(guard("gh pr create", "s").permissionDecision, "deny");
});

const HELD = ["git commit -F m", "git push origin HEAD", "node x/review-report.mts report b"];
const NOTE =
  "**Review pass 1: blocking.** tests blocking.\n1 findings.\n- To fix: F1 (should fix, tests): x";

function reviewed(t: TestContext) {
  const { root, guard } = project(t);
  const transcript = join(root, ".git/transcript.jsonl");
  const line = (type: string, ...content: object[]) =>
    JSON.stringify({ type, message: { content } });
  const say = (text: string) => line("assistant", { type: "text", text });
  const chat = (...lines: string[]) => writeFileSync(transcript, `${lines.join("\n")}\n`);
  const passes = (...notes: (string | null | undefined)[]) =>
    writeFileSync(
      join(root, ".git/factory-floor-review.json"),
      JSON.stringify({
        read: {},
        reviews: {
          "claude/x": {
            passes: notes.map((note) => ({ commit: "a", verdicts: {}, note })),
            findings: [],
          },
        },
      }),
    );
  const run = (command: string, rest: object = { transcript_path: transcript }, cwd = root) =>
    guard(command, "s", cwd, rest);
  const held = (why: RegExp | null, rest?: object) => {
    for (const command of HELD) {
      const said = run(command, rest);
      if (why) {
        assert.equal(said?.permissionDecision, "deny", command);
        assert.match(said.permissionDecisionReason, why, command);
      } else assert.equal(said, null, command);
    }
  };
  chat(say("Reviewing."));
  return { root, transcript, line, say, chat, passes, run, held };
}

test("a commit, a push and the report wait for the pass's note, and nothing else does", (t) => {
  const { say, chat, passes, run, held } = reviewed(t);
  passes(NOTE);
  held(
    /isn't in the chat[^]*\n\n\*\*Review pass 1: blocking[^]*To fix: F1 \(should fix, tests\): x$/,
  );
  for (const command of [
    "npm test",
    "git add a.ts",
    "git commit-tree HEAD^{tree}",
    "node x/review-report.mts collect",
    "node x/review-report.mts note n.json",
    "cd other && git commit -F m",
    "cd $S && git commit -F m",
  ])
    assert.equal(run(command), null, command);
  assert.equal(run("cd sub && git commit -F m").permissionDecision, "deny");
  chat(say("Reviewing."), say(`Here it is:\n\n${NOTE}\n\nFixing F1.`));
  held(null);
});

test("only the note itself, in the main session's own message, counts as sent", (t) => {
  const { line, say, chat, passes, held } = reviewed(t);
  passes(NOTE);
  const sidechain = JSON.stringify({ ...JSON.parse(say(NOTE)), isSidechain: true });
  for (const said of [
    say("Pass 1 is blocking: F1 needs a test. Fixing it."),
    line("user", { type: "tool_result", content: NOTE }),
    line("user", { type: "text", text: NOTE }),
    line("assistant", { type: "tool_use", name: "Bash", input: { command: NOTE } }),
    sidechain,
  ]) {
    chat(say("Reviewing."), said);
    held(/isn't in the chat/);
  }
  chat(say(`  ${NOTE.replaceAll("\n", "\n\n").replace("tests blocking", "tests\tblocking")}  `));
  held(null);
});

test("an incomplete pass holds the commit, and each later pass needs its own note", (t) => {
  const { say, chat, passes, held } = reviewed(t);
  const second = NOTE.replace("pass 1", "pass 2");
  passes(null);
  held(/isn't complete[^]*collect[^]*note <file>/);
  chat(say(NOTE));
  passes(NOTE);
  held(null);
  passes(NOTE, null);
  held(/isn't complete/);
  passes(NOTE, second);
  held(/isn't in the chat[^]*Review pass 2/);
  chat(say(NOTE), say(second));
  held(null);
});

test("a command goes through when there is nothing to judge the note by", (t) => {
  const { root, transcript, chat, passes, held } = reviewed(t);
  const withPath = { transcript_path: transcript };
  held(null);
  passes();
  held(null);
  passes(undefined);
  held(null);
  passes(NOTE);
  held(null, {});
  held(null, { ...withPath, agent_id: "a1", agent_type: "builder" });
  held(null, { transcript_path: join(root, "missing.jsonl") });
  held(null, { transcript_path: root });
  chat("not json", '{"type":"assistant"');
  held(null);
  chat("[]", "null", '{"type":"assistant","message":{"content":"text"}}');
  held(null);
  writeFileSync(join(root, ".git/factory-floor-review.json"), "{");
  held(null);
  passes(null);
  execFileSync("git", ["checkout", "-qb", "claude/y"], { cwd: root });
  held(null);
});

test("the transcript is read only while a note is still to be seen", (t) => {
  const { say, chat, passes, held } = reviewed(t);
  passes(NOTE);
  chat(say(NOTE));
  held(null);
  // a second read would now refuse
  chat(say("Reviewing."));
  held(null);
  passes(`${NOTE} again`);
  held(/isn't in the chat/);
});
