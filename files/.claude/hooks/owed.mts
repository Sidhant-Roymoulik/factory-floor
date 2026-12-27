import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mts";
import type { Config } from "./config.mts";

type RawRule = { paths: string[]; except?: string[]; contains?: string };
export type Rule = {
  kind: "review" | "yes";
  name: string;
  paths: RegExp[];
  except: RegExp[];
  contains?: RegExp;
};
export type Owed = { kind: Rule["kind"]; name: string; path: string };
export type Reader = (path: string) => string | null;

function globToRegex(glob: string) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        re += "(?:.*/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

const toRule =
  (kind: Rule["kind"]) =>
  ([name, r]: [string, RawRule]): Rule => ({
    kind,
    name,
    paths: r.paths.map(globToRegex),
    except: (r.except ?? []).map(globToRegex),
    contains: r.contains ? new RegExp(r.contains, "i") : undefined,
  });

export const RULES = ".claude/project/owed.json";

export function loadRules(file = fileURLToPath(new URL(`../../${RULES}`, import.meta.url))) {
  return parseRules(readFileSync(file, "utf8"));
}

export function parseRules(text: string): Rule[] {
  const raw: {
    reviewers: Record<string, RawRule>;
    userYes: Record<string, RawRule>;
    generated?: string[];
  } = JSON.parse(text);
  return [
    ...Object.entries(raw.reviewers).map(([name, r]) =>
      toRule("review")([name, { ...r, except: [...(r.except ?? []), ...(raw.generated ?? [])] }]),
    ),
    ...Object.entries(raw.userYes).map(toRule("yes")),
  ];
}

export function ruleMatches(rule: Rule, path: string, read: Reader) {
  const p = path.replace(/\\/g, "/");
  if (!rule.paths.some((re) => re.test(p)) || rule.except.some((re) => re.test(p))) return false;
  if (!rule.contains) return true;
  const text = read(p);
  return text === null || rule.contains.test(text);
}

export function owedFor(rules: Rule[], files: string[], read: Reader = () => ""): Owed[] {
  return rules.flatMap((rule) => {
    const path = files.find((f) => ruleMatches(rule, f, read));
    return path ? [{ kind: rule.kind, name: rule.name, path: path.replace(/\\/g, "/") }] : [];
  });
}

const looks = (owed: Owed[], config: Config) =>
  owed.some((o) => config.owed.lookReviewers.includes(o.name));

export const TIERS = ["auto", "look", "go-ahead"] as const;
export const tier = (owed: Owed[], config = loadConfig()): (typeof TIERS)[number] =>
  owed.some((o) => o.kind === "yes") ? "go-ahead" : looks(owed, config) ? "look" : "auto";

export const NO_YES =
  "An auto tier needs no yes from the user, unless your task says to ask for one.";

export function describe(owed: Owed[], config = loadConfig()) {
  const widths = new Intl.ListFormat("en").format(config.owed.proofWidths.map(String));
  const review = owed.filter((o) => o.kind === "review");
  const yes = owed.filter((o) => o.kind === "yes");
  if (!owed.length) return "nothing beyond the checks";
  const parts: string[] = [];
  if (review.length)
    parts.push(`a review by ${review.map((o) => `${o.name} (${o.path})`).join(", ")}`);
  if (looks(review, config))
    parts.push(
      `a proof sheet with the affected screens at ${widths} wide, or 'no screen changed', and the user's yes on it`,
    );
  if (yes.length)
    parts.push(`the user's go-ahead for ${yes.map((o) => `${o.name} (${o.path})`).join(", ")}`);
  return parts.join("; ");
}

// rule: runs beside other git commands, so never take index.lock
const run = (cwd: string, args: string[]) => {
  try {
    return execFileSync("git", ["--no-optional-locks", "-c", "core.quotePath=false", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 20_000,
    }).trim();
  } catch {
    return null;
  }
};
export const git = (cwd: string, ...args: string[]) => run(cwd, args) ?? "";
export const commonDir = (cwd: string) =>
  git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir");
const lines = (s: string) => s.split("\n").filter(Boolean);

function sinceBase(cwd: string, upstream: string, tip: string, ...against: string[]) {
  const base = git(cwd, "merge-base", upstream, tip);
  const diff = base ? run(cwd, ["diff", "--name-only", "--no-renames", base, ...against]) : null;
  return diff === null ? null : lines(diff);
}

export const mergedFiles = (cwd: string, main: string, sha: string) =>
  sinceBase(cwd, main, sha, sha);

export const readAt =
  (cwd: string, sha: string): Reader =>
  (p) =>
    git(cwd, "rev-parse", "--verify", "--quiet", `${sha}:${p}`)
      ? git(cwd, "show", `${sha}:${p}`)
      : null;

export function changedFiles(cwd: string, branch = loadConfig().defaultBranch) {
  const upstream = git(cwd, "rev-parse", "--verify", "--quiet", `origin/${branch}`)
    ? `origin/${branch}`
    : branch;
  const committed = sinceBase(cwd, upstream, "HEAD");
  return committed ? [...new Set([...committed, ...untracked(cwd)])] : [];
}

const untracked = (cwd: string) => lines(git(cwd, "ls-files", "--others", "--exclude-standard"));
const uncommitted = (cwd: string) => [
  ...lines(git(cwd, "diff", "--name-only", "--no-renames", "HEAD")),
  ...untracked(cwd),
];

