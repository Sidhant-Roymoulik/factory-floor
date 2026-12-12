import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { LOCK, apply, drift, mergedHooks, plan } from "./sync.mjs";

const SYNC = fileURLToPath(new URL("sync.mjs", import.meta.url));
const FACTORY_HOOKS = {
  PreToolUse: [
    {
      matcher: "Bash",
      hooks: [{ type: "command", command: "node guard.mjs" }],
    },
  ],
};
const PROJECT_HOOKS = {
  PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "prettier" }] }],
};

let root;
afterEach(() => root && rmSync(root, { recursive: true, force: true }));

function put(dir, path, text) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}
const read = (dir, path) => readFileSync(join(dir, path), "utf8");
const json = (dir, path) => JSON.parse(read(dir, path));

function setup() {
  root = mkdtempSync(join(tmpdir(), "factory-sync-"));
  const from = join(root, "factory");
  const target = join(root, "project");
  put(from, "files/.claude/hooks/guard.mjs", "export const guard = 1;\n");
  put(from, "files/.claude/hooks/owed.mjs", "export const owed = 1;\n");
  put(from, "hooks.json", JSON.stringify({ hooks: FACTORY_HOOKS }));
  put(
    target,
    ".claude/settings.json",
    JSON.stringify({ model: "opus", permissions: { deny: ["x"] } }),
  );
  put(target, ".claude/factory.json", JSON.stringify({ project: "Demo", hooks: PROJECT_HOOKS }));
  put(target, ".claude/project/check.mjs", "export const check = () => null;\n");
  put(target, ".claude/hooks/owed.test.mjs", "project-owned test\n");
  return { from, target };
}
const sync = (from, target) => apply(plan({ from, target }));

describe("sync", () => {
  it("copies the factory's files, merges hooks, keeps the rest of settings, and records a lock", () => {
    const { from, target } = setup();
    sync(from, target);
    assert.equal(read(target, ".claude/hooks/guard.mjs"), "export const guard = 1;\n");
    const settings = json(target, ".claude/settings.json");
    assert.equal(settings.model, "opus");
    assert.deepEqual(settings.permissions, { deny: ["x"] });
    assert.deepEqual(settings.hooks, { ...FACTORY_HOOKS, ...PROJECT_HOOKS });
    assert.deepEqual(Object.keys(json(target, LOCK).files), [
      ".claude/hooks/guard.mjs",
      ".claude/hooks/owed.mjs",
    ]);
  });

  it("finds nothing to do on a second run", () => {
    const { from, target } = setup();
    sync(from, target);
    assert.deepEqual(drift(plan({ from, target })), []);
  });

  it("never touches factory.json, project/ or a project file beside the factory's", () => {
    const { from, target } = setup();
    const before = [
      ".claude/factory.json",
      ".claude/project/check.mjs",
      ".claude/hooks/owed.test.mjs",
    ].map((p) => read(target, p));
    sync(from, target);
    rmSync(join(from, "files/.claude/hooks/owed.mjs"));
    sync(from, target);
    assert.deepEqual(
      [".claude/factory.json", ".claude/project/check.mjs", ".claude/hooks/owed.test.mjs"].map(
        (p) => read(target, p),
      ),
      before,
    );
  });

  it("updates a changed factory file and removes one the factory dropped", () => {
    const { from, target } = setup();
    sync(from, target);
    put(from, "files/.claude/hooks/guard.mjs", "export const guard = 2;\n");
    rmSync(join(from, "files/.claude/hooks/owed.mjs"));
    sync(from, target);
    assert.equal(read(target, ".claude/hooks/guard.mjs"), "export const guard = 2;\n");
    assert.equal(existsSync(join(target, ".claude/hooks/owed.mjs")), false);
    assert.deepEqual(Object.keys(json(target, LOCK).files), [".claude/hooks/guard.mjs"]);
  });

  it("adopts identical files already in the project without rewriting them", () => {
    const { from, target } = setup();
    put(target, ".claude/hooks/guard.mjs", "export const guard = 1;\n");
    const p = plan({ from, target });
    assert.deepEqual(p.writes, [".claude/hooks/owed.mjs"]);
    assert.deepEqual(p.conflicts, []);
  });

  it("refuses, writing nothing, when the project edited a factory file", () => {
    const { from, target } = setup();
    sync(from, target);
    put(target, ".claude/hooks/guard.mjs", "edited here\n");
    put(from, "files/.claude/hooks/owed.mjs", "export const owed = 2;\n");
    const p = plan({ from, target });
    assert.match(drift(p).join("\n"), /guard\.mjs: differs from the factory/);
    assert.throws(() => apply(p), /sync refused/);
    assert.equal(read(target, ".claude/hooks/owed.mjs"), "export const owed = 1;\n");
  });

  it("refuses to overwrite a project file that sits where a factory file goes", () => {
    const { from, target } = setup();
    put(target, ".claude/hooks/guard.mjs", "the project's own guard\n");
    assert.match(plan({ from, target }).conflicts.join(), /guard\.mjs/);
  });

  it("refuses to remove a dropped factory file the project has since edited", () => {
    const { from, target } = setup();
    sync(from, target);
    put(target, ".claude/hooks/owed.mjs", "edited here\n");
    rmSync(join(from, "files/.claude/hooks/owed.mjs"));
    assert.match(plan({ from, target }).conflicts.join(), /owed\.mjs: gone from the factory/);
  });

  it("sees hook drift in settings.json", () => {
    const { from, target } = setup();
    sync(from, target);
    const settings = json(target, ".claude/settings.json");
    settings.hooks.PreToolUse = [];
    put(target, ".claude/settings.json", JSON.stringify(settings));
    assert.match(drift(plan({ from, target })).join(), /settings\.json: hooks differ/);
  });
});

describe("mergedHooks", () => {
  it("runs the factory's groups first, then the project's, per event", () => {
    const project = { PreToolUse: [{ matcher: "Edit", hooks: [] }] };
    assert.deepEqual(mergedHooks(FACTORY_HOOKS, project).PreToolUse, [
      ...FACTORY_HOOKS.PreToolUse,
      ...project.PreToolUse,
    ]);
    assert.deepEqual(mergedHooks(FACTORY_HOOKS), FACTORY_HOOKS);
  });
});

describe("the command line", () => {
  const run = (...args) => spawnSync(process.execPath, [SYNC, ...args], { encoding: "utf8" });

  it("checks this repo's own files into a project: drift exits 1, a sync fixes it, then 0", () => {
    root = mkdtempSync(join(tmpdir(), "factory-cli-"));
    put(root, ".claude/settings.json", "{}");
    assert.equal(run("--target", root, "--check").status, 1);
    const synced = run("--target", root);
    assert.equal(synced.status, 0, synced.stderr);
    assert.ok(existsSync(join(root, ".claude/hooks/shell-guard.mjs")));
    assert.equal(run("--target", root, "--check").status, 0);
  });

  it("exits 2 and writes nothing on a conflict", () => {
    root = mkdtempSync(join(tmpdir(), "factory-cli-"));
    put(root, ".claude/hooks/owed.mjs", "the project's own\n");
    const r = run("--target", root);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /owed\.mjs/);
    assert.equal(existsSync(join(root, LOCK)), false);
  });
});
