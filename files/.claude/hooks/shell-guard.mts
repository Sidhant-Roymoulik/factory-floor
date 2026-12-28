import { execFileSync } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig, parseConfig } from "./config.mts";
import type { Config } from "./config.mts";
import { isLoaded, STAGE_RELEASE_ARGS } from "./local.mts";
import { RULES, commonDir, git, mergedFiles, owedFor, parseRules, readAt, tier } from "./owed.mts";
import { heldBy } from "./review-note.mts";

const FLAGS = "(?:\\s+-\\S+(?:\\s+[^-\\s]\\S*)?)*";
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const WRITE_METHOD = /\s(?:-X|--method)[\s=]*(?:PUT|POST|PATCH|DELETE)\b/i;
const READ_METHOD = /\s(?:-X|--method)[\s=]*GET\b/i;
const FIELDS = /\s(?:-[fF]|--field|--raw-field|--input)\s/;
const QUOTED = /(\s-\w*c\s+|\beval\s+)?(?:'([^']*)'|"((?:\\.|[^"\\])*)")/g;
const HEREDOC = /(?<!<)<<(?!<)-?\s*([A-Za-z_]\w*)/;
const git_ = (sub: string) => new RegExp(`\\bgit(?:\\.exe)?${FLAGS}\\s+(?:${sub})\\b`);
const PUSH = git_("push");
const ADD = git_("add");
const COMMIT = git_("commit(?!-)");
const REPORT = /\breview-report\.mts\s+report\b/;
const ADDS_ALL = /^(?:-[a-zA-Z]*[Au][a-zA-Z]*|--all|--update|\.\/?|:\/?|\*)$/;
const COMMITS_ALL = /^(?:-[qvnsepio]*a\S*|--all)$/;
const KEYWORDS =
  /^(?:(?:(?:do|then|else|elif|if|while|until|time)(?=\s|$)|!|[({]|(?:export\s+)?\w+=\$\()\s*)+/;
const READ_WORDS =
  "cd|echo|printf|true|:|sleep|for|done|break|fi|set|tail|head|grep|cat|wc|ls|pwd|test|\\[";
const READ_GIT = "fetch|status|log|rev-parse|rev-list|diff|show|ls-remote|merge-base";
const LISTS_BRANCHES =
  "(?:\\s+(?:--show-current|--list|-[avr]+|--contains\\s+\\S+))*\\s*(?:\\d*>.*)?\\)?$";
const READS = new RegExp(
  [
    `^(?:${READ_WORDS})(?=[\\s)]|$)`,
    "^(?:export\\s+)?\\w+=\\S*$",
    "^(?:[)}]|$)",
    `^${git_(READ_GIT).source}`,
    `^${git_("branch").source}${LISTS_BRANCHES}`,
    `^${git_("remote").source}(?=[\\s)]*$|\\s+(?:-v|show|get-url)\\b)`,
  ].join("|"),
);
const OPENS_PR = /\bgh\s+pr\s+(?:create|new)\b/;
const PULLS = /\bgh\s+api\b.*\/pulls(?=\s|$)/;
const LABELS =
  /\bgh\s+(?:(?:pr|issue)\s+(?:edit|create|new)\b.*\s(?:--add-label|--label|-l)[\s=]\S*|api\b.*\blabels\[\]=)ready-to-ship\b/;
const NAMES = "(?:github\\.com/)?([\\w.-]+/[\\w.-]+)";
const API_REPO = new RegExp(`\\bgh\\s+api\\b.*?\\s/?repos/${NAMES}`);
const FLAG_REPO = new RegExp(`\\bgh\\s+(?:pr|issue)\\b.*?\\s(?:-R|--repo)[\\s=]${NAMES}`);
const SET_REPO = new RegExp(`(?:^|[\\s;&])\\w+=/?repos/${NAMES}`);
const VALUE_FLAGS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);
const SWITCHES =
  /^(?:-[fuqvnd46]+|--(?:force|force-with-lease|force-if-includes|set-upstream|quiet|verbose|dry-run|delete|tags|follow-tags|atomic|no-verify|verify|prune|porcelain|progress|thin|signed|no-[\w-]+)|--[\w-]+=.*)$/;
const PLAIN_REF = /^\+?(?!.*\/\/)[\w./-]+(?::[\w./-]+)?$/;
const PLAIN_PATH = /^[\w./-]+$/;
const CD = /^\(?\s*cd\s+(\S+)$/;
const MOVES = /\b(?:cd|pushd|popd)\b/;
const SCOPED = /[(){}]|\|\|/;
const UNKNOWN = Symbol("unknown folder");
const REDIRECT = /^\d*(?:[<>]|&>)/;
const BARE_REDIRECT = /^\d*(?:<|>>?|&>>?)$/;

type Dir = string | null | typeof UNKNOWN;
type Step = { part: string; dir: Dir };
type Call = { dir: Dir; rest: string; args: string[] };
type Guard = ReturnType<typeof guardFor>;
type Branch = (dir?: string) => string | null;
type TierOf = (sha: string) => string;
type Check = (raw: string) => string | null | undefined;
type Session = {
  ours: (dir: string) => boolean;
  loaded: () => boolean;
  held: (dir: string) => string | null;
  config: Config;
};
type Caller = { transcript?: string; agent?: string };
export type Decision = [] | ["allow" | "ask" | "deny", string];

export function guardFor(config: Config) {
  const main = escape(config.defaultBranch);
  const runs = (command: string) => {
    const [program, ...sub] = command.split(/\s+/).map(escape);
    return `\\b${program}(?:\\.exe)?${FLAGS}\\s+${sub.join("\\s+")}\\b`;
  };
  return {
    config,
    lands: new RegExp([runs("gh pr merge"), ...config.guard.deployCommands.map(runs)].join("|")),
    apiMain: new RegExp(
      `\\bgh\\s+api\\b.*(?:\\/merges?\\b|refs\\/heads\\/${main}\\b|\\bbranch=${main}\\b)`,
    ),
    toMain: new RegExp(
      `^(?:--all|--branches|--mirror|\\+?(?:\\S*:)?(?:refs\\/)?(?:heads\\/)?${main})$`,
    ),
    captainMerge: new RegExp(
      `^gh api -X PUT repos\\/${escape(config.repo)}\\/pulls\\/(\\d+)\\/merge -f merge_method=rebase -f sha=([0-9a-f]{40})$`,
    ),
    allow: config.guard.allowCommands.map((a) => ({ re: new RegExp(a.pattern), reason: a.reason })),
  };
}

const commands = (command: string) => command.replace(/\\\n/g, " ").split(/&&|\|\||[;|\n]/);

const enter = (dir: Dir, next: string): Dir =>
  dir === UNKNOWN || !PLAIN_PATH.test(next)
    ? UNKNOWN
    : isAbsolute(next)
      ? next
      : join(dir ?? ".", next);

function dirOf(dir: Dir, invocation: string) {
  const options = invocation.trim().split(/\s+/).slice(1, -1);
  return options.reduce((at, word, i) => (options[i - 1] === "-C" ? enter(at, word) : at), dir);
}

function argsOf(text: string) {
  const args: string[] = [];
  const words = text.trim().split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word.startsWith("#")) break;
    if (BARE_REDIRECT.test(word)) i++;
    else if (!REDIRECT.test(word)) args.push(word);
  }
  return args.map((a) => (a.includes("''") ? a : a.replace(/["'`]|[)&;]+$/g, ""))).filter(Boolean);
}

function steps(command: string, start: Dir = null): Step[] {
  let dir = start;
  const outer: Dir[] = [];
  return commands(command).map((part) => {
    const step: Step = { part: part.trim(), dir };
    const brackets = part.replace(/\$\([^()]*\)/g, "").match(/[()]/g) ?? [];
    for (const b of brackets) if (b === "(") outer.push(dir);
    if (!PUSH.test(part) && MOVES.test(part)) {
      const cd = step.part.match(CD);
      dir = cd ? enter(dir, cd[1]) : UNKNOWN;
    }
    for (const b of brackets) if (b === ")" && outer.length) dir = outer.pop()!;
    return step;
  });
}

function call(step: Step, program: RegExp): Call | null {
  const m = step.part.match(program);
  if (!m) return null;
  const rest = step.part.slice(m.index! + m[0].length);
  return { dir: dirOf(step.dir, m[0]), rest, args: argsOf(rest) };
}

const pushes = (command: string) =>
  steps(command, SCOPED.test(command) && MOVES.test(command) ? UNKNOWN : null).flatMap(
    (step) => call(step, PUSH) ?? [],
  );

const unquote = (text: string) =>
  text.replace(QUOTED, (_, runs: string | undefined, single?: string, double?: string) => {
    const inner = single ?? double ?? "";
    return runs ? runs + inner : /\s/.test(inner) ? "''" : inner;
  });

export function unquoted(command: string) {
  const kept: string[] = [];
  let end: string | null = null;
  for (const line of command.split("\n")) {
    if (end) {
      if (line.trim() === end) end = null;
      continue;
    }
    kept.push(line);
    end = unquote(line).match(HEREDOC)?.[1] ?? null;
  }
  return unquote(kept.join("\n"));
}

const writes = (part: string) =>
  WRITE_METHOD.test(part) || (FIELDS.test(part) && !READ_METHOD.test(part));

const writesMain = (command: string, apiMain: RegExp) =>
  commands(command).some((part) => apiMain.test(part) && writes(part));

function tierAt(cwd: string, sha: string, config: Config) {
  const main = git(cwd, "ls-remote", "origin", `refs/heads/${config.defaultBranch}`).split(/\s/)[0];
  const rules = main && git(cwd, "show", `${main}:${RULES}`);
  const mainConfig = main && git(cwd, "show", `${main}:.claude/factory.json`);
  const files = rules && mainConfig && mergedFiles(cwd, main, sha);
  if (!files) return "go-ahead";
  try {
    return tier(owedFor(parseRules(rules), files, readAt(cwd, sha)), parseConfig(mainConfig));
  } catch {
    return "go-ahead";
  }
}

function captainLands(command: string, branch: Branch, tierOf: TierOf, p: Guard) {
  if (!p.config.captain) return false;
  const merge = command.match(p.captainMerge);
  return !!merge && branch() === `ship/${merge[1]}` && tierOf(merge[2]) !== "go-ahead";
}

function target(args: string[]) {
  const positional: string[] = [];
  for (const [i, arg] of args.entries()) {
    const before = args[i - 1] ?? "";
    if (arg.startsWith("-") || VALUE_FLAGS.has(before)) continue;
    if (before.startsWith("-") && !SWITCHES.test(before)) return "unreadable";
    positional.push(arg);
  }
  const refs = positional.slice(1);
  if (refs.some((r) => !PLAIN_REF.test(r))) return "unreadable";
  return refs.length > 0 && !refs.some((r) => /^\+?HEAD$/.test(r)) ? "named" : "current";
}

export function gate(
  raw: string,
  branch: Branch = () => null,
  tierOf: TierOf = () => "go-ahead",
  p = guardFor(loadConfig()),
) {
  const { config } = p;
  if (captainLands(raw.trim(), branch, tierOf, p)) return null;
  const command = unquoted(raw);
  const main = config.defaultBranch;
  const from = (dir: Dir) => {
    if (dir === UNKNOWN) return main;
    const current = branch(dir ?? undefined);
    return current === "" ? null : (current ?? main);
  };
  const lands =
    p.lands.test(command) ||
    writesMain(command, p.apiMain) ||
    pushes(command).some(({ dir, args }) => {
      const named = target(args);
      return (
        named === "unreadable" ||
        args.some((a) => p.toMain.test(a)) ||
        (named === "current" && from(dir) === main)
      );
    });
  return lands
    ? `${config.project} gate: this command can land on ${main} or deploy to prod (${config.policyDoc}).`
    : null;
}

const stagesAll = (step: Step) => {
  const add = call(step, ADD);
  const unnamed = add && (/\$\(|`/.test(add.rest) || /\bxargs\b/.test(step.part));
  if (unnamed || add?.args.some((a) => ADDS_ALL.test(a))) return add;
  const commit = call(step, COMMIT);
  return commit?.args.some((a) => COMMITS_ALL.test(a)) ? commit : null;
};

const opensPr = (part: string) => OPENS_PR.test(part) || (PULLS.test(part) && writes(part));

// rule: these catch a session's habits, not a deliberate workaround, so a folder the guard can't
// read is let through
function shipping(command: string, { ours, loaded, held, config }: Session) {
  const isOurs = (dir: Dir): dir is string | null => dir !== UNKNOWN && ours(dir ?? ".");
  const all = steps(command).filter(({ part }) => part && !part.startsWith("#"));
  const forUs = ({ part, dir }: Step) => {
    const named =
      part.match(API_REPO) ??
      part.match(FLAG_REPO) ??
      (/\bgh\s+api\s.*\$/.test(part) ? command.match(SET_REPO) : null);
    return named ? named[1].toLowerCase() === config.repo.toLowerCase() : isOurs(dir);
  };
  for (const [i, step] of all.entries()) {
    const { part } = step;
    const staged = stagesAll(step);
    if (staged && isOurs(staged.dir))
      return "this stages everything that changed, which can take in another session's work or a stray file. Name each path: `git add <path> <path>`, then commit without `-a`. `git status --short` lists them.";
    const push = call(step, PUSH);
    const before =
      push &&
      all.slice(0, i).find((s) => !PUSH.test(s.part) && !READS.test(s.part.replace(KEYWORDS, "")));
    if (before && isOurs(push.dir))
      return `\`git push\` runs after \`${before.part.slice(0, 60)}\` in the same command, so it can push what that got wrong. Run that first, read its result, then push in a call of its own. Only \`cd\`, \`git fetch\` and commands that just read may come before the push.`;
    const next = push ?? call(step, COMMIT) ?? call(step, REPORT);
    const why = next && isOurs(next.dir) && held(next.dir ?? ".");
    if (why) return why;
    if (opensPr(part) && forUs(step) && !loaded())
      return `opening a PR in ${config.repo} needs its \`stage-release\` skill, which this session hasn't loaded: it says what comes before the PR and what the body holds. Load it with the Skill tool, then follow it from step 1. If it can't load, read ${join(ROOT, ".claude/skills/stage-release/SKILL.md")}, then run \`node "${join(ROOT, ".claude/hooks/local.mts")}" ${STAGE_RELEASE_ARGS}\`, which prints the project's steps and records that you have them.`;
    if (config.captain && LABELS.test(part) && forUs(step))
      return "`ready-to-ship` is added by the hand-off command, which first checks the PR's body, CI and tier: `node .claude/skills/stage-release/hand-off.mts <N>`. If that command itself is broken, tell the user, who can add the label on GitHub.";
  }
  return null;
}

export function check(raw: string, projectChecks: Check[] = [], session?: Partial<Session>) {
  const refusal = shipping(unquoted(raw), {
    ours: () => true,
    loaded: () => false,
    held: () => null,
    config: session?.config ?? loadConfig(),
    ...session,
  });
  if (refusal) return refusal;
  for (const projectCheck of projectChecks) {
    const refusal = projectCheck(raw);
    if (refusal) return refusal;
  }
  return null;
}

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const samePath = (a: string, b: string) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

export function allowedBy(tool: string, raw: string, cwd: string, p = guardFor(loadConfig())) {
  if (tool !== "Bash" || !samePath(resolve(cwd), ROOT)) return null;
  return p.allow.find((a) => a.re.test(raw.trim()))?.reason ?? null;
}

async function projectCheck(path: string): Promise<Check> {
  const { check: run } = await import(pathToFileURL(join(ROOT, path)).href);
  if (typeof run !== "function") throw new Error(`${path} exports no check()`);
  return run;
}

function currentBranch(cwd: string) {
  try {
    return execFileSync("git", ["branch", "--show-current"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

export async function decide(
  tool: string,
  command: string,
  cwd: string,
  load = loadConfig,
  session = "",
  { transcript, agent }: Caller = {},
): Promise<Decision> {
  let config: Config, guard: Guard, projectChecks: Check[];
  try {
    config = load();
    guard = guardFor(config);
    projectChecks = await Promise.all(config.guard.checks.map(projectCheck));
  } catch (e) {
    return [
      "ask",
      `shell-guard can't read its config, so every command asks: ${(e as Error).message}`,
    ];
  }
  const allowed = allowedBy(tool, command, cwd, guard);
  if (allowed) return ["allow", `shell-guard: ${allowed}`];
  let home: string | undefined;
  const refusal = check(command, projectChecks, {
    ours: (dir) => samePath(commonDir(resolve(cwd, dir)), (home ??= commonDir(ROOT))),
    loaded: () => isLoaded("stage-release", session),
    // rule: a subagent can't write in the chat
    held: (dir) => (agent ? null : heldBy(resolve(cwd, dir), config.slug, transcript)),
    config,
  });
  if (refusal) return ["deny", `shell-guard: ${refusal}`];
  const ask = gate(
    command,
    (dir) => currentBranch(dir ? resolve(cwd, dir) : cwd),
    (sha) => tierAt(cwd, sha, config),
    guard,
  );
  return ask ? ["ask", ask] : [];
}

function main() {
  let input = "";
  process.stdin.on("data", (d: Buffer) => (input += d));
  process.stdin.on("end", async () => {
    // rule: unparseable input must throw, so onFailure "block" stops the command
    const {
      tool_name,
      tool_input,
      cwd: given,
      session_id,
      transcript_path: transcript,
      agent_id: agent,
    } = JSON.parse(input);
    const command = tool_input?.command;
    if (typeof command !== "string") return;
    const [decision, reason] = await decide(
      tool_name,
      command,
      given || process.cwd(),
      loadConfig,
      session_id,
      { transcript, agent },
    );
    if (!decision) return;
    console.log(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: decision,
          permissionDecisionReason: reason,
        },
      }),
    );
  });
}

const self = fileURLToPath(import.meta.url).toLowerCase();
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === self) main();
