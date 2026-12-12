#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

const inside = (root, path) => {
  const rel = relative(join(root, ".claude/project"), resolve(root, path));
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

const files = (root, path) => {
  const full = resolve(root, path);
  if (!statSync(full).isDirectory()) return [path];
  return readdirSync(full)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => join(path, name));
};

export function render(root, paths) {
  return paths
    .map((path) => {
      if (!inside(root, path)) throw new Error(`${path} is outside .claude/project`);
      if (!existsSync(resolve(root, path)))
        return `_The project adds nothing here (no \`${path}\`)._\n`;
      return files(root, path)
        .map(
          (file) => `<!-- ${file} -->\n\n${readFileSync(resolve(root, file), "utf8").trimEnd()}\n`,
        )
        .join("\n");
    })
    .join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(render(projectRoot, process.argv.slice(2)));
}
