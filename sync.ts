#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const FACTORY = dirname(fileURLToPath(import.meta.url));
export const LOCK = ".claude/factory.lock";
const SETTINGS = ".claude/settings.json";
const CONFIG = ".claude/factory.json";
const FACTORY_SETTINGS = { autoCompactWindow: 300000 };
type Hook = { type: string; command: string; [key: string]: unknown };
type HookGroup = { matcher?: string; hooks: Hook[] };
type Hooks = Record<string, HookGroup[]>;
type Settings = { hooks?: Hooks; [key: string]: unknown };
type Lock = { hooks?: string; files?: Record<string, string> };
type Json = Record<string, any>;
export type Plan = ReturnType<typeof plan>;

const SYNCED_PATH = /^\.claude(\/(?!\.\.?(?:\/|$))[\w.-]+)+$/;

const sha = (content: string | Buffer) => createHash("sha256").update(content).digest("hex");
const sorted = (value: any): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, sorted(value[k])]),
        )
      : value;
const hashJson = (value: unknown) => sha(JSON.stringify(sorted(value ?? null)));
const writeJson = (path: string, value: unknown) =>
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const isHooks = (v: unknown) =>
  v === undefined ||
  (isObject(v) &&
    Object.values(v).every(
      (groups) =>
        Array.isArray(groups) &&
        groups.every((g) => Array.isArray(g?.hooks) && g.hooks.every(isObject)),
    ));

const withHooks = (v: unknown) => isObject(v) && isHooks(v.hooks);
const isLock = (v: unknown) => isObject(v) && (v.files === undefined || isObject(v.files));

function readJson<T>(path: string, missing?: T, valid = withHooks): T {
  if (!existsSync(path)) return missing as T;
  let value;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    throw new Error(`${path} is not valid JSON: ${(e as Error).message}`);
  }
  if (!valid(value)) throw new Error(`${path} is not the shape sync expects`);
  return value;
}

function walk(dir: string, root = dir): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path, root) : [relative(root, path).split(sep).join("/")];
  });
}

function factoryFiles(from: string) {
  const root = join(from, "files");
  return new Map(
    walk(root)
      .sort()
      .map((path): [string, Buffer] => [path, readFileSync(join(root, path))]),
  );
}

export function mergedHooks(factory: Hooks, project: Hooks = {}) {
  const hooks = structuredClone(factory);
  for (const [event, groups] of Object.entries(project))
    hooks[event] = [...(hooks[event] ?? []), ...groups];
  return hooks;
}

function throughLink(target: string, path: string) {
  let at = target;
  for (const part of path.split("/")) {
    at = join(at, part);
    const entry = lstatSync(at, { throwIfNoEntry: false });
    if (!entry) return false;
    if (entry.isSymbolicLink()) return true;
  }
  return false;
}

const PROJECT_OWNED = /^\.claude\/(factory\.json|settings\.json|factory\.lock|project\/.*)$/i;

function unsafe(target: string, path: string) {
  if (!SYNCED_PATH.test(path)) return `${path}: not a path under .claude/ that sync writes`;
  if (PROJECT_OWNED.test(path)) return `${path}: the project's own, never a factory file`;
  if (throughLink(target, path)) return `${path}: reached through a symlink`;
  return null;
}

function fileChanges(files: Map<string, Buffer>, target: string, locked: Record<string, string>) {
  const hashAt = (path: string) => {
    const dest = join(target, path);
    return existsSync(dest) ? sha(readFileSync(dest)) : null;
  };
  const writes: string[] = [];
  const removes: string[] = [];
  const conflicts: string[] = [];
  for (const [path, content] of files) {
    const bad = unsafe(target, path);
    if (bad) conflicts.push(bad);
    const current = bad ? null : hashAt(path);
    if (bad || current === sha(content)) continue;
    if (current && locked[path] !== current)
      conflicts.push(`${path}: differs from the factory and from what the last sync wrote`);
    else writes.push(path);
  }
  for (const path of Object.keys(locked)) {
    if (files.has(path)) continue;
    const bad = unsafe(target, path);
    if (bad) {
      conflicts.push(bad);
      continue;
    }
    const current = hashAt(path);
    if (current === null) continue;
    if (current === locked[path]) removes.push(path);
    else conflicts.push(`${path}: gone from the factory, but changed since the last sync`);
  }
  return { writes, removes, conflicts };
}

const commands = (hooks: Hooks = {}) =>
  Object.values(hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => h.command)));

