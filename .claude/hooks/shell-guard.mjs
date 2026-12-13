import { execFileSync } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig, parseConfig } from "./config.mjs";
import { RULES, git, mergedFiles, owedFor, parseRules, readAt, tier } from "./owed.mjs";

const PIPE = /(^|[^|])\|(?!\|)/;
const FLAGS = "(?:\\s+-\\S+(?:\\s+[^-\\s]\\S*)?)*";
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
const WRITE_METHOD = /\s(?:-X|--method)[\s=]*(?:PUT|POST|PATCH|DELETE)\b/i;
const READ_METHOD = /\s(?:-X|--method)[\s=]*GET\b/i;
const FIELDS = /\s(?:-[fF]|--field|--raw-field|--input)\s/;
const QUOTED = /(\s-\w*c\s+|\beval\s+)?(?:'([^']*)'|"((?:\\.|[^"\\])*)")/g;
const HEREDOC = /(?<!<)<<(?!<)-?\s*([A-Za-z_]\w*)/;
const PUSH = /\bgit(?:\.exe)?(?:\s+-\S+(?:\s+[^-\s]\S*)?)*\s+push\b/;
const VALUE_FLAGS = new Set(["-o", "--push-option", "--repo", "--receive-pack", "--exec"]);
const SWITCHES =
  /^(?:-[fuqvnd46]+|--(?:force|force-with-lease|force-if-includes|set-upstream|quiet|verbose|dry-run|delete|tags|follow-tags|atomic|no-verify|verify|prune|porcelain|progress|thin|signed|no-[\w-]+)|--[\w-]+=.*)$/;
