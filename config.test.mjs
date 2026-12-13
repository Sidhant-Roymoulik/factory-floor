import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { parseConfig } from "./files/.claude/hooks/config.mjs";

const SELF = JSON.parse(readFileSync(new URL(".claude/factory.json", import.meta.url), "utf8"));
const parse = (config) => parseConfig(JSON.stringify(config));

test("factory-floor's own config parses, with no captain", () => {
  assert.equal("captain" in SELF, false);
  assert.equal(parse(SELF).slug, "factory-floor");
});

test("a captain, when given, names its cloud environment", () => {
  assert.equal(parse({ ...SELF, captain: { environment: "Rally" } }).captain.environment, "Rally");
  for (const captain of [{}, { environment: "" }, null]) {
    assert.throws(() => parse({ ...SELF, captain }), /captain\.environment/);
  }
});
