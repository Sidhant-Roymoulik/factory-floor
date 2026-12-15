import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mts";
import type { Config } from "./config.mts";
import { changedFiles, git } from "./owed.mts";

const TAIL = 40;

export function plan({
  input,
  branch,
  files,
  config = loadConfig(),
}: {
  input: { stop_hook_active?: boolean };
  branch: string;
  files: string[];
  config?: Config;
}) {
  const { stop, defaultBranch } = config;
  if (input.stop_hook_active || !branch || branch === defaultBranch) return null;
  const isCode = new RegExp(stop.code);
  const code = files.filter((f) => isCode.test(f));
  if (!code.length) return null;
  const factoryOnly = new RegExp(stop.factoryOnly);
  const on = { code, project: code.filter((f) => !factoryOnly.test(f)) };
  return {
    code,
    commands: stop.commands
      .filter((c) => on[c.on].length)
      .map((c) => [...c.run, ...(c.files ? on[c.on] : [])]),
  };
}

export function fingerprint(cwd: string, files: string[]) {
  const hash = createHash("sha256");
  for (const f of files)
    hash
      .update(f)
      .update("\0")
      .update(readFileSync(join(cwd, f)))
      .update("\0");
  return hash.digest("hex");
}

export function firstFailure(cwd: string, commands: string[][]) {
  for (const [bin, ...args] of commands) {
    const r = spawnSync(process.execPath, [join(cwd, "node_modules", bin), ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    if (r.status !== 0)
      return `${bin.split("/")[0]} failed:\n${`${r.stdout}${r.stderr}`.trim().split("\n").slice(-TAIL).join("\n")}`;
  }
  return null;
}

function main() {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const cwd = git(input.cwd, "rev-parse", "--show-toplevel");
  if (!cwd || !existsSync(join(cwd, "node_modules"))) return;
  const files = changedFiles(cwd).filter((f) => existsSync(join(cwd, f)));
  const todo = plan({ input, branch: git(cwd, "branch", "--show-current"), files });
  if (!todo) return;
  const { project, slug } = loadConfig();
  const passed = join(
    git(cwd, "rev-parse", "--path-format=absolute", "--git-dir"),
    `${slug}-stop-ok`,
  );
  const print = fingerprint(cwd, todo.code);
  if (existsSync(passed) && readFileSync(passed, "utf8") === print) return;
  const failure = firstFailure(cwd, todo.commands);
  if (!failure) return writeFileSync(passed, print);
  console.error(`${project} checks fail; fix them, or tell the user why not.\n${failure}`);
  process.exitCode = 2;
}

const self = fileURLToPath(import.meta.url).toLowerCase();
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === self) main();
