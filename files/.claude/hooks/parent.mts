import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { git } from "./owed.mts";

// Runs every factory repo's own hooks for a session that started in the folder above them, where
// Claude Code reads no repo's settings. That folder's settings, from cloud-setup.sh, call this.

type Hook = { type: string; command: string; timeout?: number; onFailure?: string };
type Settings = { hooks?: Record<string, { matcher?: string; hooks: Hook[] }[]> };
type Input = { hook_event_name: string; tool_name?: string; source?: string; cwd?: string };
type Output = { hookSpecificOutput?: Record<string, unknown>; [key: string]: unknown };
type Run = { hook: Hook; status: number | null; stdout: string; stderr: string };

const DEFAULT_TIMEOUT = 600;

export const factoryRepos = (parent: string) =>
  readdirSync(parent)
    .sort()
    .map((name) => join(parent, name))
    // rule: a linked worktree's .git is a file; its main checkout's hooks already cover it
    .filter((repo) =>
      [".git/HEAD", ".claude/factory.lock"].every((f) => existsSync(join(repo, f))),
    );

export function hooksFor(settings: Settings, input: Input) {
  const subject = input.tool_name ?? input.source ?? "";
  return (settings.hooks?.[input.hook_event_name] ?? [])
    .filter(({ matcher: m }) => !m || m === "*" || new RegExp(`^(?:${m})$`).test(subject))
    .flatMap((group) => group.hooks.filter((h) => h.type === "command"));
}

const commonDir = (dir: string) =>
  git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir");

function cwdFor(repo: string, input: Input) {
  // rule: the shell guard resolves a command's relative paths, so it needs the session's real folder
  if (input.hook_event_name === "PreToolUse" && input.cwd) return input.cwd;
  const inRepo = input.cwd && commonDir(input.cwd) === commonDir(repo);
  return inRepo ? input.cwd! : repo;
}

const run = (hook: Hook, repo: string, input: Input, cwd: string) =>
  new Promise<Run>((done) => {
    const child = spawn("bash", ["-c", hook.command], {
      cwd,
      env: { ...process.env, CLAUDE_PROJECT_DIR: repo },
      timeout: (hook.timeout ?? DEFAULT_TIMEOUT) * 1000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d));
    child.stderr.on("data", (d: Buffer) => (stderr += d));
    child.on("error", (e) => done({ hook, status: null, stdout, stderr: String(e) }));
    child.on("close", (status) => done({ hook, status, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ ...input, cwd }));
  });

function parse(stdout: string, event: string): Output {
  const text = stdout.trim();
  if (text.startsWith("{")) return JSON.parse(text);
  return text && event === "SessionStart"
    ? { hookSpecificOutput: { additionalContext: text } }
    : {};
}

export function merge(outputs: Output[], event: string): Output {
  const joined = (values: unknown[]) => values.filter(Boolean).join("\n") || undefined;
  const specific = outputs.flatMap<Record<string, unknown>>((o) => o.hookSpecificOutput ?? []);
  const decision = ["deny", "ask", "allow"].find((d) =>
    specific.some((s) => s.permissionDecision === d),
  );
  const deciding = specific.filter((s) => s.permissionDecision === decision);
  return {
    ...Object.assign({}, ...outputs),
    systemMessage: joined(outputs.map((o) => o.systemMessage)),
    reason: joined(outputs.map((o) => o.reason)),
    hookSpecificOutput: specific.length
      ? {
          ...Object.assign({}, ...specific),
          hookEventName: event,
          additionalContext: joined(specific.map((s) => s.additionalContext)),
          permissionDecision: decision,
          permissionDecisionReason: joined(deciding.map((s) => s.permissionDecisionReason)),
        }
      : undefined,
  };
}

async function main() {
  const input: Input = JSON.parse(readFileSync(0, "utf8"));
  const event = input.hook_event_name;
  const parent = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
  const runs = await Promise.all(
    factoryRepos(parent).flatMap((repo) => {
      const settings = JSON.parse(readFileSync(join(repo, ".claude/settings.json"), "utf8"));
      const hooks = hooksFor(settings, input);
      return hooks.map((hook) => run(hook, repo, input, cwdFor(repo, input)));
    }),
  );
  const failed = runs.filter((r) => r.status !== 0);
  const blocking = failed.filter((r) => r.status === 2 || r.hook.onFailure === "block");
  if (blocking.length) {
    console.error(blocking.map((r) => r.stderr.trim() || `${r.hook.command} failed`).join("\n"));
    process.exitCode = blocking.some((r) => r.status === 2) ? 2 : 1;
    return;
  }
  const outputs = runs.filter((r) => r.status === 0).map((r) => parse(r.stdout, event));
  const notes = failed.map((r) => ({
    systemMessage: `${r.hook.command} failed: ${r.stderr.trim()}`,
  }));
  const output = JSON.stringify(merge([...outputs, ...notes], event));
  if (output !== "{}") console.log(output);
}

const self = fileURLToPath(import.meta.url).toLowerCase();
if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === self) await main();
