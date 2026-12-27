import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { filled, loadConfig } from "../../hooks/config.mts";
import type { Config } from "../../hooks/config.mts";
import { git, gitDirOf, owedAt, tier, TIERS } from "../../hooks/owed.mts";
import type { Owed } from "../../hooks/owed.mts";

const SEVERITIES = ["minor", "should fix", "blocking"] as const;
const MARKS = ["Confirmed", "Rejected", "Unverified"] as const;
const OUTCOMES = ["fixed", "declined", "accepted"] as const;
type Severity = (typeof SEVERITIES)[number];
type Mark = (typeof MARKS)[number];
type Outcome = (typeof OUTCOMES)[number];
type Verdict = "blocking" | "pass";
type Kind = "reviewer" | "verifier";

export type Finding = {
  id: string;
  pass: number;
  reviewer: string;
  severity: Severity;
  text: string;
  mark?: Mark;
  evidence?: string;
  by?: "verifier" | "session";
  grade?: Severity;
  outcome?: { kind: Outcome; note: string };
  same?: string;
  private?: boolean;
};
export type Pass = { commit: string; verdicts: Record<string, Verdict> };
export type Review = { passes: Pass[]; findings: Finding[] };
export type Section = {
  reviewer: string;
  verdict: Verdict;
  findings: { severity: Severity; text: string }[];
};
export type Settled = { id: string; mark: Mark; evidence: string };
export type Report = { kind: Kind; texts: string[] };
type Said = Report & { file: string; prompt: string };
type Store = { read: Record<string, number>; reviews: Record<string, Review> };

const serious = (s: Severity = "minor") => s !== "minor";
const open = (f: Finding) => f.mark === "Confirmed" || f.mark === "Unverified";
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const isOneOf = <T extends string>(all: readonly T[], v: unknown): v is T => all.includes(v as T);

const REVIEWERS = ["reviewers", "../../project/reviewers"]
  .map((dir) => fileURLToPath(new URL(dir, import.meta.url)))
  .flatMap((dir) => (existsSync(dir) ? readdirSync(dir) : []))
  .map((file) => file.replace(/\.md$/, ""))
  .filter((name) => name !== "common");
const SHARED = ["tests", "conventions", "simplification", "documentation"];
const SECTION = /^## ([\w-]+)[ \t]*$/;
const GRADED = `^(?:[-*]|\\d+\\.|#{3,})\\s+\\**(${SEVERITIES.join("|")})`;
const FINDING = new RegExp(
  `${GRADED}(?!\\w|\\s+\\w)[:.,]?\\**(?:\\s*[:,./—–-]+(?=\\s|$))?\\s*`,
  "i",
);
const UNCLEAR = new RegExp(`${GRADED}\\s+\\w`, "i");
const SETTLED = new RegExp(
  `^[-*#\\s]*\\**(F\\d+)\\b\\**\\s*(?:—|–|-|:)+\\s*\\*\\*(${MARKS.join("|")}):?\\*\\*[\\s:.,—–-]*`,
);
const VERDICT = /^\W*Verdict:\W*(blocking|pass)\W*$/i;

const givesVerdict = (line: string) => /^\S/.test(line) && VERDICT.test(line);

export function parseSections(text: string): Section[] | string {
  const before: string[] = [];
  const parts: { reviewer: string; lines: string[] }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const heading = line.match(SECTION)?.[1].toLowerCase();
    const name = heading && REVIEWERS.find((r) => r.toLowerCase() === heading);
    if (name) parts.push({ reviewer: name, lines: [] });
    else (parts.at(-1)?.lines ?? before).push(line);
  }
  if (before.some(givesVerdict)) return "A report has a verdict under no reviewer's heading";
  if (parts.length && before.some((line) => FINDING.test(line) || UNCLEAR.test(line)))
    return "A report has a finding under no reviewer's heading";
  const held = parts.map((p) => p.reviewer);
  const twice = held.find((name, i) => held.indexOf(name) < i);
  if (twice) return `${twice}: it has two sections`;
  const alone = held.find((name) => !SHARED.includes(name));
  if (alone && held.length > 1) return `${alone}: its report has another reviewer's section`;
  const read = parts.map((p) => parseSection(p.reviewer, p.lines.join("\n").trim().split("\n")));
  return read.find((s) => typeof s === "string") ?? read.filter((s) => typeof s !== "string");
}

