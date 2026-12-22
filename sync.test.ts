import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { LOCK, apply, drift, mergedHooks, plan } from "./sync.ts";

const SYNC = fileURLToPath(new URL("sync.ts", import.meta.url));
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

let root = "";
afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = "";
});

function put(dir: string, path: string, text: string) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}
const read = (dir: string, path: string) => readFileSync(join(dir, path), "utf8");
const json = (dir: string, path: string) => JSON.parse(read(dir, path));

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
const sync = (from: string, target: string) => apply(plan({ from, target }));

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

  it("rewrites settings.json hooks when the factory's or factory.json's change", () => {
    const { from, target } = setup();
    sync(from, target);
    const before = json(target, LOCK).hooks;
    const stop = { Stop: [{ hooks: [{ type: "command", command: "node stop.mjs" }] }] };
    put(from, "hooks.json", JSON.stringify({ hooks: { ...FACTORY_HOOKS, ...stop } }));
    sync(from, target);
    assert.deepEqual(json(target, ".claude/settings.json").hooks, {
      ...FACTORY_HOOKS,
      ...stop,
      ...PROJECT_HOOKS,
    });
    assert.notEqual(json(target, LOCK).hooks, before);
    assert.deepEqual(drift(plan({ from, target })), []);
  });

  it("sets autoCompactWindow when it is missing or differs, and reports either as drift", () => {
    for (const own of [{}, { autoCompactWindow: 500000 }]) {
      const { from, target } = setup();
      sync(from, target);
      const { autoCompactWindow, ...rest } = json(target, ".claude/settings.json");
      assert.equal(autoCompactWindow, 300000);
      put(target, ".claude/settings.json", JSON.stringify({ ...rest, ...own }));
      assert.match(drift(plan({ from, target })).join(), /settings\.json: .*autoCompactWindow/);
      sync(from, target);
      assert.deepEqual(json(target, ".claude/settings.json"), { ...rest, autoCompactWindow });
      assert.deepEqual(drift(plan({ from, target })), []);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("restores a factory file the project deleted, and works without factory.json", () => {
    const { from, target } = setup();
    rmSync(join(target, ".claude/factory.json"));
    sync(from, target);
    rmSync(join(target, ".claude/hooks/guard.mjs"));
    sync(from, target);
    assert.equal(read(target, ".claude/hooks/guard.mjs"), "export const guard = 1;\n");
    assert.deepEqual(json(target, ".claude/settings.json").hooks, FACTORY_HOOKS);
  });

  it("removes a directory a dropped file leaves empty", () => {
    const { from, target } = setup();
    put(from, "files/.claude/skills/old/SKILL.md", "old\n");
    sync(from, target);
    rmSync(join(from, "files/.claude/skills"), { recursive: true });
    sync(from, target);
    assert.deepEqual(readdirSync(join(target, ".claude")).sort(), [
      "factory.json",
      "factory.lock",
      "hooks",
      "project",
      "settings.json",
    ]);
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
});

describe("sync, against a lock or settings it can't trust", () => {
  it("never deletes or reads a lock path outside .claude/", () => {
    const { from, target } = setup();
    writeFileSync(join(root, "victim"), "secret");
    const hash = createHash("sha256").update("secret").digest("hex");
    put(target, LOCK, JSON.stringify({ files: { "../victim": hash, ".claude/..": hash } }));
    const p = plan({ from, target });
    assert.match(p.conflicts.join("\n"), /\.\.\/victim: not a path under \.claude/);
    assert.throws(() => apply(p), /sync refused/);
    assert.equal(read(root, "victim"), "secret");
  });

  it("refuses to write through a symlink", () => {
    const { from, target } = setup();
    put(from, "files/.claude/skills/x/SKILL.md", "x\n");
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(target, ".claude/skills"));
    assert.match(plan({ from, target }).conflicts.join(), /reached through a symlink/);
  });

  it("refuses a dangling symlink where a factory file, settings.json or the lock goes", () => {
    for (const path of [".claude/hooks/guard.mjs", ".claude/settings.json", LOCK]) {
      const { from, target } = setup();
      rmSync(join(target, path), { force: true });
      symlinkSync(join(root, "outside"), join(target, path));
      const p = plan({ from, target });
      assert.match(p.conflicts.join(), /reached through a symlink/, path);
      assert.throws(() => apply(p), /sync refused/);
      assert.equal(existsSync(join(root, "outside")), false, path);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("never writes or removes the project's own files, whatever the lock or factory says", () => {
    const { from, target } = setup();
    put(from, "files/.claude/factory.json", "{}");
    const hash = createHash("sha256").update(read(target, ".claude/settings.json")).digest("hex");
    put(
      target,
      LOCK,
      JSON.stringify({ files: { ".claude/settings.json": hash, ".claude/Settings.JSON": hash } }),
    );
    const conflicts = plan({ from, target }).conflicts.join("\n");
    assert.match(conflicts, /\.claude\/factory\.json: the project's own/);
    assert.match(conflicts, /\.claude\/settings\.json: the project's own/);
    assert.match(conflicts, /\.claude\/Settings\.JSON: the project's own/);
  });

  it("names a file whose JSON isn't the shape it expects", () => {
    const cases = [
      [LOCK, "null"],
      [LOCK, '{"files": []}'],
      [".claude/factory.json", '{"hooks": {"Stop": {}}}'],
      [".claude/settings.json", "[]"],
    ];
    for (const [path, text] of cases) {
      const { from, target } = setup();
      put(target, path, text);
      assert.throws(
        () => plan({ from, target }),
        new RegExp(`${path.replace(".", "\\.")} is not the shape`),
      );
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses hooks edited in settings.json since the last sync", () => {
    const { from, target } = setup();
    sync(from, target);
    const settings = json(target, ".claude/settings.json");
    settings.hooks.Stop = [{ hooks: [{ type: "command", command: "hand-added" }] }];
    put(target, ".claude/settings.json", JSON.stringify(settings));
    assert.match(plan({ from, target }).conflicts.join(), /hooks changed since the last sync/);
  });

  it("names the hooks a first sync drops", () => {
    const { from, target } = setup();
    const settings = json(target, ".claude/settings.json");
    settings.hooks = { Stop: [{ hooks: [{ type: "command", command: "hand-added" }] }] };
    put(target, ".claude/settings.json", JSON.stringify(settings));
    assert.deepEqual(plan({ from, target }).dropped, ["hand-added"]);
  });

  it("ignores key order in settings.json hooks", () => {
    const { from, target } = setup();
    sync(from, target);
    const settings = json(target, ".claude/settings.json");
    const [group] = settings.hooks.PreToolUse;
    settings.hooks.PreToolUse = [{ hooks: group.hooks, matcher: group.matcher }];
    put(target, ".claude/settings.json", JSON.stringify(settings));
    assert.deepEqual(drift(plan({ from, target })), []);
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
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [SYNC, ...args], { encoding: "utf8" });

  it("checks this repo's own files into a project: drift exits 1, a sync fixes it, then 0", () => {
    root = mkdtempSync(join(tmpdir(), "factory-cli-"));
    put(root, ".claude/settings.json", "{}");
    assert.equal(run("--target", root, "--check").status, 1);
    const synced = run("--target", root);
    assert.equal(synced.status, 0, synced.stderr);
    const [first] = Object.keys(json(root, LOCK).files);
    assert.ok(existsSync(join(root, first)));
    assert.equal(run("--target", root, "--check").status, 0);
  });

  it("exits 2 with usage when --target has no value", () => {
    for (const args of [["--target"], ["--target", "--check"], []]) {
      const r = run(...args);
      assert.equal(r.status, 2, args.join(" "));
      assert.match(r.stderr, /usage/);
    }
  });

  it("reports a conflict as drift under --check", () => {
    root = mkdtempSync(join(tmpdir(), "factory-cli-"));
    put(root, ".claude/hooks/owed.mts", "the project's own\n");
    assert.equal(run("--target", root, "--check").status, 1);
  });

  it("exits 2 naming a file that isn't JSON", () => {
    root = mkdtempSync(join(tmpdir(), "factory-cli-"));
    put(root, ".claude/settings.json", "{ not json");
    const r = run("--target", root);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /settings\.json is not valid JSON/);
  });

  it("exits 2 and writes nothing on a conflict", () => {
    root = mkdtempSync(join(tmpdir(), "factory-cli-"));
    put(root, ".claude/hooks/owed.mts", "the project's own\n");
    const r = run("--target", root);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /owed\.mts/);
    assert.equal(existsSync(join(root, LOCK)), false);
  });
});