function hookChanges(
  settings: Settings,
  hooks: Hooks,
  lock: Lock,
): { conflict?: string; settings?: Settings; dropped?: string[] } {
  if (isDeepStrictEqual(sorted(settings.hooks), sorted(hooks))) return {};
  const editedSinceSync = settings.hooks && lock.hooks && hashJson(settings.hooks) !== lock.hooks;
  if (editedSinceSync)
    return {
      conflict: `${SETTINGS}: hooks changed since the last sync; move a project hook to factory.json hooks`,
    };
  const kept = new Set(commands(hooks));
  return {
    settings: { ...settings, hooks },
    dropped: commands(settings.hooks).filter((c) => !kept.has(c)),
  };
}

export function plan({ from = FACTORY, target }: { from?: string; target: string }) {
  const files = factoryFiles(from);
  const lock = readJson<Lock>(join(target, LOCK), { files: {} }, isLock);
  const settings = readJson<Settings>(join(target, SETTINGS), {});
  const projectHooks = readJson<Settings>(join(target, CONFIG), {}).hooks;
  const hooks = mergedHooks(
    readJson<{ hooks: Hooks }>(join(from, "hooks.json")).hooks,
    projectHooks,
  );
  const changes = fileChanges(files, target, lock.files ?? {});
  const ownFiles = [SETTINGS, LOCK].map(
    (path) => throughLink(target, path) && `${path}: reached through a symlink`,
  );
  const {
    conflict,
    settings: hooked = settings,
    dropped = [],
  } = hookChanges(settings, hooks, lock);
  const nextSettings = { ...hooked, ...FACTORY_SETTINGS };
  const nextLock = {
    hooks: hashJson(hooks),
    files: Object.fromEntries([...files].map(([path, c]) => [path, sha(c)])),
  };
  return {
    target,
    files,
    ...changes,
    conflicts: [...changes.conflicts, ...ownFiles.filter(Boolean), ...(conflict ? [conflict] : [])],
    settings: isDeepStrictEqual(settings, nextSettings) ? null : nextSettings,
    dropped,
    lock: isDeepStrictEqual(lock, nextLock) ? null : nextLock,
  };
}

export function drift(p: Plan) {
  return [
    ...p.conflicts,
    ...p.writes.map((path) => `${path}: not what the factory has`),
    ...p.removes.map((path) => `${path}: gone from the factory`),
    ...(p.settings
      ? [`${SETTINGS}: hooks or autoCompactWindow differ from the factory's and factory.json's`]
      : []),
    ...(p.lock ? [`${LOCK}: out of date`] : []),
  ];
}

function removeEmptyDirs(target: string, path: string) {
  const stop = join(target, ".claude");
  for (let dir = dirname(join(target, path)); dir !== stop; dir = dirname(dir)) {
    if (readdirSync(dir).length) return;
    rmdirSync(dir);
  }
}

export function apply(p: Plan) {
  if (p.conflicts.length)
    throw new Error(`sync refused, nothing written:\n${p.conflicts.join("\n")}`);
  for (const path of p.writes) {
    const dest = join(p.target, path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, p.files.get(path)!);
  }
  for (const path of p.removes) {
    rmSync(join(p.target, path));
    removeEmptyDirs(p.target, path);
  }
  if (p.settings) writeJson(join(p.target, SETTINGS), p.settings);
  if (p.lock) writeJson(join(p.target, LOCK), p.lock);
}

const USAGE = "usage: node sync.ts --target <project root> [--check]";

function run(args: string[]) {
  const at = args.indexOf("--target");
  const value = at === -1 ? undefined : args[at + 1];
  if (!value || value.startsWith("--")) throw new Error(USAGE);
  const target = resolve(value);
  const p = plan({ target });
  if (args.includes("--check")) {
    const lines = drift(p);
    if (!lines.length) return 0;
    console.error(`${target} has drifted from the factory:\n${lines.join("\n")}`);
    return 1;
  }
  apply(p);
  const done = [
    ...p.writes.map((path) => `wrote ${path}`),
    ...p.removes.map((path) => `removed ${path}`),
    ...(p.settings ? ["updated hooks and autoCompactWindow in .claude/settings.json"] : []),
    ...p.dropped.map((command) => `dropped a hook not in the factory or factory.json: ${command}`),
  ];
  console.log(done.length ? `synced ${target}:\n${done.join("\n")}` : `${target} is up to date`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 2;
  }
}
