import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const CONFIG_FILE = fileURLToPath(new URL("../factory.json", import.meta.url));

const REQUIRED = [
  ["project", "string"],
  ["repo", "string"],
  ["defaultBranch", "string"],
  ["policyDoc", "string"],
  ["owed.lookReviewers", "array"],
  ["owed.proofWidths.phone", "number"],
  ["owed.proofWidths.desktop", "number"],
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

const at = (obj, path) => path.split(".").reduce((o, k) => o?.[k], obj);
const kindOf = (v) => (Array.isArray(v) ? "array" : typeof v);

const filled = (v) => typeof v === "string" && v.trim() !== "";

function compiles(pattern) {
  try {
    return !new RegExp(pattern).test("");
  } catch {
    return false;
  }
}

const ITEMS = [
  ["guard.deployCommands", "a program and a subcommand", (c) => filled(c) && /\S\s+\S/.test(c)],
  [
    "guard.allowCommands",
    "a pattern that compiles and matches more than nothing, and a reason",
    (a) => filled(a?.pattern) && compiles(a.pattern) && filled(a.reason),
  ],
  ["guard.checks", "a module path", filled],
  ["setup.blankEnvKeys", "a variable name", (k) => filled(k) && /^\w+$/.test(k)],
];

export function parseConfig(text) {
  const config = JSON.parse(text);
  const wrong = REQUIRED.filter(([path, kind]) => kindOf(at(config, path)) !== kind).map(
    ([path, kind]) => `${path} (${kind})`,
  );
  if (wrong.length) throw new Error(`factory.json lacks ${wrong.join(", ")}`);
  const bad = ITEMS.filter(([path, , ok]) => !at(config, path).every(ok)).map(
    ([path, want]) => `${path} (each needs ${want})`,
  );
  if (!config.guard.deployCommands.length) bad.unshift("guard.deployCommands (empty)");
  if ("captain" in config && !filled(config.captain?.environment)) {
    bad.unshift("captain.environment (a cloud environment's name, or leave out captain)");
  }
  if (bad.length) throw new Error(`factory.json has a bad ${bad.join(", ")}`);
  return { ...config, slug: config.project.toLowerCase() };
}

const cache = new Map();
export function loadConfig(file = CONFIG_FILE) {
  if (!cache.has(file)) cache.set(file, parseConfig(readFileSync(file, "utf8")));
  return cache.get(file);
}
