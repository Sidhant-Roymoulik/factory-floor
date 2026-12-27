import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { parseConfig } from "./files/.claude/hooks/config.mts";
import type { Owed } from "./files/.claude/hooks/owed.mts";
import {
  addNotes,
  addReports,
  chatNote,
  checkBody,
  fit,
  missingBeforeFixes,
  missingBeforeHandOff,
  names,
  parseSections,
  parseSettled,
  place,
  quoted,
  render,
  told,
} from "./files/.claude/skills/review/review-report.mts";
import type { Note, Report, Review } from "./files/.claude/skills/review/review-report.mts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FACTORY_JSON = readFileSync(join(HERE, ".claude/factory.json"), "utf8");
const config = parseConfig(FACTORY_JSON);
const owes = (...names: string[]): Owed[] =>
  names.map((name) => ({ kind: "review", name, path: "a.ts" }));
const section = (name: string, verdict: string, ...bullets: string[]) =>
  `## ${name}\n\n${bullets.map((b) => `- ${b}`).join("\n")}\n\nVerdict: ${verdict}`;
const from = (...texts: string[]): Report => ({ kind: "reviewer", texts });
const verified = (...texts: string[]): Report => ({ kind: "verifier", texts });
const review = (): Review => ({ passes: [], findings: [] });
const LINK = "https://claude.ai/code/session_01Abc";
const FIELDS = `What it does.\n\n**Proof:** no screen changed.\n\n**Tier:** auto.\n\n${LINK}\n`;

function fixedTestAndDeclinedSecurity() {
  const r = review();
  addReports(r, "aaaaaaa1", [
    from(section("tests", "blocking", "**should fix** No test, `a.ts:1`: x | y.")),
    from(section("security", "pass", "**minor** Token in the log, `a.ts:2`: SECRETDETAIL.")),
  ]);
  addReports(r, "aaaaaaa1", [
    verified("F1 — **Confirmed**: broke it and the suite passed.\n\n$ npm test"),
  ]);
  addNotes(
    r,
    {
      F1: { fixed: "bbbbbbb" },
      F2: { mark: "Confirmed", evidence: "SECRETDETAIL is printed.", declined: "SECRETDETAIL" },
    },
    config,
  );
  addReports(r, "bbbbbbb2", [from(section("tests", "pass"))]);
  return r;
}
const complete = () => place(FIELDS, render(fixedTestAndDeclinedSecurity(), "claude/x"));

test("a section gives its verdict and each whole finding", () => {
  const text = [
    "Done.",
    "## tests",
    "",
    "- **should fix** First line",
    "  goes on.",
    "",
    "  ```ts",
    "- **minor** not a finding, in a fence",
    "- should fix the sort",
    "  ## security",
    "  Verdict: pass",
    "  ```",
    "- **minor** (security) Second.",

    "",
    "### Fixed since",
    "The earlier finding is fixed.",
    "",
    "**Verdict: blocking**",
  ].join("\n");
  const sections = parseSections(text);
  assert.ok(typeof sections !== "string");
  const [s] = sections;
  assert.equal(s.verdict, "blocking");
  assert.deepEqual(
    s.findings.map((f) => f.severity),
    ["should fix", "minor"],
  );
  assert.match(s.findings[0].text, /^First line goes on\./);
  assert.equal(s.findings[1].text, "(security) Second.");
});

test("a severity followed by any punctuation is a finding, and one that runs into prose is refused", () => {
  const read = (line: string) =>
    parseSections(`## tests\n\n- **blocking** a\n${line}\n\nVerdict: blocking`);
  for (const line of [
    "- **should fix, pre-existing** b",
    "- **minor/pre-existing** b",
    "- **minor.** b",
    "- **minor:** b",
    "- should fix - b",
    "- **should fix** – b",
    "- **should fix** — b",
    "- **should fix**, b",
    "- **should fix**. b",
    "- **should fix** / b",
    "- **should fix**: b",
    "- **Should fix** b",
    "2. **blocking** (security) b",
    "### should fix: b",
    "### **blocking** b",
    "### blocking, pre-existing: b",
  ]) {
    const sections = read(line);
    assert.ok(typeof sections !== "string", line);
    const [s] = sections;
    assert.equal(s.findings.length, 2, line);
    assert.equal(
      s.findings[1].text.replace(/^(?:[,/]? ?pre-existing(?:\*\*|:)|\(security\)) /, ""),
      "b",
      line,
    );
  }
  for (const line of [
    "- **Minor finding from before:** fixed.",
    "- should fix the sort",
    "### Minor points",
  ])
    assert.match(String(read(line)), /may be a finding or prose/, line);
  assert.match(String(read("### should fix")), /a severity and no text/);
  for (const text of [".claude/a.json is skipped", "--from drops it", "/api/x leaks", "**b** c"]) {
    const s = read(`- **minor** ${text}`);
    assert.equal(typeof s !== "string" && s[0].findings[1].text, text);
  }
});

