import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { render } from "./files/.claude/hooks/local.mjs";

const project = (files) => {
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
