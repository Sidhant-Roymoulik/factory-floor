import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { render } from "./files/.claude/hooks/local.mts";

const project = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), "local-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
};

test("prints a project file with its path", () => {
  const root = project({ ".claude/project/skills/release.local.md": "## Checks\n\nnpm test\n" });
  assert.equal(
    render(root, [".claude/project/skills/release.local.md"]),
    "<!-- .claude/project/skills/release.local.md -->\n\n## Checks\n\nnpm test\n",
  );
});

test("says the project adds nothing when the file is missing", () => {
  assert.match(
    render(project({}), [".claude/project/skills/release.local.md"]),
    /adds nothing here/,
  );
});

test("prints every .md file of a folder, in name order", () => {
  const root = project({
    ".claude/project/reviewers/tests.local.md": "T",
    ".claude/project/reviewers/common.local.md": "C",
    ".claude/project/reviewers/notes.txt": "N",
  });
  const out = render(root, [".claude/project/reviewers"]);
  assert.ok(out.indexOf("common.local.md") < out.indexOf("tests.local.md"));
  assert.doesNotMatch(out, /notes\.txt/);
});

test("refuses a path outside .claude/project", () => {
  const root = project({ ".claude/factory.json": "{}" });
  for (const path of [".claude/factory.json", ".claude/project/../factory.json", "/etc/passwd"])
    assert.throws(() => render(root, [path]), /outside/);
});

test("reads only files from a folder, and says so when it has none", () => {
  const root = project({ ".claude/project/reviewers/odd.md/x": "X" });
  assert.match(render(root, [".claude/project/reviewers"]), /adds nothing here/);
});

test("accepts a path that leaves .claude/project and comes back", () => {
  const root = project({ ".claude/project/skills/release.local.md": "R" });
  assert.match(render(root, [".claude/project/../project/skills/release.local.md"]), /R/);
});

test("refuses a symlink under .claude/project that points outside it", () => {
  const root = project({ ".claude/factory.json": "{}", ".claude/project/reviewers/a.md": "A" });
  symlinkSync(join(root, ".claude/factory.json"), join(root, ".claude/project/reviewers/b.md"));
  symlinkSync(join(root, ".claude/factory.json"), join(root, ".claude/project/c.md"));
  assert.throws(() => render(root, [".claude/project/reviewers"]), /outside/);
  assert.throws(() => render(root, [".claude/project/c.md"]), /outside/);
});
