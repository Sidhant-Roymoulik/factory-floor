#!/usr/bin/env node
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { commonDir } from "./owed.mts";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const within = (base: string, full: string) => {
  const rel = relative(base, full);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

const inside = (root: string, path: string) => {
  const full = resolve(root, path);
  if (!within(join(root, ".claude/project"), full)) return false;
  return (
    !existsSync(full) || within(realpathSync(join(root, ".claude/project")), realpathSync(full))
  );
};

const files = (root: string, path: string) => {
  const full = resolve(root, path);
  if (!statSync(full).isDirectory()) return [path];
  return readdirSync(full)
    .filter((name) => name.endsWith(".md") && statSync(join(full, name)).isFile())
    .sort()
    .map((name) => join(path, name));
};

export function render(root: string, paths: string[]) {
  return paths
    .map((path) => {
      if (!inside(root, path)) throw new Error(`${path} is outside .claude/project`);
      const found = existsSync(resolve(root, path)) ? files(root, path) : [];
      if (found.length === 0) return `_The project adds nothing here (no \`${path}\`)._\n`;
      return found
        .map((file) => {
          if (!inside(root, file)) throw new Error(`${file} is outside .claude/project`);
          return `<!-- ${file} -->\n\n${readFileSync(resolve(root, file), "utf8").trimEnd()}\n`;
        })
        .join("\n");
    })
    .join("\n");
}

/** The arguments `stage-release` loads with; the shell guard gives them when the skill can't load. */
export const LOAD = "--loaded stage-release .claude/project/skills/release.local.md";

function record(skill: string, session = "") {
  const dir = commonDir(projectRoot);
  return session && dir
    ? join(dir, `factory-loaded-${skill}-${session.replace(/[^\w-]/g, "")}`)
    : null;
}

export function isLoaded(skill: string, session: string) {
  const file = record(skill, session);
  return file !== null && existsSync(file);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const skill = args[0] === "--loaded" ? args.splice(0, 2)[1] : null;
  process.stdout.write(render(projectRoot, args));
  // rule: a record that can't be written must not stop the skill from loading
  try {
    const file = skill && record(skill, process.env.CLAUDE_CODE_SESSION_ID);
    if (file) writeFileSync(file, "");
    else if (skill) throw new Error("no CLAUDE_CODE_SESSION_ID, or no git folder");
  } catch (e) {
    console.error(`Not recorded as loaded: ${(e as Error).message}`);
  }
}
