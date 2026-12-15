#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(render(projectRoot, process.argv.slice(2)));
}