const PLAIN_REF = /^\+?(?!.*\/\/)[\w./-]+(?::[\w./-]+)?$/;
const PLAIN_PATH = /^[\w./-]+$/;
const CD = /^\(?\s*cd\s+(\S+)$/;
const MOVES = /\b(?:cd|pushd|popd)\b/;
const REPO_OPTION = /^--(?:git-dir|work-tree|namespace|config-env)\b/;
const PUSH_CONFIG = /^(?:remote|push|url|branch|core|include|includeif)\./i;
const SCOPED = /[(){}]|\|\|/;
const GIT_ENV = /\bGIT_\w*=/;
const UNKNOWN = Symbol("unknown folder");
const REDIRECT = /^\d*(?:[<>]|&>)/;
const BARE_REDIRECT = /^\d*(?:<|>>?|&>>?)$/;

export function guardFor(config) {
  const main = escape(config.defaultBranch);
  const runs = (command) => {
    const [program, ...sub] = command.split(/\s+/).map(escape);
    return `\\b${program}(?:\\.exe)?${FLAGS}\\s+${sub.join("\\s+")}\\b`;
  };
  return {
    config,
    lands: new RegExp([runs("gh pr merge"), ...config.guard.deployCommands.map(runs)].join("|")),
    apiMain: new RegExp(
      `\\bgh\\s+api\\b.*(?:\\/merges?\\b|refs\\/heads\\/${main}\\b|\\bbranch=${main}\\b)`,
    ),
    toMain: new RegExp(`^(?:--all|--branches|--mirror|\\+?(?:\\S*:)?(?:refs\\/)?(?:heads\\/)?${main})$`),
    captainMerge: new RegExp(
      `^gh api -X PUT repos\\/${escape(config.repo)}\\/pulls\\/(\\d+)\\/merge -f merge_method=(?:rebase|squash|merge) -f sha=([0-9a-f]{40})$`,
    ),
    captainPush: `git push origin HEAD:${config.defaultBranch}`,
    allow: config.guard.allowCommands.map((a) => ({ re: new RegExp(a.pattern), reason: a.reason })),
  };
}

const commands = (command) => command.replace(/\\\n/g, " ").split(/&&|\|\||[;|\n]/);

const enter = (dir, next) =>
  dir === UNKNOWN || !PLAIN_PATH.test(next)
    ? UNKNOWN
    : isAbsolute(next)
      ? next
      : join(dir ?? ".", next);

function pushDir(dir, invocation) {
  const options = invocation.trim().split(/\s+/).slice(1, -1);
  return options.reduce(
    (at, word, i) =>
      options[i - 1] === "-C"
        ? enter(at, word)
        : REPO_OPTION.test(word) || (options[i - 1] === "-c" && PUSH_CONFIG.test(word))
          ? UNKNOWN
          : at,
    dir,
  );
}

function argsOf(text) {
  const args = [];
  const words = text.trim().split(/\s+/);
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (word.startsWith("#")) break;
    if (BARE_REDIRECT.test(word)) i++;
    else if (!REDIRECT.test(word)) args.push(word);
  }
  return args
    .map((a) => (a.includes("''") ? a : a.replace(/["'`]|[)&;]+$/g, "")))
    .filter(Boolean);
}

function pushes(command) {
  const found = [];
  let dir = SCOPED.test(command) && MOVES.test(command) ? UNKNOWN : null;
  for (const part of commands(command)) {
    const words = part.trim();
    const m = part.match(PUSH);
    if (m) {
      const args = argsOf(part.slice(m.index + m[0].length));
      found.push({ dir: GIT_ENV.test(part) ? UNKNOWN : pushDir(dir, m[0]), args });
    } else if (MOVES.test(words)) {
      const cd = words.match(CD);
      dir = cd ? enter(dir, cd[1]) : UNKNOWN;
    }
    if (GIT_ENV.test(part)) dir = UNKNOWN;
  }
  return found;
}

const unquote = (text) =>
  text.replace(QUOTED, (_, runs, single, double) => {
    const inner = single ?? double;
    return runs ? runs + inner : /\s/.test(inner) ? "''" : inner;
  });

export function unquoted(command) {
  const kept = [];
  let end = null;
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

const writesMain = (command, apiMain) =>
  commands(command).some(
    (part) =>
      apiMain.test(part) &&
      (WRITE_METHOD.test(part) || (FIELDS.test(part) && !READ_METHOD.test(part))),
  );

function tierAt(cwd, sha, config) {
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

function captainLands(command, branch, tierOf, p) {
  if (!p.config.captain) return false;
  const merge = command.match(p.captainMerge);
  if (merge) return branch() === `ship/${merge[1]}` && tierOf(merge[2]) !== "go-ahead";
  return (
    command === p.captainPush && /^ship\/\d+$/.test(branch() ?? "") && tierOf("HEAD") !== "go-ahead"
  );
}

function target(args) {
  const positional = [];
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
  raw,
  branch = () => null,
  tierOf = () => "go-ahead",
  p = guardFor(loadConfig()),
) {
  const { config } = p;
  if (captainLands(raw.trim(), branch, tierOf, p)) return null;
  const command = unquoted(raw);
  const main = config.defaultBranch;
  const from = (dir) => {
    if (dir === UNKNOWN) return main;
    const current = branch(dir);
    return current === "" ? null : (current ?? main);
  };
  const lands =
    p.lands.test(command) ||
    writesMain(command, p.apiMain) ||
    pushes(command).some(
      ({ dir, args }) => {
        const named = target(args);
        return (
          named === "unreadable" ||
          args.some((a) => p.toMain.test(a)) ||
          (named === "current" && from(dir) === main)
        );
      },
    );
  return lands
    ? `${config.project} gate: this command can land on ${main} or deploy to prod (${config.policyDoc}).`
    : null;
}

export function check(raw, projectChecks = []) {
  const command = unquoted(raw);
  const pushAt = command.search(PUSH);
  if (pushAt > 0 && PIPE.test(command.slice(0, pushAt)) && !/\bpipefail\b/.test(command)) {
    return "`git push` follows a pipe in the same command, so a failing check piped through tail or grep would still push, and a push to main deploys to prod. Run the checks unpiped in their own call, then push.";
  }
  for (const projectCheck of projectChecks) {
    const refusal = projectCheck(raw);
    if (refusal) return refusal;
  }
  return null;
}

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const samePath = (a, b) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

export function allowedBy(tool, raw, cwd, p = guardFor(loadConfig())) {
  if (tool !== "Bash" || !samePath(resolve(cwd), ROOT)) return null;
  return p.allow.find((a) => a.re.test(raw.trim()))?.reason ?? null;
}

async function projectCheck(path) {
  const { check: run } = await import(pathToFileURL(join(ROOT, path)).href);
  if (typeof run !== "function") throw new Error(`${path} exports no check()`);
  return run;
}

function currentBranch(cwd) {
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

export async function decide(tool, command, cwd, load = loadConfig) {
  let config, guard, projectChecks;
  try {
    config = load();
    guard = guardFor(config);
    projectChecks = await Promise.all(config.guard.checks.map(projectCheck));
  } catch (e) {
    return ["ask", `shell-guard can't read its config, so every command asks: ${e.message}`];
  }
  const allowed = allowedBy(tool, command, cwd, guard);
  if (allowed) return ["allow", `shell-guard: ${allowed}`];
  const refusal = check(command, projectChecks);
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
  process.stdin.on("data", (d) => (input += d));
  process.stdin.on("end", async () => {
    // rule: unparseable input must throw, so onFailure "block" stops the command
    const { tool_name, tool_input, cwd: given } = JSON.parse(input);
    const command = tool_input?.command;
    if (typeof command !== "string") return;
    const [decision, reason] = await decide(tool_name, command, given || process.cwd());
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
