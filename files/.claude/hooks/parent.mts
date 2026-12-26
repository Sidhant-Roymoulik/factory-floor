import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// rule: import no other factory file, since cloud-setup.sh runs a copy of this one, alone, from the
// .claude folder above the repos

type Hook = { type: string; command: string; timeout?: number; onFailure?: string };
type Settings = { hooks?: Record<string, { matcher?: string; hooks: Hook[] }[]> };
type Input = { hook_event_name: string; tool_name?: string; source?: string; cwd?: string };
type Output = { hookSpecificOutput?: Record<string, unknown>; [key: string]: unknown };
type Run = { hook: Hook; status: number | null; stdout: string; stderr: string };

const DEFAULT_TIMEOUT = 600;

function matches(matcher: string | undefined, subject: string) {
  if (!matcher || matcher === "*") return true;
  if (/[^\w\s,|-]/.test(matcher)) return new RegExp(matcher).test(subject);
  return matcher.split(/[,|]/).some((name) => name.trim() === subject);
}

function hooksFor(settings: Settings, input: Input) {
  const subject = input.tool_name ?? input.source ?? "";
  return (settings.hooks?.[input.hook_event_name] ?? [])
    .filter(({ matcher }) => matches(matcher, subject))
    .flatMap((group) => group.hooks.filter((h) => h.type === "command"));
}

const commonDir = (dir: string) =>
  spawnSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], {
    encoding: "utf8",
  }).stdout;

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
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("error", (e) => done({ hook, status: null, stdout, stderr: String(e) }));
    child.on("close", (status) => done({ hook, status, stdout, stderr }));
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify({ ...input, cwd }));
  });

function parse(stdout: string, event: string): Output {
  const text = stdout.trim();
  try {
    if (text.startsWith("{")) return JSON.parse(text);
  } catch {}
  return text && event === "SessionStart"
    ? { hookSpecificOutput: { additionalContext: text } }
    : {};
}

function merge(outputs: Output[], event: string): Output {
  const joined = (values: unknown[]) => values.filter(Boolean).join("\n") || undefined;
  const specific = outputs.flatMap<Record<string, unknown>>((o) => o.hookSpecificOutput ?? []);
  const decision = ["deny", "ask", "allow"].find((d) =>
    specific.some((s) => s.permissionDecision === d),
  );
  const deciding = specific.filter((s) => s.permissionDecision === decision);
  return {
    ...Object.assign({}, ...outputs),
    continue: outputs.some((o) => o.continue === false) ? false : undefined,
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

function runRepo(repo: string, input: Input): (Run | Promise<Run>)[] {
  const path = join(repo, ".claude/settings.json");
  try {
    const hooks = hooksFor(JSON.parse(readFileSync(path, "utf8")), input);
    return hooks.map((hook) => run(hook, repo, input, cwdFor(repo, input)));
  } catch (e) {
    const onFailure = input.hook_event_name === "PreToolUse" ? "block" : undefined;
    const hook = { type: "command", command: `reading ${path}`, onFailure };
    return [{ hook, status: 1, stdout: "", stderr: `${path}: ${e}` }];
  }
}

async function main() {
  const input: Input = JSON.parse(readFileSync(0, "utf8"));
  const event = input.hook_event_name;
  const names = readFileSync(join(import.meta.dirname, "factory-repos"), "utf8")
    .trim()
    .split("\n");
  const repos = names.map((name) => join(import.meta.dirname, "..", name));
  const runs = await Promise.all(repos.flatMap((repo) => runRepo(repo, input)));
  const failed = runs.filter((r) => r.status !== 0);
  const blocking = failed.filter((r) => r.status === 2 || r.hook.onFailure === "block");
  const outputs = runs.filter((r) => r.status === 0).map((r) => parse(r.stdout, event));
  const notes = failed
    .filter((r) => !blocking.includes(r))
    .map((r) => ({ systemMessage: `${r.hook.command} failed: ${r.stderr.trim()}` }));
  const merged = merge([...outputs, ...notes], event);
  if (blocking.length) {
    const reasons = blocking.map((r) => r.stderr.trim() || `${r.hook.command} failed`);
    const rest = [
      merged.reason,
      merged.systemMessage,
      merged.hookSpecificOutput?.additionalContext,
    ];
    console.error([...reasons, ...rest].filter(Boolean).join("\n"));
    process.exitCode = blocking.some((r) => r.status === 2) ? 2 : 1;
    return;
  }
  const output = JSON.stringify(merged);
  if (output !== "{}") console.log(output);
}

await main();
