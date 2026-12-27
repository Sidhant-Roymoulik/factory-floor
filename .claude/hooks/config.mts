import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type StopCommand = { run: string[]; on: "code" | "project"; files?: boolean };
export type SetupStep = { unless: string; run: string; done: string };
export type AllowCommand = { pattern: string; reason: string };

export type Config = {
  project: string;
  repo: string;
  defaultBranch: string;
  policyDoc: string;
  captain?: { environment: string };
  owed: { lookReviewers: string[]; proofWidths: number[] };
  guard: { deployCommands: string[]; allowCommands: AllowCommand[]; checks: string[] };
  stop: { code: string; factoryOnly: string; commands: StopCommand[] };
  docs: { root: string; code: string };
  setup: { blankEnvKeys: string[]; steps: SetupStep[] };
  slug: string;
};

export const CONFIG_FILE = fileURLToPath(new URL("../factory.json", import.meta.url));

const REQUIRED = [
  ["project", "string"],
  ["repo", "string"],
  ["defaultBranch", "string"],
  ["policyDoc", "string"],
  ["owed.lookReviewers", "array"],
  ["owed.proofWidths", "array"],
  ["guard.deployCommands", "array"],
  ["guard.allowCommands", "array"],
  ["guard.checks", "array"],
  ["stop.code", "string"],
  ["stop.factoryOnly", "string"],
  ["stop.commands", "array"],
  ["docs.root", "string"],
  ["docs.code", "string"],
  ["setup.blankEnvKeys", "array"],
  ["setup.steps", "array"],
];

const at = (obj: unknown, path: string): unknown =>
  path.split(".").reduce<any>((o, k) => o?.[k], obj);
const kindOf = (v: unknown) => (Array.isArray(v) ? "array" : typeof v);

export const filled = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

function compiles(pattern: string) {
  try {
    return !new RegExp(pattern).test("");
  } catch {
    return false;
  }
}

const ITEMS: [string, string, (item: any, i: number, all: any[]) => boolean][] = [
  [
    "guard.deployCommands",
    "a program and a subcommand",
    (c: unknown) => filled(c) && /\S\s+\S/.test(c),
  ],
  [
    "guard.allowCommands",
    "a pattern that compiles and matches more than nothing, and a reason",
    (a: Partial<AllowCommand> | null) =>
      filled(a?.pattern) && compiles(a.pattern) && filled(a.reason),
  ],
  [
    "owed.proofWidths",
    "a width in pixels, listed once",
    (w: unknown, i, all) => Number.isInteger(w) && (w as number) > 0 && all.indexOf(w) === i,
  ],
  ["guard.checks", "a module path", filled],
  ["setup.blankEnvKeys", "a variable name", (k: unknown) => filled(k) && /^\w+$/.test(k)],
];

export function parseConfig(text: string): Config {
  const config = JSON.parse(text);
  const wrong = REQUIRED.filter(([path, kind]) => kindOf(at(config, path)) !== kind).map(
    ([path, kind]) => `${path} (${kind})`,
  );
  if (wrong.length) throw new Error(`factory.json lacks ${wrong.join(", ")}`);
  const bad = ITEMS.filter(([path, , ok]) => !(at(config, path) as unknown[]).every(ok)).map(
    ([path, want]) => `${path} (each needs ${want})`,
  );
  if (!config.guard.deployCommands.length) bad.unshift("guard.deployCommands (empty)");
  if (!config.owed.proofWidths.length) bad.unshift("owed.proofWidths (empty)");
  if ("captain" in config && !filled(config.captain?.environment)) {
    bad.unshift("captain.environment (a cloud environment's name, or leave out captain)");
  }
  if (bad.length) throw new Error(`factory.json has a bad ${bad.join(", ")}`);
  return { ...config, slug: config.project.toLowerCase() };
}

const cache = new Map<string, Config>();
export function loadConfig(file = CONFIG_FILE) {
  if (!cache.has(file)) cache.set(file, parseConfig(readFileSync(file, "utf8")));
  return cache.get(file)!;
}
