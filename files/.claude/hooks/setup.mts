import { execFileSync, execSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig } from "./config.mts";
import type { Config } from "./config.mts";

type Label = Pick<Config, "project" | "policyDoc">;

const FALLBACK: Label = { project: "Factory", policyDoc: "the factory docs" };

export function blankKeys(env: string, keys: string[]) {
  if (!keys.length) return env;
  const names = keys.join("|");
  return env.replace(
    new RegExp(`^([ \\t]*(?:export[ \\t]+)?(?:${names}))(?:[ \\t]*=|:[ \\t]).*$`, "gm"),
    "$1=",
  );
}

// quirk(Claude Code): older versions ignore a hook's `ask` in auto mode and `onFailure: "block"`
export const MIN_CLAUDE_CODE = [2, 1, 295];

export function claudeCodeVersion(env: NodeJS.ProcessEnv) {
  const m =
    env.AI_AGENT?.match(/claude-code_(\d+)-(\d+)-(\d+)/) ??
    env.CLAUDE_CODE_EXECPATH?.match(/[\\/](\d+)\.(\d+)\.(\d+)[\\/]/);
  return m ? m.slice(1, 4).map(Number) : null;
}

export function versionWarning(version: number[] | null, { project, policyDoc }: Label) {
  const min = MIN_CLAUDE_CODE.join(".");
  if (!version)
    return `${project}: couldn't tell which Claude Code version this is. The merge and deploy gate needs v${min} or later (${policyDoc}).`;
  const i = version.findIndex((n, j) => n !== MIN_CLAUDE_CODE[j]);
  if (i === -1 || version[i] > MIN_CLAUDE_CODE[i]) return null;
  return `${project}: Claude Code v${version.join(".")} is older than v${min}. Its hooks can't hold the merge and deploy gate: either may run without a prompt. Run \`claude update\` (${policyDoc}).`;
}

export function nodeWarning(version: string, engines: string, { project, policyDoc }: Label) {
  const parts = (v: string) => v.match(/[0-9]+/g)!.map(Number);
  const [major, minor = 0] = parts(version);
  const [needMajor, needMinor = 0] = parts(engines);
  if (major > needMajor || (major === needMajor && minor >= needMinor)) return null;
  return `${project}: Node ${version} is older than ${engines}. In a cloud environment, add the setup script in ${policyDoc}.`;
}

function main() {
  let config: Config | null = null;
  let configFailure = "";
  try {
    config = loadConfig();
  } catch (e) {
    configFailure = `Factory setup can't read its config: ${(e as Error).message}`;
  }
  const label = config ?? FALLBACK;
  const warning = versionWarning(claudeCodeVersion(process.env), label);

  try {
    if (!process.stdin.isTTY) {
      const cwd = JSON.parse(readFileSync(0, "utf8"))?.cwd;
      if (cwd) process.chdir(cwd);
    }
  } catch {}
  try {
    process.chdir(
      execFileSync("git", ["rev-parse", "--show-toplevel"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim(),
    );
  } catch {}
  const step = (cmd: string) =>
    execSync(cmd, { stdio: ["ignore", process.stderr, process.stderr] });
  const gitPath = (flag: string) => {
    try {
      return execFileSync("git", ["rev-parse", "--path-format=absolute", flag], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return "";
    }
  };
  const done: string[] = [];
  let oldNode: string | null = null;

  const common = gitPath("--git-common-dir");
  const gitDir = gitPath("--git-dir");
  const primaryEnv = common && join(dirname(common), ".env");
  try {
    const { engines } = JSON.parse(readFileSync("package.json", "utf8"));
    oldNode = nodeWarning(process.versions.node, engines.node, label);
  } catch {}
  let failure = "";
  if (config) {
    try {
      if (common && gitDir && gitDir !== common && !existsSync(".env") && existsSync(primaryEnv)) {
        writeFileSync(
          ".env",
          blankKeys(readFileSync(primaryEnv, "utf8"), config.setup.blankEnvKeys),
        );
        done.push(".env copied with keys blanked");
      }
      for (const { unless, run, done: did } of config.setup.steps) {
        if (existsSync(unless)) continue;
        step(run);
        done.push(did);
      }
    } catch (e) {
      failure = `${label.project} setup failed: ${String((e as Error).message).split("\n")[0]}`;
    }
  }
  const report = done.length ? `${label.project} setup: ${done.join(", ")}.` : "";
  const alert = [warning, oldNode, configFailure, failure].filter(Boolean).join("\n");
  if (alert) {
    console.log(
      JSON.stringify({
        systemMessage: alert,
        hookSpecificOutput: {
          hookEventName: "SessionStart",
          additionalContext: [alert, report].filter(Boolean).join("\n"),
        },
      }),
    );
  } else if (report) console.log(report);
}

const self = fileURLToPath(import.meta.url).toLowerCase();
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === self) main();
