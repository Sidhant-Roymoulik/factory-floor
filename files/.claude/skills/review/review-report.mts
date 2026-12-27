import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../../hooks/config.mts";
import type { Config } from "../../hooks/config.mts";
import { changedFiles, git, loadRules, owedFor, tier } from "../../hooks/owed.mts";
import type { Owed } from "../../hooks/owed.mts";

const SEVERITIES = ["minor", "should fix", "blocking"] as const;
const MARKS = ["Confirmed", "Rejected", "Unverified"] as const;
const TIERS = ["auto", "look", "go-ahead"];
const OUTCOMES = ["fixed", "declined", "accepted"] as const;
type Severity = (typeof SEVERITIES)[number];
type Mark = (typeof MARKS)[number];
type Outcome = (typeof OUTCOMES)[number];
type Verdict = "blocking" | "pass";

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
type Said = { file: string; prompt: string; texts: string[] };
type Store = { read: Record<string, number>; reviews: Record<string, Review> };

const serious = (s: Severity) => s !== "minor";
const open = (f: Finding) => f.mark === "Confirmed" || f.mark === "Unverified";
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();
const isOneOf = <T extends string>(all: readonly T[], v: unknown): v is T => all.includes(v as T);

// --- What the reviewers and the verifier wrote

const SECTION = /^## ([\w-]+)[ \t]*$/m;
const FINDING = /^(?:[-*]|\d+\.|#{3,})\s+\**(blocking|should fix|minor)\b\**:?\s*/i;
const VERDICT = /^\W*Verdict:\W*(blocking|pass)\W*$/i;

/** A reviewer's section, `null` when the text holds none, or a string saying what is wrong with it. */
export function parseSection(text: string): Section | string | null {
  const heading = text.match(SECTION);
  if (!heading) return null;
  const reviewer = heading[1];
  const lines = text
    .slice(heading.index! + heading[0].length)
    .trim()
    .split("\n");
  const verdict = lines.at(-1)!.match(VERDICT)?.[1].toLowerCase() as Verdict | undefined;
  if (!verdict) return `${reviewer}: its last line is not a verdict`;
  const findings: Section["findings"] = [];
  let fenced = false;
  let inside = false;
  for (const line of lines.slice(0, -1)) {
    const start = fenced ? null : line.match(FINDING);
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (start) {
      const severity = start[1].toLowerCase() as Severity;
      findings.push({ severity, text: line.slice(start[0].length) });
      inside = true;
    } else if (!fenced && /^(\S.*)$/.test(line) && !/^\s*(```|~~~)/.test(line)) inside = false;
    else if (inside) findings.at(-1)!.text += `\n${line}`;
  }
  for (const f of findings) f.text = oneLine(f.text);
  if ((verdict === "blocking") !== findings.some((f) => serious(f.severity)))
    return `${reviewer}: its verdict is ${verdict}, which its findings don't match`;
  return { reviewer, verdict, findings };
}

/** The findings a verifier settled: `F3 — **Confirmed**: why`, then the run. */
export function parseSettled(text: string): Settled[] {
  const start =
    /^[-*#\s]*\**(F\d+)\b\**\s*(?:—|–|-|:)+\s*\*\*(Confirmed|Rejected|Unverified):?\*\*[\s:.,—–-]*/;
  const settled: Settled[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(start);
    if (m) settled.push({ id: m[1], mark: m[2] as Mark, evidence: line.slice(m[0].length).trim() });
    else if (settled.length && !settled.at(-1)!.evidence) settled.at(-1)!.evidence = line.trim();
  }
  return settled;
}

// quirk(Claude Code): a subagent's report is the message of its SubagentHandback call, or its last
// text on versions without that tool. The transcript format is internal, so `--from` takes a file.
function saidIn(file: string): Said {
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
  return { file, prompt, texts };
}

export function subagents(session: string | undefined, home = join(homedir(), ".claude")) {
  const projects = join(process.env.CLAUDE_CONFIG_DIR || home, "projects");
  if (!session || !existsSync(projects)) return [];
  return readdirSync(projects).flatMap((project) => {
    const dir = join(projects, project, session, "subagents");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => saidIn(join(dir, name)));
  });
}

// --- The review so far

export function addReports(review: Review, commit: string, said: string[][]) {
  const problems: string[] = [];
  const sections: Section[] = [];
  const settled: Settled[] = [];
  for (const texts of said) {
    const parsed = texts.map(parseSection).filter((s) => s !== null);
    const whole = parsed.findLast((s) => typeof s !== "string");
    if (whole) sections.push(whole);
    else if (parsed.length) problems.push(`${parsed.at(-1)}. Ask it for the section again.`);
    else settled.push(...(texts.map(parseSettled).findLast((s) => s.length) ?? []));
  }
  for (const s of sections) {
    let pass = review.passes.at(-1);
    if (!pass || pass.commit !== commit || s.reviewer in pass.verdicts)
      review.passes.push((pass = { commit, verdicts: {} }));
    pass.verdicts[s.reviewer] = s.verdict;
    for (const f of s.findings)
      review.findings.push({
        id: `F${review.findings.length + 1}`,
        pass: review.passes.length,
        reviewer: s.reviewer,
        ...f,
      });
  }
  for (const { id, mark, evidence } of settled) {
    const f = review.findings.find((x) => x.id === id);
    if (!f) problems.push(`The verifier settled ${id}, which is not a finding here.`);
    else Object.assign(f, { mark, evidence, by: "verifier" });
  }
  return problems;
}

export type Note = {
  mark?: string;
  evidence?: string;
  grade?: string;
  same?: string;
  private?: boolean;
} & Partial<Record<Outcome, string>>;

/** Merges the session's notes; returns what it refused. */
export function addNotes(
  review: Review,
  notes: Record<string, Note>,
  config: Pick<Config, "owed">,
  isCommit: (sha: string) => boolean = () => true,
) {
  const refused: string[] = [];
  const filled = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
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
      const twin = review.findings.find((x) => x.id === note.same);
      if (!twin?.mark || twin === f) no(`same names a finding that has its own mark`);
      else if (serious(f.severity) && !serious(twin.severity))
        no(`${twin.id} is minor, so the verifier settles this one itself`);
      else {
        const evidence = `same as ${twin.id}. ${twin.evidence}`;
        Object.assign(f, { mark: twin.mark, evidence, by: twin.by, same: twin.id });
      }
    } else if (note.mark !== undefined || note.evidence !== undefined) {
      if (!bySession) no("the verifier settles it, not this session");
      else if (!isOneOf(MARKS, note.mark)) no(`mark is one of ${MARKS.join(", ")}`);
      else if (!filled(note.evidence)) no("a mark needs its evidence");
      else Object.assign(f, { mark: note.mark, evidence: note.evidence, by: "session" });
    }
    const given = OUTCOMES.filter((k) => note[k] !== undefined);
    if (given.length > 1) no(`more than one of ${given.join(", ")}`);
    else if (given.length) {
      const [kind] = given;
      const text = note[kind];
      if (!filled(text)) no(`${kind} needs its reason, commit or the user's words`);
      else if (kind === "fixed" && text !== "PR body" && !isCommit(text))
        no(`${text} is not a commit on this branch, or "PR body"`);
      else if (kind === "declined" && (serious(f.severity) || serious(f.grade ?? "minor")))
        no("only a minor finding can be declined");
      else f.outcome = { kind, note: text };
    }
  }
  for (const f of review.findings) {
    const twin = review.findings.find((x) => x.id === f.same);
    if (twin?.outcome) f.outcome ??= twin.outcome;
    if (twin && isPrivate(twin)) f.private = true;
  }
  return refused;
}

const label = (f: Finding) => `${f.id} (${f.severity}, ${f.reviewer})`;

/** What the review lacks before its last pass can be acted on. */
export function unmarked(review: Review, owed: Owed[]) {
  const has = new Set(review.passes.flatMap((p) => Object.keys(p.verdicts)));
  return [
    ...owed
      .filter((o) => o.kind === "review" && !has.has(o.name))
      .map((o) => `${o.name}: no report from this reviewer, owed for ${o.path}`),
    ...review.findings
      .filter((f) => !f.mark || !f.evidence)
      .map((f) => `${label(f)}: no ${f.mark ? "evidence" : "mark"}`),
  ];
}

/** What the review lacks before the PR can be handed off. */
export function unfinished(review: Review, owed: Owed[]) {
  const later = (f: Finding) => review.passes.slice(f.pass).some((p) => f.reviewer in p.verdicts);
  return [
    ...unmarked(review, owed),
    ...review.findings.filter(open).flatMap((f) => {
      if (!f.outcome) return [`${label(f)}: no outcome`];
      return serious(f.severity) && f.outcome.kind === "fixed" && !later(f)
        ? [`${label(f)}: fixed, but ${f.reviewer} has not reviewed the fix`]
        : [];
    }),
  ];
}

// --- Showing it

const passVerdict = (review: Review, pass: number): Verdict =>
  review.findings.some((f) => f.pass === pass && open(f) && serious(f.severity))
    ? "blocking"
    : "pass";

const isPrivate = (f: Finding) =>
  f.private ||
  ((f.reviewer === "security" || /^\W*security\b/i.test(f.text)) &&
    f.mark !== "Rejected" &&
    (f.outcome?.kind !== "fixed" || /pre-?existing/i.test(f.text)));

/** The short note a pass gets in the chat. */
export function chatNote(review: Review) {
  const n = review.passes.length;
  const pass = review.passes.at(-1);
  if (!pass) return "No reviewer is owed.";
  const found = review.findings.filter((f) => f.pass === n);
  const count = (mark: Mark) => found.filter((f) => f.mark === mark).length;
  const verdicts = Object.entries(pass.verdicts).map(([name, v]) => `${name} ${v}`);
  const holds = found.filter((f) => open(f) && serious(f.severity));
  const hidden = review.findings.filter((f) => isPrivate(f));
  return [
    `**Review pass ${n}: ${passVerdict(review, n)}.** ${verdicts.join(", ")}.`,
    found.length
      ? `${found.length} findings: ${MARKS.map((m) => `${count(m)} ${m.toLowerCase()}`).join(", ")}.`
      : "No findings.",
    ...holds.map((f) => `- To fix: ${label(f)}: ${f.text}`),
    ...hidden.map((f) => `- Kept out of the PR body: ${label(f)}: ${f.text} ${f.evidence}`),
  ].join("\n");
}

const LONGEST = 600;
// rule: a finding quotes code, so outside code spans nothing in it may link, mention or close
function quoted(text: string) {
  let s = oneLine(text);
  if (s.length > LONGEST) s = `${s.slice(0, LONGEST)}…`;
  if ((s.match(/`/g)?.length ?? 0) % 2) s += "`";
  return s
    .split(/(`+[^`]*`+)/)
    .map((part, i) =>
      i % 2
        ? part.replace(/<!--|-->/g, "")
        : part.replace(/[<>@#]/g, (c) => `&#${c.charCodeAt(0)};`),
    )
    .join("");
}

const WITHHELD = "withheld here, shown to the user in the session";

function entry(f: Finding) {
  const secret = isPrivate(f);
  const say = (s: string) => (secret ? WITHHELD : quoted(s));
  const head = [f.severity, f.reviewer, `pass ${f.pass}`, f.mark].join(" · ");
  return [
    `- **${f.id} · ${head}** ${say(f.text)}`,
    `  - Evidence: ${say(f.evidence!)}${f.grade ? ` The session grades it ${f.grade}.` : ""}`,
    ...(f.outcome ? [`  - Outcome: ${f.outcome.kind}: ${say(f.outcome.note)}`] : []),
  ].join("\n");
}

const START = (key: string) => `<!-- review-report ${key} -->`;
const END = "<!-- /review-report -->";

export function render(review: Review, key: string) {
  const n = review.passes.length;
  const names = [...new Set(review.passes.flatMap((p) => Object.keys(p.verdicts)))];
  const judged = review.findings.filter((f) => f.outcome?.kind !== "fixed");
  const fixed = review.findings.filter((f) => f.outcome?.kind === "fixed");
  const head = n
    ? `**Review:** pass after ${n} ${n === 1 ? "pass" : "passes"}, last at ${review.passes[n - 1].commit.slice(0, 7)}.`
    : "**Review:** no reviewer owed.";
  const verdicts = names.map((name) => {
    const each = review.passes.flatMap((p, i) =>
      name in p.verdicts ? [`pass ${i + 1} ${p.verdicts[name]}`] : [],
    );
    return `- **${name}:** ${each.join(", ")}`;
  });
  const parts = [START(key), head];
  if (verdicts.length) parts.push(verdicts.join("\n"));
  if (judged.length)
    parts.push(`Rejected, declined or accepted as is:\n\n${judged.map(entry).join("\n")}`);
  if (fixed.length)
    parts.push(
      `<details><summary>Fixed: ${fixed.length}</summary>`,
      fixed.map(entry).join("\n"),
      "</details>",
    );
  return [...parts, END].join("\n\n");
}

const BLOCK = /<!-- review-report (\S+) -->[\s\S]*?<!-- \/review-report -->/g;

/** Puts the report in a PR body: over the same branch's last one, else above the session link. */
export function place(body: string, report: string) {
  const key = report.match(/^<!-- review-report (\S+) -->/)![1];
  const old = [...body.matchAll(BLOCK)].find((m) => m[1] === key);
  if (old) return body.replace(old[0], () => report);
  const link = [...body.matchAll(/^https:\/\/claude\.ai\/code\/session_\w+/gm)].at(-1);
  const at = link ? link.index : body.length;
  return `${body.slice(0, at).trimEnd()}\n\n${report}\n\n${body.slice(at)}`.trimEnd() + "\n";
}

// --- Checking a PR body

const HEAD =
  /^- \*\*(F\d+) · (blocking|should fix|minor) · ([\w-]+) · pass (\d+) · (Confirmed|Rejected|Unverified)\*\* (.*)$/;

function checkBlock(block: string) {
  const problems: string[] = [];
  const passes = new Map<string, number[]>();
  const found: { id: string; severity: Severity; by: string; pass: number; body: string[] }[] = [];
  const marks = new Map<string, Mark>();
  for (const line of block.split(/\r?\n/)) {
    const verdict = line.match(/^- \*\*([\w-]+):\*\* (pass \d+ (?:blocking|pass)(?:, .*)?)$/);
    const head = line.match(HEAD);
    if (verdict)
      passes.set(
        verdict[1],
        [...verdict[2].matchAll(/pass (\d+) (?:blocking|pass)/g)].map((m) => +m[1]),
      );
    else if (head) {
      const [, id, severity, by, pass, mark, text] = head;
      found.push({ id, severity: severity as Severity, by, pass: +pass, body: [] });
      marks.set(id, mark as Mark);
      if (!text.trim()) problems.push(`${id}: no description`);
    } else if (line.startsWith("  - ") && found.length) found.at(-1)!.body.push(line);
    else if (/^\s*- /.test(line)) problems.push(`can't read this line: ${line.slice(0, 80)}`);
  }
  for (const f of found) {
    const field = (name: string) =>
      f.body.map((l) => l.match(new RegExp(`^  - ${name}: (.*\\S)`))?.[1]).find(Boolean);
    if (!field("Evidence")) problems.push(`${f.id}: no evidence for its mark`);
    if (marks.get(f.id) === "Rejected") continue;
    const kind = field("Outcome")?.match(/^(fixed|declined|accepted): \S/)?.[1];
    if (!kind) problems.push(`${f.id}: no outcome`);
    else if (serious(f.severity) && kind === "declined")
      problems.push(`${f.id}: ${f.severity}, so it can't be declined`);
    else if (serious(f.severity) && kind === "fixed") {
      if (!passes.get(f.by)?.some((p) => p > f.pass))
        problems.push(`${f.id}: fixed, but ${f.by} has no later verdict`);
    }
  }
  return { problems, reviewers: [...passes.keys()] };
}

/** What a PR body lacks before the PR may land. Empty: it is complete, not that it is honest. */
export function checkBody(text: string, owed: Owed[], config: Config) {
  const body = text.replace(/\r\n/g, "\n");
  const blocks = [...body.matchAll(BLOCK)].map((m) => checkBlock(m[0]));
  const rest = body.replace(BLOCK, "");
  const problems = blocks.flatMap((b) => b.problems);
  if (!blocks.length)
    problems.push(
      "no review report: run review-report.mts report, as the review skill's step 5 says",
    );
  const has = blocks.flatMap((b) => b.reviewers);
  for (const o of owed)
    if (blocks.length && o.kind === "review" && !has.includes(o.name))
      problems.push(`${o.name}: no verdict, owed for ${o.path}`);
  if (!/\*\*Proof:\*\*\s*(?!\*\*\w+:\*\*)\S/.test(rest)) problems.push("no **Proof:**");
  const want = tier(owed, config);
  const said = rest.match(/\*\*Tier:\*\*\s*(auto|look|go-ahead)\b([\s\S]*?)(?=\n\s*\n|$)/i);
  if (!said) problems.push(`no **Tier:**, which is ${want}`);
  else if (TIERS.indexOf(said[1].toLowerCase()) < TIERS.indexOf(want))
    problems.push(`**Tier:** says ${said[1]}, but the changed paths make it ${want}`);
  else if (said[1].toLowerCase() !== "auto" && !/["“][^"”]+["”]/.test(said[2]))
    problems.push(`**Tier:** ${said[1]} needs the user's words, in quotes`);
  return problems;
}

type Pull = { body: string | null; draft: boolean; labels: { name: string }[] };

export const handedOff = (pull: Pull, config: Pick<Config, "captain">) =>
  pull.labels.some((l) => l.name === "ready-to-ship") || (!config.captain && !pull.draft);

// --- Commands

const USAGE = `usage: node .claude/skills/review/review-report.mts
  collect [--from <file>...]   take in the new reports, then say what is missing or the pass's note
  note <notes.json>            add marks and outcomes, then the same
  report <body file>           put the finished report in the PR body file
  check <body file>            check a PR body file against the checked-out branch
  ci                           check the live PR of a pull_request workflow run`;

const readFrom = (root: string) => (p: string) => {
  try {
    return readFileSync(join(root, p), "utf8");
  } catch {
    return null;
  }
};

function say(problems: string[], ok: string, bad: string) {
  if (!problems.length) return console.log(ok);
  console.error(`${bad}:\n${problems.map((p) => `- ${p}`).join("\n")}`);
  process.exitCode = 1;
}

async function ci(config: Config) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, "utf8"));
  // rule: read the PR live, since a rerun gets the event's old body and labels
  const get = async (path: string) => {
    const url = `${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}/pulls/${event.pull_request.number}${path}`;
    const r = await fetch(url, {
      headers: { authorization: `Bearer ${process.env.GITHUB_TOKEN}` },
    });
    if (!r.ok) throw new Error(`GitHub answered ${r.status} for ${url}`);
    return r.json();
  };
  const pull = (await get("")) as Pull;
  if (!handedOff(pull, config)) return console.log("Not handed off yet, so nothing to check.");
  const files: string[] = [];
  for (let page = 1; ; page++) {
    const got = (await get(`/files?per_page=100&page=${page}`)) as {
      filename: string;
      previous_filename?: string;
    }[];
    files.push(...got.flatMap((f) => [f.filename, f.previous_filename ?? f.filename]));
    if (got.length < 100) break;
  }
  const owed = owedFor(loadRules(), files, readFrom(process.cwd()));
  say(checkBody(pull.body ?? "", owed, config), "The PR body is complete.", "The PR body lacks");
}

function local(command: string, args: string[], config: Config) {
  const root = git(process.cwd(), "rev-parse", "--show-toplevel");
  const owed = owedFor(loadRules(), changedFiles(root), readFrom(root));
  if (command === "check")
    return say(
      checkBody(readFileSync(args[0], "utf8"), owed, config),
      "The PR body is complete.",
      "The PR body lacks",
    );

  const gitDir = git(root, "rev-parse", "--path-format=absolute", "--git-dir");
  const file = join(gitDir, `${config.slug}-review.json`);
  const store: Store = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { read: {}, reviews: {} };
  const key = git(root, "branch", "--show-current") || "detached";
  const review = (store.reviews[key] ??= { passes: [], findings: [] });
  const head = git(root, "rev-parse", "HEAD");
  let problems: string[] = [];

  if (command === "report") {
    const body = readFileSync(args[0], "utf8");
    const missing = unfinished(review, owed);
    if (!missing.length) writeFileSync(args[0], place(body, render(review, key)));
    return say(missing, `Wrote the report to ${args[0]}.`, "Not written; the review lacks");
  }
  if (command === "note") {
    const isCommit = (sha: string) =>
      /^[0-9a-f]{7,40}$/.test(sha) && git(root, "merge-base", sha, "HEAD").startsWith(sha);
    problems = addNotes(review, JSON.parse(readFileSync(args[0], "utf8")), config, isCommit);
  } else if (args[0] === "--from") {
    problems = addReports(
      review,
      head,
      args.slice(1).map((f) => [readFileSync(f, "utf8")]),
    );
  } else {
    const fresh = subagents(process.env.CLAUDE_CODE_SESSION_ID).map((s) => ({
      ...s,
      texts: s.texts.slice(store.read[s.file] ?? 0),
    }));
    const mine = fresh.filter((s) => s.prompt.includes(root));
    problems = addReports(
      review,
      head,
      mine.map((s) => s.texts),
    );
    const others = fresh.filter(
      (s) => !mine.includes(s) && s.texts.some((t) => parseSection(t) || parseSettled(t).length),
    );
    if (others.length && unmarked(review, owed).some((p) => p.includes("no report")))
      problems.push(`${others.length} reports left out: their task doesn't name ${root}`);
    for (const s of mine) store.read[s.file] = (store.read[s.file] ?? 0) + s.texts.length;
  }
  writeFileSync(file, JSON.stringify(store, null, 2));
  const todo = review.findings.filter((f) => !f.mark);
  if (todo.length) console.log(todo.map((f) => `${label(f)}: ${f.text}`).join("\n\n"));
  say([...problems, ...unmarked(review, owed)], chatNote(review), "Before this pass is done");
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const config = loadConfig();
  if (command === "ci") return ci(config);
  const wants = { collect: 0, note: 1, report: 1, check: 1 }[command];
  if (wants === undefined || args.length < wants) throw new Error(USAGE);
  local(command, args, config);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((e) => {
    console.error((e as Error).message);
    process.exitCode = 2;
  });
