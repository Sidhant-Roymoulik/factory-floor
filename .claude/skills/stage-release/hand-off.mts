import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../hooks/config.mts";
import type { Config } from "../../hooks/config.mts";
import { changedFiles, git, NO_YES, owedAt, tier } from "../../hooks/owed.mts";
import type { Owed } from "../../hooks/owed.mts";
import { checkBody } from "../review/review-report.mts";

const LABEL = "ready-to-ship";
const GREEN = ["success", "neutral", "skipped"];

export type Pull = {
  state: string;
  draft: boolean;
  body: string | null;
  html_url: string;
  head: { sha: string };
  base: { ref: string };
};
type Run = { name: string; status: string; conclusion: string | null };
export type Gh = (...args: string[]) => string;
export type Task = {
  number: string;
  head: string;
  owed: Owed[];
  config: Config;
  cloud: boolean;
  ciSkipped: boolean;
};

class Stop extends Error {}
const stop = (why: string): never => {
  throw new Stop(why);
};

function readCi(commit: string, gh: Gh): Run[] {
  const checks = JSON.parse(gh("api", `${commit}/check-runs?per_page=100`));
  const older = JSON.parse(gh("api", `${commit}/status?per_page=100`));
  const statuses = older.statuses.map((s: { context: string; state: string }) => ({
    name: s.context,
    status: s.state === "pending" ? "pending" : "completed",
    conclusion: s.state,
  }));
  const runs = [...checks.check_runs, ...statuses];
  if (runs.length < checks.total_count + older.total_count)
    stop("CI has more than 100 checks, which this can't read in full: tell the user.");
  return runs;
}

function checkCi(runs: Run[], { head, ciSkipped }: Task) {
  const at = head.slice(0, 7);
  if (!runs.length && !ciSkipped)
    stop(
      `No check has run on ${at}. CI may not have started: wait, then run this again. If the project's \`## Deploy\` says CI skips every path this PR changes, run its full check, then add --ci-skipped.`,
    );
  const named = (some: Run[]) => some.map((r) => r.name).join(", ");
  const red = runs.filter((r) => r.status === "completed" && !GREEN.includes(r.conclusion ?? ""));
  if (red.length) stop(`CI failed on ${at}: ${named(red)}.`);
  const pending = runs.filter((r) => r.status !== "completed");
  if (pending.length)
    stop(`CI is still running on ${at}: ${named(pending)}. Run this again when it finishes.`);
}

function wake(url: string, { number, config, cloud }: Task) {
  const title = `Release Captain (${config.project})`;
  const say = `"PR #${number} is ready to ship: ${url}"`;
  if (!cloud)
    return `Now wake the captain: SendMessage to the row titled "${title}" in ListAgents, with ${say}. If it isn't listed, tell the user the PR is queued and no captain is running.`;
  return `Now wake the captain:
1. Call send_message with session_name "${title}" and no session_id, which lists it, then send ${say} to its session_id with priority "later".
2. Only if none is listed, start it. In list_environments find the environment named "${config.captain!.environment}", then call create_session with its environment_id, title "${title}", source_url "https://github.com/${config.repo}" and prompt "/release-captain".
3. If no environment has that name, start nothing: tell the user the PR is queued and the captain's environment is missing.`;
}

export function handOff(task: Task, gh: Gh) {
  const { number, head, owed, config } = task;
  const api = `repos/${config.repo}`;
  const read = (): Pull => JSON.parse(gh("api", `${api}/pulls/${number}`));
  const pull = read();
  if (pull.state !== "open") stop(`PR #${number} is ${pull.state}.`);
  if (pull.base.ref !== config.defaultBranch)
    stop(`PR #${number} merges into ${pull.base.ref}, not ${config.defaultBranch}.`);
  if (pull.head.sha !== head)
    stop(
      `PR #${number} is at ${pull.head.sha.slice(0, 7)} and this checkout at ${head.slice(0, 7)}: push, or check out the PR's branch.`,
    );
  const lacks = checkBody(pull.body ?? "", owed, config);
  if (lacks.length) stop(`The PR body on GitHub lacks:\n${lacks.map((p) => `- ${p}`).join("\n")}`);
  checkCi(readCi(`${api}/commits/${head}`, gh), task);

  if (pull.draft) {
    if (task.cloud) gh("api", "-X", "POST", `${api}/pulls/${number}/ccr/ready_for_review`);
    else gh("pr", "ready", number, "--repo", config.repo);
  }
  const now = read();
  if (now.draft) stop(`PR #${number} is still a draft after it was marked ready.`);
  if (now.head.sha !== head) stop(`PR #${number} moved to another commit: start again.`);
  if (!config.captain)
    return `PR #${number} is handed off. No captain here, so tell the user: "PR #${number} is ready for you to merge: ${pull.html_url}".`;
  gh("api", `${api}/issues/${number}/labels`, "-f", `labels[]=${LABEL}`);
  return `PR #${number} is handed off: ready, and labeled ${LABEL}. ${wake(pull.html_url, task)}
Then stop: the captain lands it and watches the deploy.`;
}

function main() {
  const args = process.argv.slice(2);
  const [number, ...more] = args.filter((a) => a !== "--ci-skipped");
  if (!/^\d+$/.test(number ?? "") || more.length)
    stop("usage: node .claude/skills/stage-release/hand-off.mts <PR number> [--ci-skipped]");
  const config = loadConfig();
  const root = git(process.cwd(), "rev-parse", "--show-toplevel");
  if (!changedFiles(root).length)
    stop(
      `Can't tell what this PR changes, so its tier is unknown: fetch origin/${config.defaultBranch}, with its history, then run this again.`,
    );
  const owed = owedAt(root);
  if (tier(owed, config) === "auto") console.log(NO_YES);
  const task = {
    number,
    head: git(root, "rev-parse", "HEAD"),
    owed,
    config,
    cloud: process.env.CLAUDE_CODE_REMOTE === "true",
    ciSkipped: args.includes("--ci-skipped"),
  };
  console.log(handOff(task, (...a) => execFileSync("gh", a, { encoding: "utf8" })));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  try {
    main();
  } catch (e) {
    console.error(`Not handed off. ${(e as Error).message}`);
    process.exitCode = 1;
  }