function parseSection(reviewer: string, lines: string[]): Section | string {
  const verdict = lines.at(-1)!.match(VERDICT)?.[1].toLowerCase() as Verdict | undefined;
  if (!verdict) return `${reviewer}: its last line is not a verdict`;
  if (lines.slice(0, -1).some(givesVerdict))
    return `${reviewer}: it has a verdict before its last line`;
  const findings: Section["findings"] = [];
  let fenced = false;
  let inside = false;
  for (const line of lines.slice(0, -1)) {
    const start = fenced ? null : line.match(FINDING);
    if (!fenced && !start && UNCLEAR.test(line))
      return `${reviewer}: this may be a finding or prose: "${short(line, 80)}"`;
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (start) {
      const severity = start[1].toLowerCase() as Severity;
      findings.push({ severity, text: line.slice(start[0].length) });
      inside = true;
    } else if (!fenced && /^(\S.*)$/.test(line) && !/^\s*(```|~~~)/.test(line)) inside = false;
    else if (inside) findings.at(-1)!.text += `\n${line}`;
  }
  for (const f of findings) f.text = oneLine(f.text);
  if (findings.some((f) => !f.text)) return `${reviewer}: a finding has a severity and no text`;
  if ((verdict === "blocking") !== findings.some((f) => serious(f.severity)))
    return `${reviewer}: its verdict is ${verdict}, which its findings don't match`;
  return { reviewer, verdict, findings };
}

export function parseSettled(text: string): Settled[] {
  const settled: Settled[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(SETTLED);
    if (m) settled.push({ id: m[1], mark: m[2] as Mark, evidence: line.slice(m[0].length).trim() });
    else if (settled.length && !settled.at(-1)!.evidence) settled.at(-1)!.evidence = line.trim();
  }
  return settled;
}

export const told = (prompt: string) =>
  prompt.match(/\bread [`'"]?(?:[\w./\\:-]*[\\/])?agents[\\/]+(\w+)\.md/i)?.[1] ?? "";

// quirk(Claude Code): a subagent's report is the message of its SubagentHandback call, or its last
// text on versions without that tool. The transcript format is internal, so `--from` takes a file.
function saidIn(file: string): Said | null {
  let prompt = "";
  const texts: string[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const content = entry?.message?.content;
    if (entry.type === "user" && !prompt)
      prompt = typeof content === "string" ? content : JSON.stringify(content ?? "");
    if (entry.type !== "assistant" || !Array.isArray(content)) continue;
    for (const block of content) {
      const text =
        block.type === "text"
          ? block.text
          : block.name === "SubagentHandback"
            ? block.input?.message
            : null;
      if (typeof text === "string") texts.push(text);
    }
  }
  let type = "";
  try {
    type = JSON.parse(readFileSync(file.replace(/\.jsonl$/, ".meta.json"), "utf8")).agentType;
  } catch {}
  // quirk(Claude Code): a session outside the project has no project agents, so a general one is told
  // to read the agent's file
  if (!type || type === "general-purpose") type = told(prompt);
  return type === "reviewer" || type === "verifier" ? { file, prompt, kind: type, texts } : null;
}

function subagents(session: string | undefined) {
  const home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const projects = join(home, "projects");
  if (!session || !existsSync(projects)) return [];
  return readdirSync(projects).flatMap((project) => {
    const dir = join(projects, project, session, "subagents");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => saidIn(join(dir, name)))
      .filter((s) => s !== null);
  });
}

export function names(prompt: string, root: string) {
  const slashes = (s: string) => s.replace(/\\+/g, "/");
  const path = slashes(root).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`${path}(?![\\w-])`, "i").test(slashes(prompt));
}

export function addReports(review: Review, commit: string, reports: Report[]) {
  const problems: string[] = [];
  for (const { kind, texts } of reports) {
    if (kind === "verifier") {
      for (const { id, mark, evidence } of texts.flatMap(parseSettled)) {
        const f = review.findings.find((x) => x.id === id);
        if (!f) problems.push(`The verifier settled ${id}, which is not a finding here.`);
        else {
          Object.assign(f, { mark, evidence, by: "verifier" });
          delete f.same;
        }
      }
      continue;
    }
    const parsed = texts.map(parseSections).filter((sections) => sections.length);
    const last = parsed.at(-1);
    if (typeof last === "string") problems.push(`${last}. Ask it for its whole report again.`);
    for (const s of parsed.flat()) if (typeof s !== "string") addSection(review, commit, s);
  }
  return problems;
}

function addSection(review: Review, commit: string, { reviewer, verdict, findings }: Section) {
  const texts = (all: { severity: string; text: string }[]) =>
    JSON.stringify(all.map((f) => [f.severity, f.text]));
  const taken = review.passes.some(
    (p, i) =>
      p.commit === commit &&
      p.verdicts[reviewer] === verdict &&
      texts(findings) ===
        texts(review.findings.filter((f) => f.pass === i + 1 && f.reviewer === reviewer)),
  );
  if (taken) return;
  let pass = review.passes.at(-1);
  if (!pass || pass.commit !== commit || reviewer in pass.verdicts)
    review.passes.push((pass = { commit, verdicts: {} }));
  pass.verdicts[reviewer] = verdict;
  for (const f of findings)
    review.findings.push({
      id: `F${review.findings.length + 1}`,
      pass: review.passes.length,
      reviewer,
      ...f,
    });
}

function rootOf(review: Review, f: Finding): Finding {
  const twin = review.findings.find((x) => x.id === f.same);
  return twin ? rootOf(review, twin) : f;
}

function resolved(review: Review): Review {
  const root = (f: Finding) => rootOf(review, f);
  const findings = review.findings.map((f) => {
    const { mark, outcome } = root(f);
    const twins = review.findings.filter((x) => root(x) === root(f));
    const evidence = f.same ? `same as ${root(f).id}` : f.evidence;
    return { ...f, mark, evidence, outcome, private: isSecret(twins, root(f)) };
  });
  return { ...review, findings };
}

// rule: a miss publishes a hole, so only a mention of the reviewer's own files, or of this rule for
// open or pre-existing findings, is no tag
const TAGGED =
  /\([^)]*(?<!\b(?:open|unfixed) or pre-?existing )\bsecurity\b(?!\.md\b|\s+reviewer['’]s\s+(?:prompt|file)\b)[^)]*\)/i;

function isSecret(twins: Finding[], { mark, outcome }: Finding) {
  const security = twins.some((f) => f.reviewer === "security" || TAGGED.test(f.text));
  const said = twins.map((f) => `${f.text} ${f.evidence}`).join(" ");
  const live = outcome?.kind !== "fixed" || /pre-?existing/i.test(said);
  return twins.some((f) => f.private) || (security && mark !== "Rejected" && live);
}

export type Note = {
  mark?: string;
  evidence?: string;
  grade?: string;
  same?: string;
  private?: boolean;
} & Partial<Record<Outcome, string>>;

export function addNotes(
  review: Review,
  notes: Record<string, Note>,
  config: Pick<Config, "owed">,
  isFix: (sha: string, found: string) => boolean = () => true,
) {
  const refused: string[] = [];
  for (const [id, note] of Object.entries(notes)) {
    const f = review.findings.find((x) => x.id === id);
    const no = (why: string) => refused.push(`${id}: ${why}`);
    if (!f) {
      no("not a finding of this review");
      continue;
    }
    const known = ["mark", "evidence", "grade", "same", "private", ...OUTCOMES];
    const unknown = Object.keys(note).filter((k) => !known.includes(k));
    if (unknown.length) no(`unknown ${unknown.join(", ")}`);
    if (note.private) f.private = true;
    if (note.grade !== undefined) {
      if (isOneOf(SEVERITIES, note.grade)) f.grade = note.grade;
      else no(`grade is one of ${SEVERITIES.join(", ")}`);
    }
    const bySession = !serious(f.severity) || config.owed.lookReviewers.includes(f.reviewer);
    if (note.same !== undefined) {
      const named = review.findings.find((x) => x.id === note.same);
      const twin = named && rootOf(review, named);
      if (!twin?.mark || twin === f) no("same names a finding that has its own mark");
      else if (!bySession && (twin.by !== "verifier" || twin.mark === "Rejected"))
        no(`the verifier settles it, since ${twin.id} isn't a finding it stood behind`);
      else {
        f.same = twin.id;
        delete f.outcome;
      }
    } else if (note.mark !== undefined || note.evidence !== undefined) {
      if (!bySession) no("the verifier settles it, not this session");
      else if (!isOneOf(MARKS, note.mark)) no(`mark is one of ${MARKS.join(", ")}`);
      else if (!filled(note.evidence)) no("a mark needs its evidence");
      else {
        Object.assign(f, { mark: note.mark, evidence: note.evidence, by: "session" });
        delete f.same;
      }
    }
    const given = OUTCOMES.filter((k) => note[k] !== undefined);
    if (given.length && f.same)
      no(`it takes ${rootOf(review, f).id}'s outcome, so record it there`);
    else if (given.length > 1) no(`more than one of ${given.join(", ")}`);
    else if (given.length) {
      const [kind] = given;
      const text = note[kind];
      if (!filled(text)) no(`${kind} needs its reason, commit or the user's words`);
      else if (
        kind === "fixed" &&
        text !== "PR body" &&
        !isFix(text, review.passes[f.pass - 1].commit)
      )
        no(`${text} is neither "PR body" nor a commit made here after the finding`);
      else if (kind === "declined" && cannotDecline(f)) no(cannotDecline(f)!);
      else f.outcome = { kind, note: text };
    }
  }
  return refused;
}

const cannotDecline = (f: Finding) =>
  serious(f.severity) || serious(f.grade) ? "only a minor finding can be declined" : null;

const label = (f: Finding) => `${f.id} (${f.severity}, ${f.reviewer})`;

const missingReviewers = (review: Review, owed: Owed[]) =>
  owed.filter(
    (o) => o.kind === "review" && !review.passes.some((p) => Object.hasOwn(p.verdicts, o.name)),
  );

export function missingBeforeFixes(review: Review, owed: Owed[]) {
  return [
    ...missingReviewers(review, owed).map(
      (o) => `${o.name}: no report from this reviewer, owed for ${o.path}`,
    ),
    ...resolved(review)
      .findings.filter((f) => !f.mark || !f.evidence)
      .map((f) => `${label(f)}: no ${f.mark ? "evidence" : "mark"}`),
  ];
}

export function missingBeforeHandOff(
  review: Review,
  owed: Owed[],
  sees: (pass: string, fix: string) => boolean = () => true,
) {
  const wrong = (f: Finding) => {
    if (!f.outcome) return "no outcome";
    const { kind, note } = f.outcome;
    if (kind === "declined") return cannotDecline(f);
    if (kind !== "fixed" || !serious(f.severity)) return null;
    const later = review.passes.slice(f.pass).filter((p) => f.reviewer in p.verdicts);
    if (later.some((p) => note === "PR body" || sees(p.commit, note))) return null;
    const rebased = later.length
      ? `. If a rebase replaced ${note}, \`note\` the new hash on ${rootOf(review, f).id}`
      : "";
    return `fixed, but ${f.reviewer} has not reviewed the fix${rebased}`;
  };
  return [
    ...missingBeforeFixes(review, owed),
    ...resolved(review)
      .findings.filter(open)
      .flatMap((f) => (wrong(f) ? [`${label(f)}: ${wrong(f)}`] : [])),
  ];
}

const short = (text: string, longest: number) =>
  text.length > longest ? `${text.slice(0, longest)}…` : text;

export function chatNote(review: Review) {
  const n = review.passes.length;
  const pass = review.passes.at(-1);
  if (!pass) return "No reviewer is owed.";
  const { findings } = resolved(review);
  const found = findings.filter((f) => f.pass === n);
  const holds = found.filter(
    (f) => open(f) && serious(f.severity) && f.outcome?.kind !== "accepted",
  );
  const verdicts = Object.entries(pass.verdicts).map(([name, v]) => `${name} ${v}`);
  const count = (mark: Mark) => found.filter((f) => f.mark === mark).length;
  const hidden = findings.filter((f) => f.private && f.outcome);
  return [
    `**Review pass ${n}: ${holds.length ? "blocking" : "pass"}.** ${verdicts.join(", ")}.`,
    found.length
      ? `${found.length} findings: ${MARKS.map((m) => `${count(m)} ${m.toLowerCase()}`).join(", ")}.`
      : "No findings.",
    ...holds.map((f) => `- To fix: ${label(f)}: ${short(f.text, 120)}`),
    ...hidden.map(
      (f) =>
        `- Kept out of the PR body: ${label(f)}: ${f.text} ${f.evidence}. ${f.outcome!.kind}: ${f.outcome!.note}`,
    ),
  ].join("\n");
}

// rule: a finding quotes code from a diff anyone may write, so its text may not link, mention or close.
// A code span is what stops GitHub: it links names after decoding entities. It also drops
// zero-width spaces, which would join what they kept apart, so they go first.
const LINKS = /[^\s`]*(?:[@#]|:\/\/|\bGH-\d|\bwww\.)[^\s`]*/gi;
export function quoted(text: string, longest: number) {
  const parts: string[] = [];
  const split = (part: string, pattern: RegExp, rest: (between: string) => void) => {
    let at = 0;
    for (const m of part.matchAll(pattern)) {
      rest(part.slice(at, m.index));
      parts.push(pattern === LINKS ? `\`${m[0]}\`` : m[0]);
      at = m.index + m[0].length;
    }
    rest(part.slice(at));
  };
  const escape = (part: string) =>
    parts.push(part.replace(/[&<>[\]`\\]/g, (c) => `&#${c.charCodeAt(0)};`));
  const line = short(
    oneLine(text.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")),
    longest,
  );
  split(line, /(?<![`\\])(`+)(?!`)(.*?[^`])\1(?!`)/g, (between) => split(between, LINKS, escape));
  // two code spans that touch would read as one
  return parts.reduce(
    (out, part) => out + (out.endsWith("`") && part.startsWith("`") ? " " : "") + part,
    "",
  );
}

const WITHHELD = "withheld here, shown to the user in the session";

function entry(f: Finding, longest: number) {
  const say = (s: string) => (f.private ? WITHHELD : quoted(s, longest));
  const head = [f.severity, f.reviewer, `pass ${f.pass}`, f.mark].join(" · ");
  return [
    `- **${f.id} · ${head}** ${say(f.text)}`,
    `  - Evidence: ${say(f.evidence!)}${f.grade ? ` The session grades it ${f.grade}.` : ""}`,
    ...(f.outcome ? [`  - Outcome: ${f.outcome.kind}: ${say(f.outcome.note)}`] : []),
  ].join("\n");
}

const START = (key: string) => `<!-- review-report ${key} -->`;
const END = "<!-- /review-report -->";

export function render(review: Review, key: string, longest = 600) {
  const n = review.passes.length;
  const reviewers = [...new Set(review.passes.flatMap((p) => Object.keys(p.verdicts)))];
  const { findings } = resolved(review);
  const isFixed = (f: Finding) => f.outcome?.kind === "fixed";
  const fixed = findings.filter(isFixed).map((f) => entry(f, longest));
  const judged = findings.filter((f) => !isFixed(f)).map((f) => entry(f, longest));
  const head = n
    ? `**Review:** pass after ${n} ${n === 1 ? "pass" : "passes"}, last at ${review.passes[n - 1].commit.slice(0, 7)}.`
    : "**Review:** no reviewer owed.";
  const verdicts = reviewers.map((name) => {
    const each = review.passes.flatMap((p, i) =>
      name in p.verdicts ? [`pass ${i + 1} ${p.verdicts[name]}`] : [],
    );
    return `- **${name}:** ${each.join(", ")}`;
  });
  const parts = [START(key), head];
  if (verdicts.length) parts.push(verdicts.join("\n"));
  if (judged.length) parts.push(`Rejected, declined or accepted as is:\n\n${judged.join("\n")}`);
  if (fixed.length)
    parts.push(
      `<details><summary>Fixed: ${fixed.length}</summary>`,
      fixed.join("\n"),
      "</details>",
    );
  return [...parts, END].join("\n\n");
}

// rule: only on lines of their own, since a finding may quote either marker
const BLOCK = /^<!-- review-report (\S+) -->$[\s\S]*?^<!-- \/review-report -->$/gm;

export function place(text: string, report: string) {
  const body = text.replace(/\r\n/g, "\n");
  const key = report.match(/^<!-- review-report (\S+) -->/)![1];
  const old = [...body.matchAll(BLOCK)].find((m) => m[1] === key);
  if (old) return body.replace(old[0], () => report);
  const foot = [
    ...body.matchAll(
      /^(?:🤖 Generated with [^\n]*\n\s*)?https:\/\/claude\.ai\/code\/session_\w+/gmu,
    ),
  ].at(-1);
  const at = foot?.index ?? body.length;
  return `${body.slice(0, at).trimEnd()}\n\n${report}\n\n${body.slice(at)}`.trimEnd() + "\n";
}

const MOST = 65_536;

export function fit(body: string, review: Review, key: string) {
  for (const longest of [600, 300, 150, 80]) {
    const placed = place(body, render(review, key, longest));
    if (placed.length <= MOST) return placed;
  }
  return null;
}

const HEAD = new RegExp(
  `^- \\*\\*(F\\d+) · (${SEVERITIES.join("|")}) · ([\\w-]+) · pass (\\d+) · (${MARKS.join("|")})\\*\\* (.*\\S)`,
);

function parseBlock(block: string) {
  const unread: string[] = [];
  const review: Review = { passes: [], findings: [] };
  for (const line of block.split("\n")) {
    const reviewer = line.match(/^- \*\*([\w-]+):\*\* (pass \d+ (?:blocking|pass)(?:, .*)?)$/);
    const head = line.match(HEAD);
    const field = line.match(/^  - (Evidence|Outcome): (.*\S)/);
    const last = review.findings.at(-1);
    if (reviewer) {
      for (const [, n, verdict] of reviewer[2].matchAll(/pass (\d+) (blocking|pass)/g)) {
        while (review.passes.length < +n && review.passes.length < 1000)
          review.passes.push({ commit: "", verdicts: {} });
        const pass = review.passes[+n - 1];
        if (pass) pass.verdicts[reviewer[1]] = verdict as Verdict;
      }
    } else if (head) {
      const [, id, severity, by, pass, mark, text] = head;
      review.findings.push({
        id,
        severity: severity as Severity,
        reviewer: by,
        pass: +pass,
        mark: mark as Mark,
        text,
      });
    } else if (field && last) {
      const [, name, value] = field;
      const outcome = value.match(new RegExp(`^(${OUTCOMES.join("|")}): (.*)`));
      if (name === "Evidence") last.evidence = value;
      else if (outcome) last.outcome = { kind: outcome[1] as Outcome, note: outcome[2] };
    } else if (/^\s*- /.test(line)) unread.push(`can't read this line: ${line.slice(0, 80)}`);
  }
  return { review, unread };
}

export function checkBody(text: string, owed: Owed[], config: Config) {
  const body = text.replace(/\r\n/g, "\n");
  const blocks = [...body.matchAll(BLOCK)].map((m) => parseBlock(m[0]));
  const rest = body.replace(BLOCK, "");
  const problems = blocks.flatMap((b) => [...b.unread, ...missingBeforeHandOff(b.review, [])]);
  if (blocks.length) {
    const passes = blocks.flatMap((b) => b.review.passes);
    problems.push(...missingBeforeFixes({ passes, findings: [] }, owed));
  } else problems.push("no review report: run review-report.mts report");
  if (!/\*\*Proof:\*\*\s*(?!\*\*\w+:\*\*)\S/.test(rest)) problems.push("no **Proof:**");
  const want = tier(owed, config);
  const said = rest.match(
    new RegExp(`\\*\\*Tier:\\*\\*\\s*(${TIERS.join("|")})\\b([\\s\\S]*?)(?=\\n\\s*\\n|$)`, "i"),
  );
  const claimed = TIERS.findIndex((t) => t === said?.[1].toLowerCase());
  if (!said) problems.push(`no **Tier:**, which is ${want}`);
  else if (claimed < TIERS.indexOf(want))
    problems.push(`**Tier:** says ${said[1]}, but the changed paths make it ${want}`);
  else if (claimed > 0 && !/["“][^"”]+["”]/.test(said[2]))
    problems.push(`**Tier:** ${said[1]} needs the user's words, in quotes`);
  return problems;
}

const USAGE = `usage: node .claude/skills/review/review-report.mts
  collect [--from <file>...]   take in the new reports, then say what is missing or the pass's note
  note <notes.json>            add marks and outcomes, then the same
  report <body file>           put the finished report in the PR body file
  check <body file>            check a PR body file against the checked-out branch`;

function say(problems: string[], ok: string, bad: string) {
  if (!problems.length) return console.log(ok);
  console.error(`${bad}:\n${problems.map((p) => `- ${p}`).join("\n")}`);
  process.exitCode = 1;
}

function local(command: string, args: string[], config: Config) {
  const root = git(process.cwd(), "rev-parse", "--show-toplevel");
  const owed = owedAt(root);
  if (command === "check")
    return say(
      checkBody(readFileSync(args[0], "utf8"), owed, config),
      "The PR body is complete.",
      "The PR body lacks",
    );

  const gitDir = gitDirOf(root);
  const file = join(gitDir, `${config.slug}-review.json`);
  const store: Store = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { read: {}, reviews: {} };
  const key = git(root, "branch", "--show-current") || "detached";
  const review = (store.reviews[key] ??= { passes: [], findings: [] });
  const head = git(root, "rev-parse", "HEAD");
  let problems: string[] = [];
  const isAncestorOf = (commit: string, sha: string) =>
    /^[0-9a-f]{7,40}$/.test(sha) && git(root, "merge-base", sha, commit).startsWith(sha);

  if (command === "report") {
    const missing = missingBeforeHandOff(review, owed, isAncestorOf);
    const body = missing.length ? null : fit(readFileSync(args[0], "utf8"), review, key);
    if (body) writeFileSync(args[0], body);
    else if (!missing.length)
      missing.push(`room: the PR body would pass GitHub's ${MOST} characters`);
    return say(missing, `Wrote the report to ${args[0]}.`, "Not written; the review lacks");
  }
  if (command === "note") {
    const isFix = (sha: string, found: string) =>
      isAncestorOf(head, sha) && !isAncestorOf(found, sha);
    problems = addNotes(review, JSON.parse(readFileSync(args[0], "utf8")), config, isFix);
  } else if (args[0] === "--from") {
    problems = addReports(
      review,
      head,
      args.slice(1).map((f) => {
        const text = readFileSync(f, "utf8");
        const sections = parseSections(text);
        const isReviewer =
          typeof sections === "string"
            ? owed.some((o) => sections.startsWith(`${o.name}:`))
            : sections.length > 0;
        const kind = !isReviewer && parseSettled(text).length ? "verifier" : "reviewer";
        return { kind, texts: [text] };
      }),
    );
  } else {
    const fresh = subagents(process.env.CLAUDE_CODE_SESSION_ID).map((s) => ({
      ...s,
      texts: s.texts.slice(store.read[s.file] ?? 0),
    }));
    const mine = fresh.filter((s) => names(s.prompt, root));
    problems = addReports(review, head, mine);
    const others = fresh.filter((s) => !mine.includes(s) && s.texts.length);
    if (others.length && missingReviewers(review, owed).length)
      problems.push(`${others.length} reports left out: their task doesn't name ${root}`);
    for (const s of mine) store.read[s.file] = (store.read[s.file] ?? 0) + s.texts.length;
  }
  writeFileSync(file, JSON.stringify(store, null, 2));
  const todo = review.findings.filter((f) => !f.mark && !f.same);
  if (todo.length) console.log(todo.map((f) => `${label(f)}: ${f.text}`).join("\n\n"));
  say(
    [...problems, ...missingBeforeFixes(review, owed)],
    chatNote(review),
    "Before this pass is done",
  );
}

function main() {
  const [command, ...args] = process.argv.slice(2);
  const config = loadConfig();
  const wants = { collect: 0, note: 1, report: 1, check: 1 }[command];
  if (wants === undefined || args.length < wants) throw new Error(USAGE);
  local(command, args, config);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  try {
    main();
  } catch (e) {
    console.error((e as Error).message);
    process.exitCode = 2;
  }