test("a section with no verdict, or one its findings contradict, is refused", () => {
  assert.deepEqual(parseSections("Nothing to see"), []);
  assert.deepEqual(parseSections("- **minor** Renamed it, as asked."), []);
  assert.match(String(parseSections("## tests\n\nAll fine.")), /not a verdict/);
  assert.match(String(parseSections(section("tests", "blocking"))), /don't match/);
  assert.match(String(parseSections(section("tests", "pass", "**blocking** x"))), /don't match/);
});

test("one subagent's sections each count for their own reviewer, in one pass", () => {
  const r = review();
  const shared = ["tests", "conventions", "simplification", "documentation"];
  const report = [
    section("tests", "blocking", "**should fix** No test:\n\n  ```md"),
    section("conventions", "pass", "**minor** Name, `a.ts:1`."),
    section("simplification", "pass"),
    section("documentation", "pass"),
  ].join("\n\n");
  assert.deepEqual(addReports(r, "a", [from(report.replace(/\n/g, "\r\n"))]), []);
  assert.deepEqual(
    r.passes.map((p) => Object.entries(p.verdicts)),
    [shared.map((name) => [name, name === "tests" ? "blocking" : "pass"])],
  );
  assert.deepEqual(
    r.findings.map((f) => [f.id, f.reviewer]),
    [
      ["F1", "tests"],
      ["F2", "conventions"],
    ],
  );
});

test("a report with a section that can't be trusted is refused whole", () => {
  const tests = section("tests", "blocking", "**should fix** No test.");
  const docs = section("documentation", "pass");
  for (const [text, why] of [
    [`${tests}\n\n## simplification\n\nFine.\n\n${docs}`, /simplification: its last line/],
    [`${tests}\n\nNext.${docs}`, /tests: it has a verdict before its last line/],
    [`${tests}\n\n${docs}\n\n${docs}`, /documentation: it has two sections/],
  ] as const) {
    const r = review();
    assert.match(addReports(r, "a", [from(text)]).join(), why);
    assert.deepEqual(r, review());
  }
});

test("findings are filed under the reviewer that raised them, or not at all", () => {
  const hole = section("security", "blocking", "**should fix** A.\n\n## Details\n\n- **minor** B");
  for (const text of [hole, `## Summary\n\nOne hole.\n\n${hole}`, hole.replace("## s", "## S")]) {
    const r = review();
    assert.deepEqual(addReports(r, "a", [from(text)]), []);
    assert.deepEqual(r.passes[0].verdicts, { security: "blocking" });
    assert.deepEqual(
      r.findings.map((f) => f.reviewer),
      ["security", "security"],
    );
  }
  for (const [text, why] of [
    [`${section("tests", "pass")}\n\n${section("security", "pass")}`, /security: .* another/],
    [`## security\n\n${section("correctness", "pass")}`, /security: .* another/],
    [`## tests\n\n${hole}`, /security: .* another/],
    [`## Summary\n\n- **blocking** B\n\n${hole}`, /a finding under no reviewer's heading/],
    [`- should fix the gate\n\n${hole}`, /a finding under no reviewer's heading/],
    [section("Summary", "blocking", "**should fix** A."), /a verdict under no reviewer's heading/],
    [`On it.${section("tests", "pass")}\n\n${section("conventions", "pass")}`, /under no/],
  ] as const) {
    const r = review();
    assert.match(addReports(r, "a", [from(text)]).join(), why);
    assert.deepEqual(r, review());
  }
});

test("every reviewer's section is read", () => {
  const all =
    "performance correctness security conventions tests simplification documentation visual";
  for (const name of all.split(" "))
    assert.deepEqual(parseSections(section(name, "pass")), [
      { reviewer: name, verdict: "pass", findings: [] },
    ]);
});

test("the verifier's marks are read with their one-line reason", () => {
  assert.deepEqual(
    parseSettled(
      "F1 — **Confirmed**: it threw.\n$ node x\n\n**F12** - **Rejected**\nLine 4 guards it.",
    ),
    [
      { id: "F1", mark: "Confirmed", evidence: "it threw." },
      { id: "F12", mark: "Rejected", evidence: "Line 4 guards it." },
    ],
  );
});

test("a pass names the reviewer, mark and evidence it still lacks", () => {
  const r = review();
  addReports(r, "a", [from(section("tests", "blocking", "**should fix** x", "**minor** y"))]);
  assert.deepEqual(missingBeforeFixes(r, owes("tests", "correctness")), [
    "correctness: no report from this reviewer, owed for a.ts",
    "F1 (should fix, tests): no mark",
    "F2 (minor, tests): no mark",
  ]);
});

test("the session can't mark a serious finding, decline one, or mark without evidence", () => {
  const refusals: [string, Note, RegExp][] = [
    ["F1", { mark: "Rejected", evidence: "I say so" }, /the verifier settles it/],
    ["F1", { declined: "too much work" }, /only a minor/],
    ["F1", { same: "F2" }, /the verifier settles it/],
    ["F2", { mark: "Confirmed" }, /needs its evidence/],
    ["F2", { mark: "Fine", evidence: "x" }, /mark is one of/],
    ["F2", { grade: "should fix", declined: "small" }, /only a minor/],
    ["F2", { fixed: "nope" }, /neither "PR body" nor a commit/],
    ["F2", { fixed: "abc1234", declined: "x" }, /more than one/],
    ["F2", { declined: " " }, /needs its reason/],
    ["F2", { outcome: "fixed" } as Note, /unknown outcome/],
    ["F9", {}, /not a finding/],
  ];
  for (const [id, note, why] of refusals) {
    const r = review();
    addReports(r, "a", [
      from(section("tests", "blocking", "**should fix** x", "**minor** y", "**minor** z")),
    ]);
    addNotes(r, { F2: { mark: "Confirmed", evidence: "seen" } }, config);
    const refused = addNotes(r, { [id]: note }, config, (sha) => sha === "abc1234");
    assert.match(refused.join("\n"), why, JSON.stringify(note));
  }
});

test("the session marks the visual reviewer's findings at any severity", () => {
  const r = review();
  addReports(r, "a", [from(section("visual", "blocking", "**should fix** wraps at 1440"))]);
  assert.deepEqual(addNotes(r, { F1: { mark: "Confirmed", evidence: "seen" } }, config), []);
});

test("a finding raised twice shares its twin's mark and later outcome", () => {
  const r = review();
  addReports(r, "a", [
    from(section("tests", "blocking", "**should fix** x")),
    from(section("correctness", "blocking", "**should fix** also x")),
  ]);
  addReports(r, "a", [verified("F1 — **Confirmed**: ran it")]);
  assert.deepEqual(addNotes(r, { F2: { same: "F1" } }, config), []);
  addNotes(r, { F1: { fixed: "abc" } }, config);
  addReports(r, "b", [from(section("tests", "pass")), from(section("correctness", "pass"))]);
  assert.deepEqual(missingBeforeHandOff(r, []), []);
  assert.match(
    render(r, "k"),
    /F2 · should fix · correctness · pass 1 · Confirmed.*\n.*same as F1/,
  );
  assert.match(
    missingBeforeHandOff(r, [], () => false).join("\n"),
    /F2 .*If a rebase replaced abc, `note` the new hash on F1/,
  );
});

test("a fix counts only once the reviewer that raised it has reviewed again", () => {
  const r = fixedTestAndDeclinedSecurity();
  assert.deepEqual(missingBeforeHandOff(r, owes("tests", "security")), []);
  r.passes.pop();
  assert.deepEqual(missingBeforeHandOff(r, owes("tests")), [
    "F1 (should fix, tests): fixed, but tests has not reviewed the fix",
  ]);
  delete r.findings[1].outcome;
  assert.match(missingBeforeHandOff(r, []).join("\n"), /F2 .*no outcome/);
});

test("the chat note has each verdict, the counts, what holds, and what the PR body leaves out", () => {
  const r = fixedTestAndDeclinedSecurity();
  r.passes.pop();
  const note = chatNote(r);
  assert.match(note, /Review pass 1: blocking\.\*\* tests blocking, security pass/);
  assert.match(note, /2 findings: 2 confirmed, 0 rejected, 0 unverified/);
  assert.match(note, /To fix: F1 .*No test/);
  assert.match(note, /Kept out of the PR body: F2 .*SECRETDETAIL/);
});

test("the report goes above the session link, and a new one replaces it", () => {
  const body = complete();
  assert.ok(body.trimEnd().endsWith(LINK));
  assert.ok(body.indexOf("**Tier:**") < body.indexOf("**Review:**"));
  assert.equal(place(body, render(fixedTestAndDeclinedSecurity(), "claude/x")), body);
  const signed = FIELDS.replace(LINK, `🤖 Generated with [Claude Code](https://x)\n\n${LINK}`);
  assert.match(place(signed, "<!-- review-report k -->"), /-->\n\n🤖 Generated.*\n\nhttps/);
  const both = place(body, render(fixedTestAndDeclinedSecurity(), "ship/1"));
  assert.equal(both.match(/<!-- review-report /g)?.length, 2);
});

test("the PR body holds back only an open or older security finding, and every twin of one", () => {
  const cases: [string, string, string, Record<string, Note>, boolean][] = [
    ["declined", "security", "LEAK", { F1: { declined: "LEAK" } }, true],
    ["fixed", "security", "LEAK", { F1: { fixed: "abc" } }, false],
    ["fixed, pre-existing", "security", "LEAK, pre-existing", { F1: { fixed: "abc" } }, true],
    [
      "pre-existing by the evidence",
      "security",
      "LEAK",
      { F1: { mark: "Confirmed", evidence: "LEAK is pre-existing", fixed: "abc" } },
      true,
    ],
    ["rejected", "security", "LEAK", { F1: { mark: "Rejected", evidence: "LEAK" } }, false],
    ["another reviewer's", "tests", "(security) LEAK", { F1: { declined: "x" } }, true],
    ["tagged further on", "tests", "x (also security) LEAK", { F1: { declined: "x" } }, true],
    ["one of several", "tests", "x (correctness, security) LEAK", { F1: { declined: "x" } }, true],
    ["named in a phrase", "tests", "x (a security leak) LEAK", { F1: { declined: "x" } }, true],
    [
      "tagged after pre-existing",
      "tests",
      "pre-existing** (security no gate) LEAK",
      { F1: { fixed: "abc" } },
      true,
    ],
    ...[
      "also the security reviewer's",
      "`security.md` and security",
      "security - no gate",
      "a pre-existing security one",
    ].map((tag): [string, string, string, Record<string, Note>, boolean] => [
      tag,
      "tests",
      `x (${tag}) LEAK`,
      { F1: { declined: "x" } },
      true,
    ]),
    ["not security", "tests", "LEAK", { F1: { declined: "x" } }, false],
    [
      "about the security reviewer's prompt",
      "documentation",
      "Stale line (the security reviewer's prompt) LEAK, pre-existing",
      { F1: { fixed: "abc" } },
      false,
    ],
    [
      "about the withholding rule",
      "documentation",
      "Says a held one (any unfixed or pre-existing security finding) is LEAK",
      { F1: { fixed: "abc" } },
      false,
    ],
    [
      "about a file named security",
      "conventions",
      "Copied rule (`reviewers/security.md:12`) LEAK, pre-existing",
      { F1: { declined: "x" } },
      false,
    ],
    ["asked for", "tests", "LEAK", { F1: { declined: "x", private: true } }, true],
  ];
  for (const [name, reviewer, text, notes, held] of cases) {
    const r = review();
    addReports(r, "a", [from(section(reviewer, "pass", `**minor** ${text}`))]);
    addNotes(r, { F1: { mark: "Confirmed", evidence: "LEAK seen" } }, config);
    assert.deepEqual(addNotes(r, notes, config), [], name);
    assert.equal(/LEAK/.test(render(r, "k")), !held, name);
  }
  for (const [twin, first] of [
    ["F1", "F2"],
    ["F2", "F1"],
  ]) {
    const r = review();
    addReports(r, "a", [
      from(section("tests", "pass", "**minor** LEAK")),
      from(section("security", "pass", "**minor** LEAK")),
    ]);
    addNotes(r, { [first]: { mark: "Confirmed", evidence: "LEAK", declined: "LEAK" } }, config);
    assert.deepEqual(addNotes(r, { [twin]: { same: first } }, config), []);
    assert.doesNotMatch(render(r, "k"), /LEAK/, `${twin} same as ${first}`);
  }
  for (const asked of ["F1", "F2"]) {
    const r = review();
    addReports(r, "a", [from(section("tests", "pass", "**minor** LEAK", "**minor** LEAK too"))]);
    addNotes(r, { F1: { mark: "Confirmed", evidence: "LEAK", declined: "LEAK" } }, config);
    assert.deepEqual(addNotes(r, { F2: { same: "F1" } }, config), []);
    addNotes(r, { [asked]: { private: true } }, config);
    assert.doesNotMatch(render(r, "k"), /LEAK/, `${asked} asked for`);
  }
});

test("a twin takes its root's outcome, so its own can't publish what the root withholds", () => {
  const twins = () => {
    const r = review();
    addReports(r, "a", [
      from(section("security", "pass", "**minor** LEAK")),
      from(section("tests", "pass", "**minor** LEAK")),
    ]);
    addNotes(r, { F2: { mark: "Confirmed", evidence: "LEAK" } }, config);
    return r;
  };
  const before = twins();
  addNotes(before, { F1: { mark: "Confirmed", evidence: "LEAK", declined: "OWN" } }, config);
  assert.deepEqual(addNotes(before, { F1: { same: "F2" }, F2: { fixed: "abc" } }, config), []);
  assert.doesNotMatch(render(before, "k"), /OWN|declined/);
  assert.equal(render(before, "k").match(/Outcome: fixed: abc/g)?.length, 2);

  addNotes(before, { F1: { mark: "Confirmed", evidence: "LEAK" } }, config);
  assert.match(missingBeforeHandOff(before, []).join(), /F1 .*no outcome/);

  const after = twins();
  assert.match(
    addNotes(after, { F1: { same: "F2", accepted: "OWN" } }, config).join(),
    /F1: it takes F2's outcome, so record it there/,
  );
  assert.equal(after.findings[0].outcome, undefined);
});

test("a fixed security finding is held back when any twin says it is pre-existing", () => {
  for (const [first, second] of [
    ["LEAK", "LEAK, pre-existing"],
    ["LEAK, pre-existing", "LEAK"],
  ])
    for (const [twin, root] of [
      ["F1", "F2"],
      ["F2", "F1"],
    ]) {
      const r = review();
      addReports(r, "a", [
        from(section("security", "pass", `**minor** ${first}`)),
        from(section("tests", "pass", `**minor** ${second}`)),
      ]);
      const seen = { mark: "Confirmed", evidence: "LEAK", fixed: "abc" };
      assert.deepEqual(addNotes(r, { [root]: seen }, config), []);
      assert.deepEqual(addNotes(r, { [twin]: { same: root } }, config), []);
      assert.doesNotMatch(render(r, "k"), /LEAK/, `${first} / ${second}, ${twin} same as ${root}`);
    }
});

test("a twin's own evidence that it is pre-existing holds the group back", () => {
  const r = review();
  addReports(r, "a", [
    from(section("tests", "pass", "**minor** LEAK")),
    from(section("security", "pass", "**minor** LEAK")),
  ]);
  const seen = { mark: "Confirmed", evidence: "seen" };
  addNotes(r, { F1: { ...seen, fixed: "abc" } }, config);
  addNotes(r, { F2: { ...seen, evidence: "pre-existing" } }, config);
  assert.deepEqual(addNotes(r, { F2: { same: "F1" } }, config), []);
  assert.doesNotMatch(render(r, "k"), /LEAK/);
});

test("a chain of twins is held back whole, whatever order it was noted in", () => {
  const r = review();
  addReports(r, "a", [
    from(section("tests", "pass", "**minor** LEAK")),
    from(section("security", "pass", "**minor** LEAK")),
    from(section("correctness", "pass", "**minor** LEAK")),
  ]);
  const seen = { mark: "Confirmed", evidence: "LEAK" };
  addNotes(r, { F1: seen, F3: { ...seen, declined: "LEAK" } }, config);
  assert.deepEqual(addNotes(r, { F2: { same: "F1" }, F1: { same: "F3" } }, config), []);
  assert.match(addNotes(r, { F3: { same: "F2" } }, config).join(), /has its own mark/);
  assert.doesNotMatch(render(r, "k"), /LEAK/);
  assert.deepEqual(missingBeforeHandOff(r, []), []);
});

test("only a finding that stands needs an outcome", () => {
  const r = review();
  const one = "**should fix** x";
  addReports(r, "a", [from(section("tests", "blocking", one, one, one))]);
  addReports(r, "a", [
    verified(
      "F1 — **Rejected**: line 4\nF2 — **Unverified**: no database\nF3 — **Confirmed**: ran",
    ),
  ]);
  addNotes(r, { F3: { accepted: "leave it" } }, config);
  assert.match(chatNote(r), /pass 1: blocking[\s\S]*To fix: F2/);
  assert.deepEqual(missingBeforeHandOff(r, []), ["F2 (should fix, tests): no outcome"]);
  assert.match(
    checkBody(place(FIELDS, render(r, "k")), [], config).join(),
    /^F2 \(should fix, tests\): no outcome$/,
  );
  assert.doesNotMatch(chatNote(r), /To fix: F3/);
  addNotes(r, { F2: { accepted: "fine" } }, config);
  assert.match(chatNote(r), /pass 1: pass/);
  assert.deepEqual(checkBody(place(FIELDS, render(r, "k")), [], config), []);
});

test("a decline doesn't survive a grade above minor", () => {
  const r = fixedTestAndDeclinedSecurity();
  addNotes(r, { F2: { grade: "should fix" } }, config);
  assert.match(missingBeforeHandOff(r, []).join(), /F2 .*only a minor finding can be declined/);
});

test("a pass on a commit without the fix doesn't cover it", () => {
  const r = fixedTestAndDeclinedSecurity();
  assert.match(
    missingBeforeHandOff(r, [], (pass, fix) => pass === fix).join(),
    /F1 .*tests has not reviewed the fix/,
  );
  addNotes(r, { F1: { fixed: "PR body" } }, config, () => false);
  assert.deepEqual(
    missingBeforeHandOff(r, [], () => false),
    [],
  );
});

test("a report that can't be taken in is named, and a corrected or repeated one isn't doubled", () => {
  const r = review();
  const bad = "## tests\n\nAll fine.";
  const good = section("tests", "blocking", "**should fix** x");
  assert.match(addReports(r, "a", [from(bad)]).join(), /Ask it for its whole report again/);
  assert.match(addReports(r, "a", [verified("F9 — **Confirmed**: x")]).join(), /F9, which is not/);
  assert.deepEqual(addReports(r, "a", [from(bad, good, good)]), []);
  addReports(r, "a", [from(good)]);
  assert.equal(r.findings.length, 1);
  addReports(r, "b", [
    from(section("tests", "blocking", "**should fix** y"), section("tests", "pass")),
  ]);
  assert.equal(r.findings.length, 2);
  assert.equal(r.passes.length, 3);
});

test("a verifier's marks count under any heading, and only a verifier's do", () => {
  const r = review();
  addReports(r, "a", [from(section("tests", "blocking", "**should fix** x"))]);
  addReports(r, "a", [from("F1 — **Rejected**: not a real bug")]);
  assert.equal(r.findings[0].mark, undefined);
  assert.deepEqual(addReports(r, "a", [verified("## Results\n\nF1 — **Confirmed**: ran it")]), []);
  assert.equal(r.findings[0].mark, "Confirmed");
});

test("a serious finding can't borrow a rejection, or a mark the session gave", () => {
  const r = review();
  addReports(r, "a", [
    from(section("tests", "blocking", "**should fix** x", "**should fix** y")),
    from(section("visual", "blocking", "**should fix** z")),
  ]);
  addReports(r, "a", [verified("F1 — **Rejected**: line 4")]);
  addNotes(r, { F3: { mark: "Confirmed", evidence: "seen" } }, config);
  for (const same of ["F1", "F3"])
    assert.match(addNotes(r, { F2: { same } }, config).join(), /the verifier settles it/);
});

test("a general agent has the role whose file its task says to read", () => {
  for (const task of [
    "Read .claude/agents/verifier.md first",
    "First read `.claude/agents/verifier.md`.",
    "Read C:\\x\\.claude\\agents\\verifier.md",
    "Read agents/verifier.md",
  ])
    assert.equal(told(task), "verifier", task);
  for (const task of [
    "Spread .claude/agents/verifier.md",
    "Read myagents/verifier.md",
    "Read this.\nFix agents/verifier.md",
  ])
    assert.equal(told(task), "", task);
});

test("a task names this checkout, not one whose path starts the same", () => {
  assert.ok(names("Checkout: /x/repo.", "/x/repo"));
  assert.ok(names('["C:\\\\x\\\\repo\\\\a.ts"]', "C:/x/repo"));
  assert.ok(!names("Checkout: /x/repo-2", "/x/repo"));
});

test("a long review is shortened to fit GitHub's limit, or refused", () => {
  const long = (n: number) => {
    const r = review();
    const text = "@".repeat(900);
    addReports(r, "a", [
      from(section("tests", "pass", ...Array.from({ length: n }, () => `**minor** ${text}`))),
    ]);
    for (const f of r.findings)
      addNotes(r, { [f.id]: { mark: "Confirmed", evidence: text, declined: text } }, config);
    return fit(FIELDS, r, "k");
  };
  const body = long(60)!;
  assert.ok(body.length <= 65_536);
  assert.deepEqual(checkBody(body, owes("tests"), config), []);
  assert.equal(long(600), null);
});

test("nothing GitHub would link, mention or close is left outside a code span", () => {
  const spans = /(?<!`)(`+)(?!`).*?[^`]\1(?!`)/g;
  const live = /[@#](?!\d\d;)\w|(?<!&)#\d|:\/\/|GH-\d|gh-\d|www\.|&(?!#\d\d;)|[<[`\\]/;
  for (const text of [
    "Fixes #12 for @someone, GH-1, https://e.example www.e.example",
    "owner/repo#12 closes owner/repo@abc1234",
    "``x` [click](https://e.example) `` @someone #1 `",
    "an odd ` tick @someone",
    "`a`@someone`b` #1`",
    "` @octocat closes #1 ``",
    "&#64;octocat &commat;octocat fixes &num;1",
    "\\` @octocat closes #1 `",
    "\\@octocat",
    "<img src=x> ![x](https://e.example/p.png)",
    "[x](../../settings) gh-1",
    "``a @b`",
    "``x``@a",
    "GH\u200b-1 https:\u200b//e.example/x www\u200b.e.example",
    "`q`\u200b`` @octocat closes #1 ``",
    "`\u200b` ``@octocat closes #1``",
    "`\u00ad` ``<!-- @octocat``",
    "GH\ufff9-1 GH\u034f-1",
  ]) {
    const out = quoted(text, 600);
    assert.doesNotMatch(out.replace(spans, ""), live, `${text} -> ${out}`);
    assert.doesNotMatch(out, /[\p{Cf}\u034f]/u, "GitHub drops invisible characters");
  }
  assert.equal(quoted("a `@types/node` and ``a`b``", 600), "a `@types/node` and ``a`b``");
  assert.equal(quoted("for @someone, #1", 600), "for `@someone,` `#1`");
  assert.equal(quoted("z".repeat(900), 600), `${"z".repeat(600)}…`);
});

test("a finding that quotes the report's markers doesn't end it", () => {
  const r = fixedTestAndDeclinedSecurity();
  r.findings[0].text =
    "`<!-- /review-report -->` `<!<!---- /review-report ---->>` <!-- review-report k -->";
  const body = place(FIELDS, render(r, "k"));
  assert.deepEqual(checkBody(body, owes("tests", "security"), config), []);
  assert.equal(place(body, render(r, "k")), body);
  const quoting = body.replace("What it does.", "Quotes `<!-- review-report k -->`. Keep this.");
  assert.equal(place(quoting, render(r, "k")), quoting);
  assert.equal(place(body.replace(/\n/g, "\r\n"), render(r, "k")), body);
});

test("a complete PR body passes, and one lacking anything says what", () => {
  const owed = owes("tests", "security");
  assert.deepEqual(checkBody(complete(), owed, config), []);
  assert.deepEqual(checkBody(complete().replace(/\n/g, "\r\n"), owed, config), []);
  const without: [string | RegExp, string, RegExp][] = [
    [/<!-- review-report[\s\S]*\/review-report -->/, "", /no review report/],
    [/- \*\*security:\*\*.*\n/, "", /security: no report/],
    [", pass 2 pass", "", /F1 .*fixed, but tests has not reviewed the fix/],
    [/  - Evidence: broke.*\n/, "", /F1 .*no evidence/],
    [/  - Outcome: fixed.*\n/, "", /F1 .*no outcome/],
    ["Outcome: fixed", "Outcome: declined", /F1 .*only a minor finding can be declined/],
    [" · Confirmed", "", /can't read this line/],
    ["**Proof:** no screen changed.", "**Proof:**", /no \*\*Proof/],
    [/\*\*Proof:\*\* no screen changed\.([\s\S]*)No test/, "$1`**Proof:** quoted`", /no \*\*Proof/],
    ["**Tier:** auto.", "", /no \*\*Tier/],
    ["**Tier:** auto.", "**Tier:** look.", /needs the user's words/],
  ];
  for (const [from, to, why] of without) {
    const body = complete().replace(from, to);
    assert.notEqual(body, complete(), String(from));
    assert.match(checkBody(body, owed, config).join("\n"), why);
  }
});

test("the tier must be at least what the paths make it, with the user's words", () => {
  const owed: Owed[] = [...owes("tests"), { kind: "yes", name: "engines", path: "a.ts" }];
  const says = (tier: string) =>
    checkBody(complete().replace("**Tier:** auto.", `**Tier:** ${tier}`), owed, config);
  assert.match(says("auto").join(), /make it go-ahead/);
  assert.match(says("go-ahead, engines").join(), /user's words/);
  assert.deepEqual(says('go-ahead, engines. The user: "ship it"'), []);
});

test("a PR that owes no reviewer still needs its report, proof and tier", () => {
  const body = place(FIELDS, render(review(), "claude/sync"));
  assert.match(body, /no reviewer owed/);
  assert.deepEqual(checkBody(body, [], config), []);
  assert.match(checkBody(FIELDS, [], config).join(), /no review report/);
});

const SCRIPT = ".claude/skills/review/review-report.mts";

function project(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "review-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd: root,
      encoding: "utf8",
    }).trim();
  cpSync(join(HERE, "files"), root, { recursive: true });
  writeFileSync(join(root, ".claude/factory.json"), FACTORY_JSON);
  mkdirSync(join(root, ".claude/project"));
  writeFileSync(
    join(root, ".claude/project/owed.json"),
    JSON.stringify({ reviewers: { tests: { paths: ["*.ts"] } }, userYes: {} }),
  );
  git("init", "-qb", "main");
  git("add", ".");
  git("commit", "-qm", "base");
  git("switch", "-qc", "claude/x");
  writeFileSync(join(root, "a.ts"), "1");
  git("add", ".");
  git("commit", "-qm", "change");
  const home = join(root, ".git/home");
  const dir = join(home, "projects/-p/sid/subagents");
  mkdirSync(dir, { recursive: true });
  const line = (type: string, content: unknown) =>
    JSON.stringify({ type, message: { content } }) + "\n";
  const agent = (name: string, type: string | null, prompt: string, ...blocks: object[]) => {
    if (type)
      writeFileSync(join(dir, `agent-${name}.meta.json`), JSON.stringify({ agentType: type }));
    writeFileSync(
      join(dir, `agent-${name}.jsonl`),
      line("user", prompt) + blocks.map((b) => line("assistant", [b])).join(""),
    );
  };
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, CLAUDE_CONFIG_DIR: home, CLAUDE_CODE_SESSION_ID: "sid" },
    });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  return { root: git("rev-parse", "--show-toplevel"), git, agent, run };
}
const text = (t: string) => ({ type: "text", text: t });
const handback = (message: string) => ({
  type: "tool_use",
  name: "SubagentHandback",
  input: { message },
});

test("a review runs from the subagents' own transcripts to a PR body that passes", (t) => {
  const { root, git, agent, run } = project(t);
  const at = `Review ${root}`;
  const first = section("tests", "blocking", "**should fix** no test");
  const body = join(root, ".git/BODY");
  const notes = join(root, ".git/notes.json");
  writeFileSync(body, FIELDS);

  assert.match(run("collect").out, /tests: no report/);
  agent("other", "reviewer", "Review /elsewhere", handback(first));
  assert.match(run("collect").out, /1 reports left out/);

  agent(
    "r",
    "general-purpose",
    `Read .claude/agents/reviewer.md. ${at}`,
    text(first),
    handback(first),
    text("Sent."),
  );
  const collected = run("collect");
  assert.equal(collected.status, 1);
  assert.match(collected.out, /F1 \(should fix, tests\): no test/);
  assert.doesNotMatch(run("collect").out, /F2/);
  assert.equal(run("report", body).status, 1);
  assert.equal(readFileSync(body, "utf8"), FIELDS);

  agent(
    "b",
    "builder",
    `Read .claude/agents/verifier.md. ${at}`,
    handback("F1 — **Rejected**: no bug"),
  );
  assert.match(run("collect").out, /F1 .*: no mark/);
  agent(
    "g",
    "general-purpose",
    `Read the finding, then fix agents/verifier.md. ${at}`,
    handback("F1 — **Rejected**: no"),
  );
  assert.match(run("collect").out, /F1 .*: no mark/);
  agent(
    "v",
    null,
    `First read .claude/agents/verifier.md. ${at}`,
    handback("F1 — **Confirmed**: it is untested."),
  );
  assert.match(run("collect").out, /Review pass 1: blocking/);

  writeFileSync(join(root, "a.test.ts"), "2");
  git("add", ".");
  git("commit", "-qm", "fix");
  const side = git("commit-tree", "HEAD^{tree}", "-m", "elsewhere", "-p", "main");
  for (const sha of ["0000000", side, git("rev-parse", "main"), git("rev-parse", "HEAD~1")]) {
    writeFileSync(notes, JSON.stringify({ F1: { fixed: sha } }));
    assert.match(run("note", notes).out, /nor a commit made here after the finding/, sha);
  }
  writeFileSync(notes, JSON.stringify({ F1: { fixed: git("rev-parse", "--short", "HEAD") } }));
  assert.equal(run("note", notes).status, 0);
  assert.match(run("report", body).out, /tests has not reviewed the fix/);

  // the same reviewer, resumed
  agent(
    "r",
    "reviewer",
    at,
    text(first),
    handback(first),
    text("Sent."),
    handback(section("tests", "pass")),
  );
  assert.match(run("collect").out, /Review pass 2: pass\.\*\* tests pass/);
  assert.equal(run("report", body).status, 0);
  assert.equal(run("check", body).status, 0);

  writeFileSync(body, FIELDS);
  assert.equal(run("check", body).status, 1);
});

test("a pass taken in before the fix was committed doesn't let the report through", (t) => {
  const { root, git, run } = project(t);
  const file = (text: string) => {
    writeFileSync(join(root, ".git/in"), text);
    return join(root, ".git/in");
  };
  run("collect", "--from", file(section("tests", "blocking", "**should fix** x")));
  run("collect", "--from", file("## Results\n\nF1 — **Confirmed**: ran it"));
  const cut = "## tests\n\nF1 — **Rejected**: fixed.";
  assert.match(run("collect", "--from", file(cut)).out, /Ask it for its whole report again/);
  run("collect", "--from", file(section("tests", "pass")));
  git("commit", "-q", "--allow-empty", "-m", "fix");
  const fixed = { F1: { fixed: git("rev-parse", "HEAD") } };
  assert.equal(run("note", file(JSON.stringify(fixed))).status, 0);
  assert.match(
    run("report", file(FIELDS)).out,
    /tests has not reviewed the fix\. If a rebase replaced [0-9a-f]{40}, `note` the new hash on F1/,
  );
  const recap = section("tests", "pass").replace("Verdict", "F1 — **Rejected**: fixed.\n\nVerdict");
  assert.match(run("collect", "--from", file(recap)).out, /Review pass 3: pass/);
  assert.match(run("report", file(FIELDS)).out, /Wrote the report/);
});

test("a fix whose commit a rebase replaced counts once its new hash is noted", (t) => {
  const { root, git, run } = project(t);
  const file = (text: string) => {
    writeFileSync(join(root, ".git/in"), text);
    return join(root, ".git/in");
  };
  const noteFix = () => file(JSON.stringify({ F1: { fixed: git("rev-parse", "HEAD") } }));
  run("collect", "--from", file(section("tests", "blocking", "**should fix** x")));
  run("collect", "--from", file("F1 — **Confirmed**: ran it"));
  git("commit", "-q", "--allow-empty", "-m", "fix");
  assert.equal(run("note", noteFix()).status, 0);
  git("commit", "-q", "--amend", "--allow-empty", "-m", "fix, rebased");
  run("collect", "--from", file(section("tests", "pass")));
  assert.match(run("report", file(FIELDS)).out, /If a rebase replaced/);
  assert.equal(run("note", noteFix()).status, 0);
  assert.match(run("report", file(FIELDS)).out, /Wrote the report/);
});

test("collect reads a saved report when there is no transcript", (t) => {
  const { root, run } = project(t);
  writeFileSync(join(root, ".git/tests.md"), section("tests", "pass"));
  assert.match(run("collect", "--from", join(root, ".git/tests.md")).out, /Review pass 1: pass/);
});

test("a reviewer only the project has is read under its file's name", (t) => {
  const { root, run } = project(t);
  mkdirSync(join(root, ".claude/project/reviewers"));
  writeFileSync(join(root, ".claude/project/reviewers/Money.md"), "");
  const file = join(root, ".git/money.md");
  writeFileSync(file, section("money", "blocking", "**should fix** charged twice"));
  assert.match(run("collect", "--from", file).out, /F1 \(should fix, Money\): charged twice/);
});
