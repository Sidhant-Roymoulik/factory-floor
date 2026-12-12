#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const FACTORY = dirname(fileURLToPath(import.meta.url));
export const LOCK = ".claude/factory.lock";
const SETTINGS = ".claude/settings.json";
const CONFIG = ".claude/factory.json";

const sha = (content) => createHash("sha256").update(content).digest("hex");
const readJson = (path, missing) =>
  existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : missing;
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);

function walk(dir, root = dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path, root) : [relative(root, path).split(sep).join("/")];
  });
}

export function factoryFiles(from = FACTORY) {
  const root = join(from, "files");
  return new Map(
    walk(root)
      .sort()
      .map((path) => [path, readFileSync(join(root, path))]),
  );
}

export function mergedHooks(factory, project = {}) {
  const hooks = structuredClone(factory);
  for (const [event, groups] of Object.entries(project))
    hooks[event] = [...(hooks[event] ?? []), ...groups];
  return hooks;
}

function fileChanges(files, target, locked) {
  const hashAt = (path) => {
    const dest = join(target, path);
    return existsSync(dest) ? sha(readFileSync(dest)) : null;
  };
  const writes = [];
  const removes = [];
  const conflicts = [];
  for (const [path, content] of files) {
    const current = hashAt(path);
    if (current === sha(content)) continue;
    if (current && locked[path] !== current)
      conflicts.push(`${path}: differs from the factory and from what the last sync wrote`);
    else writes.push(path);
  }
  for (const path of Object.keys(locked)) {
    if (files.has(path)) continue;
    const current = hashAt(path);
    if (current === null) continue;
    if (current === locked[path]) removes.push(path);
    else conflicts.push(`${path}: gone from the factory, but changed since the last sync`);
  }
  return { writes, removes, conflicts };
}

export function plan({ from = FACTORY, target }) {
  const files = factoryFiles(from);
  const lock = readJson(join(target, LOCK), { files: {} });
  const settings = readJson(join(target, SETTINGS), {});
  const projectHooks = readJson(join(target, CONFIG), {}).hooks;
  const hooks = mergedHooks(readJson(join(from, "hooks.json")).hooks, projectHooks);
  const nextLock = {
    files: Object.fromEntries([...files].map(([path, c]) => [path, sha(c)])),
  };
  return {
    from,
    target,
    files,
    ...fileChanges(files, target, lock.files),
    settings: sameJson(settings.hooks, hooks) ? null : { ...settings, hooks },
    lock: sameJson(lock, nextLock) ? null : nextLock,
  };
}

export function drift(p) {
  return [
    ...p.conflicts,
    ...p.writes.map((path) => `${path}: not what the factory has`),
    ...p.removes.map((path) => `${path}: gone from the factory`),
    ...(p.settings ? [`${SETTINGS}: hooks differ from the factory's and factory.json's`] : []),
    ...(p.lock ? [`${LOCK}: out of date`] : []),
  ];
}

export function apply(p) {
  if (p.conflicts.length) throw new Error(`sync refused:\n${p.conflicts.join("\n")}`);
  for (const path of p.writes) {
    const dest = join(p.target, path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, p.files.get(path));
  }
  for (const path of p.removes) rmSync(join(p.target, path));
  if (p.settings) writeJson(join(p.target, SETTINGS), p.settings);
  if (p.lock) writeJson(join(p.target, LOCK), p.lock);
}

function main(args) {
  const at = args.indexOf("--target");
  const target = resolve(at === -1 ? "." : args[at + 1]);
  const p = plan({ target });
  if (args.includes("--check")) {
    const lines = drift(p);
    if (lines.length) {
      console.error(`${target} has drifted from the factory:\n${lines.join("\n")}`);
      process.exitCode = 1;
    }
    return;
  }
  if (p.conflicts.length) {
    console.error(`sync refused, nothing written:\n${p.conflicts.join("\n")}`);
    process.exitCode = 2;
    return;
  }
  apply(p);
  const done = [
    ...p.writes.map((path) => `wrote ${path}`),
    ...p.removes.map((path) => `removed ${path}`),
    ...(p.settings ? ["updated the hooks in .claude/settings.json"] : []),
  ];
  console.log(done.length ? `synced ${target}:\n${done.join("\n")}` : `${target} is up to date`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2));