export const reader =
  (cwd: string): Reader =>
  (p) => {
    try {
      return readFileSync(join(cwd, p), "utf8");
    } catch {
      return null;
    }
  };

export const owedAt = (cwd: string, rules = loadRules()) =>
  owedFor(rules, changedFiles(cwd), reader(cwd));
const key = (o: Owed) => `${o.kind}:${o.name}`;

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const REVIEWER_FILES = [
  (name: string) => `.claude/skills/review/reviewers/${name}.md`,
  (name: string) => `.claude/project/reviewers/${name}.md`,
  (name: string) => `.claude/project/reviewers/${name}.local.md`,
];

const authorSection = (text: string) =>
  text.split(/^(?=## )/m).find((section) => /^## Ask while building\s*$/m.test(section));

const authorQuestions = (name: string) =>
  REVIEWER_FILES.flatMap((file) => {
    const section = authorSection(reader(ROOT)(file(name)) ?? "");
    return section ? [section.slice(section.indexOf("\n")).trim()] : [];
  }).join("\n");

const BUILDER_AT = 4;

// rule: a rebase can leave conflict markers in the lock, and the hook must still run
function syncedFiles(): Record<string, string> {
  try {
    return JSON.parse(reader(ROOT)(".claude/factory.lock") ?? "{}").files ?? {};
  } catch {
    return {};
  }
}

function sourceFiles(files: string[], rules: Rule[], config: Config) {
  const isCode = new RegExp(config.stop.code);
  const synced = syncedFiles();
  const reviewers = rules.filter((r) => r.kind === "review");
  return files.filter(
    (f) => isCode.test(f) && !Object.hasOwn(synced, f) && owedFor(reviewers, [f]).length > 0,
  );
}

type State = { owed: string[]; asked: string[]; sources: string[]; suggested: boolean };

function readState(file: string): State {
  const empty = { owed: [], asked: [], sources: [], suggested: false };
  try {
    return { ...empty, ...JSON.parse(readFileSync(file, "utf8")) };
  } catch {
    return empty;
  }
}

type Input = {
  tool_input?: { file_path?: string };
  cwd?: string;
  session_id?: string;
  agent_id?: string;
  agent_type?: string;
};

function main() {
  const top = (dir: string | undefined) => (dir ? git(dir, "rev-parse", "--show-toplevel") : "");
  if (process.argv.includes("--print")) {
    const cwd = top(process.cwd());
    if (!cwd) return;
    const owed = owedAt(cwd);
    console.log(`Tier ${tier(owed)}: ${describe(owed)}`);
    if (tier(owed) === "auto") console.log(NO_YES);
    return;
  }
  let input: Input = {};
  try {
    if (!process.stdin.isTTY) input = JSON.parse(readFileSync(0, "utf8")) ?? {};
  } catch {}
  const { agent_id: agent } = input;
  if (agent && input.agent_type !== "builder") return;
  const file = input.tool_input?.file_path;
  const cwd = top(input.cwd) || top(file && dirname(file)) || top(process.cwd());
  const gitDir = cwd && git(cwd, "rev-parse", "--path-format=absolute", "--git-dir");
  if (!gitDir) return;
  const config = loadConfig();
  const rules = loadRules();
  const owed = owedAt(cwd, rules);
  const plain = (id: string) => String(id).replace(/[^\w-]/g, "");
  const session = `${config.slug}-owed-${plain(input.session_id || "manual")}`;
  // rule: a builder's state file is what tells the main session's runs that one was used
  const builders = `${session}.builder-`;
  const seen = join(gitDir, agent ? `${builders}${plain(agent)}` : session);
  const before = readState(seen);

  const added = owed.filter((o) => !before.owed.includes(key(o)));
  const asking = added.flatMap(({ kind, name }) => {
    const text = kind === "review" && !before.asked.includes(name) && authorQuestions(name);
    return text ? [{ name, text }] : [];
  });
  const state = {
    ...before,
    owed: owed.map(key),
    asked: [...before.asked, ...asking.map((a) => a.name)],
  };
  if (!agent && !before.suggested && !readdirSync(gitDir).some((f) => f.startsWith(builders))) {
    const sources = sourceFiles(uncommitted(cwd), rules, config);
    state.sources = [...new Set([...before.sources, ...sources])];
    state.suggested = state.sources.length >= BUILDER_AT;
  }
  if (JSON.stringify(state) !== JSON.stringify(before) || (agent && !existsSync(seen)))
    writeFileSync(seen, JSON.stringify(state));

  const debts =
    added.length &&
    `${config.project}: newly owed ${added.map((o) => o.name).join(", ")}. Tier ${tier(owed)}: before ready-to-ship this change owes ${describe(owed)}.`;
  const questions =
    asking.length &&
    `Settle these while you build; the reviewers will check them:\n${asking.map((a) => a.text).join("\n")}`;
  const builder =
    state.suggested &&
    !before.suggested &&
    `You have changed ${state.sources.length} source files yourself. If much of the build is left, give the rest to a \`builder\` subagent, and later batches of review fixes too (\`.claude/rules/factory.md\`, "Handing work to the builder").`;
  const context = [!agent && debts, questions, builder].filter(Boolean).join("\n\n");
  if (!context) return;
  console.log(
    JSON.stringify({
      systemMessage: (!agent && debts) || undefined,
      hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: context },
    }),
  );
}

const self = fileURLToPath(import.meta.url).toLowerCase();
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === self) main();
