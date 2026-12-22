import type { DatabaseSync, SQLInputValue } from "node:sqlite";

export type Range = { from: number; repo?: string | null };
export type PrRecord = {
  repo: string;
  number: number;
  title: string;
  url: string;
  session: string | null;
  tier: string | null;
  created_at: number;
  ready_at: number | null;
  merged_at: number;
  merge_sha: string | null;
  deployed_at: number | null;
  deploy_checked_at: number | null;
  send_backs: number;
  state: string;
  updated_at: number;
  started_at: number | null;
  active: number | null;
  cost: number | null;
  prompts: number | null;
};
export type MergedPr = PrRecord & { stages: ReturnType<typeof stagesOf>; lead: number | null };
type CostRow = { key: string; repo: string | null; cost: number };
type Session = { session: string; repo: string | null; cost: number };
export type Span = { name: string; start: number; end: number; attrs: Record<string, unknown> };

const DAY = 86_400_000;
/** A gap between a session's events longer than this counts as idle, not working. */
export const IDLE = 15 * 60_000;
const COST = "claude_code.cost.usage";
const SESSION_REPO =
  "COALESCE(repo, (SELECT prs.repo FROM prs WHERE prs.session = t.session LIMIT 1))";

export function median(values: (number | null | undefined)[]) {
  const sorted = values.filter((v): v is number => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const gap = (from: number | null | undefined, to: number | null | undefined) =>
  from != null && to != null && to >= from ? to - from : null;

export function stagesOf(pr: Partial<PrRecord>) {
  return {
    working: pr.active ?? null,
    review: gap(pr.created_at, pr.ready_at),
    queue: gap(pr.ready_at, pr.merged_at),
    deploy: gap(pr.merged_at, pr.deployed_at),
  };
}

export function leadOf(pr: Partial<PrRecord>) {
  const shipping = gap(pr.created_at, pr.deployed_at ?? pr.merged_at);
  return shipping == null ? null : (pr.active ?? 0) + shipping;
}

const repoClause = (repo: Range["repo"]) => (repo ? "AND repo = :repo" : "");
const params = (from: number, repo: Range["repo"]): Record<string, SQLInputValue> =>
  repo ? { from, repo } : { from };

// Cost and prompts are a PR's share of its session. A share ends when the PR merges or the session's
// next PR opens, whichever is first, and the next PR's begins there, so no spend counts twice; the
// last PR's never ends. Prompts are null, not 0, where the share has no telemetry.
export function mergedPrs(db: DatabaseSync, { from, repo }: Range): MergedPr[] {
  const rows = db
    .prepare(
      `WITH bounded AS (SELECT p.*, COALESCE((SELECT MAX(q.created_at) FROM prs q
          WHERE q.session = p.session AND q.created_at < p.created_at), 0) AS previous_pr_at,
          COALESCE((SELECT MIN(COALESCE(q.merged_at, p.created_at), p.created_at) FROM prs q
          WHERE q.session = p.session AND q.created_at < p.created_at
          ORDER BY q.created_at DESC LIMIT 1), 0) AS share_from,
          COALESCE((SELECT MIN(p.merged_at, q.created_at) FROM prs q
          WHERE q.session = p.session AND q.created_at > p.created_at
          ORDER BY q.created_at LIMIT 1), ${Number.MAX_SAFE_INTEGER}) AS share_to
        FROM prs p WHERE merged_at >= :from ${repoClause(repo)})
      SELECT p.*,
        (SELECT MIN(ts) FROM events e WHERE e.session = p.session AND e.ts > p.previous_pr_at) AS started_at,
        (SELECT SUM(CASE WHEN ts - prev > ${IDLE} THEN 0 ELSE ts - prev END) FROM (SELECT ts, LAG(ts) OVER (ORDER BY ts) AS prev
          FROM events e WHERE e.session = p.session AND e.ts > p.previous_pr_at AND e.ts <= p.created_at)) AS active,
        (SELECT SUM(value) FROM points pt WHERE pt.session = p.session AND pt.metric = '${COST}'
          AND pt.ts > p.share_from AND pt.ts <= p.share_to) AS cost,
        CASE WHEN EXISTS (SELECT 1 FROM events e WHERE e.session = p.session
            AND e.ts > p.share_from AND e.ts <= p.share_to) THEN
          (SELECT COUNT(*) FROM events e WHERE e.session = p.session AND e.name = 'user_prompt'
            AND e.ts > p.share_from AND e.ts <= p.share_to) END AS prompts
      FROM bounded p ORDER BY merged_at DESC`,
    )
    .all(params(from, repo)) as unknown as PrRecord[];
  return rows.map((pr) => ({ ...pr, stages: stagesOf(pr), lead: leadOf(pr) }));
}

function costGroups(db: DatabaseSync, { from, repo }: Range, key: string) {
  const rows = db
    .prepare(
      `SELECT ${key} AS key, ${SESSION_REPO} AS repo, SUM(value) AS cost FROM points t
       WHERE metric = '${COST}' AND ts >= :from GROUP BY key, repo`,
    )
    .all({ from }) as unknown as CostRow[];
  return rows.filter((row) => !repo || row.repo === repo);
}

function spend(db: DatabaseSync, range: Range) {
  const bySession = new Map<string, Session>();
  for (const { key, repo, cost } of costGroups(db, range, "session")) {
    const seen = bySession.get(key);
    bySession.set(key, { session: key, repo: seen?.repo ?? repo, cost: (seen?.cost ?? 0) + cost });
  }
  return [...bySession.values()];
}

// Whether a session shipped is asked of its PRs in every repo and at any time: one that ran in this
// project may have merged its PR in another, or just before the range began.
function sessionsWithPr(db: DatabaseSync, where: string) {
  const rows = db.prepare(`SELECT DISTINCT session FROM prs WHERE ${where}`).all();
  return new Set(rows.map((r) => r.session as string));
}

export function summary(
  db: DatabaseSync,
  { from, repo }: Range,
  prs = mergedPrs(db, { from, repo }),
) {
  const shipped = sessionsWithPr(db, "merged_at IS NOT NULL");
  const open = sessionsWithPr(db, "state = 'open'");
  const sessions = spend(db, { from, repo });
  const costOf = (some: Session[]) => some.reduce((sum, s) => sum + s.cost, 0);
  const total = costOf(sessions);
  const notShipped = sessions.filter((s) => !shipped.has(s.session));
  const inOpenPrs = costOf(notShipped.filter((s) => open.has(s.session)));
  const unshipped = costOf(notShipped.filter((s) => !open.has(s.session)));
  return {
    prs,
    merged: prs.length,
    costPerPr: median(prs.map((p) => p.cost)),
    lead: median(prs.map((p) => p.lead)),
    sendBackRate: prs.length ? prs.filter((p) => p.send_backs > 0).length / prs.length : null,
    promptsPerPr: median(prs.map((p) => p.prompts)),
    total,
    unshipped,
    inOpenPrs,
    stages: {
      working: median(prs.map((p) => p.stages.working)),
      review: median(prs.map((p) => p.stages.review)),
      queue: median(prs.map((p) => p.stages.queue)),
      deploy: median(prs.map((p) => p.stages.deploy)),
    },
    tiers: countBy(prs, (p) => p.tier ?? "none"),
  };
}

const countBy = <T>(rows: T[], key: (row: T) => string) =>
  rows.reduce<Record<string, number>>(
    (acc, r) => ({ ...acc, [key(r)]: (acc[key(r)] ?? 0) + 1 }),
    {},
  );

export function costBy(db: DatabaseSync, range: Range, attribute: string) {
  return costGroups(db, range, `COALESCE(json_extract(attrs, '$."${attribute}"'), '')`).reduce(
    (acc, row) => acc.set(row.key, (acc.get(row.key) ?? 0) + row.cost),
    new Map<string, number>(),
  );
}

export function repos(db: DatabaseSync) {
  return db
    .prepare(
      "SELECT repo FROM prs UNION SELECT DISTINCT repo FROM points WHERE repo IS NOT NULL ORDER BY repo",
    )
    .all()
    .map((r) => r.repo as string);
}

export function weeklyCostPerPr(
  prs: Pick<MergedPr, "merged_at" | "cost">[],
  now: number,
  weeks = 8,
) {
  const start = now - weeks * 7 * DAY;
  return Array.from({ length: weeks }, (_, i) => {
    const from = start + i * 7 * DAY;
    const inWeek = prs.filter((p) => p.merged_at >= from && p.merged_at < from + 7 * DAY);
    return { from, value: median(inWeek.map((p) => p.cost)), count: inWeek.length };
  });
}

export function timeline(db: DatabaseSync, session: string) {
  const spans = db
    .prepare(
      `SELECT name, start, end, attrs FROM spans WHERE session = ?
         AND name IN ('claude_code.interaction', 'claude_code.tool.blocked_on_user', 'claude_code.tool')
       ORDER BY start`,
    )
    .all(session)
    .map((s): Span => ({ ...(s as Omit<Span, "attrs">), attrs: JSON.parse(s.attrs as string) }));
  const tools = db
    .prepare(
      `SELECT tool, COUNT(*) AS runs,
         SUM(json_extract(attrs, '$.duration_ms')) AS ms
       FROM events WHERE session = ? AND name = 'tool_result' GROUP BY tool ORDER BY ms DESC LIMIT 1`,
    )
    .get(session) as { tool: string; runs: number; ms: number } | undefined;
  const hooks = db
    .prepare(
      `SELECT COUNT(*) AS runs, SUM(json_extract(attrs, '$.duration_ms')) AS ms
       FROM events WHERE session = ? AND name = 'hook_execution_complete'`,
    )
    .get(session) as { runs: number; ms: number | null };
  const asks = db
    .prepare(
      `SELECT COUNT(*) AS n FROM events WHERE session = ? AND name = 'tool_decision'
         AND json_extract(attrs, '$.source') LIKE 'user%'`,
    )
    .get(session) as { n: number };
  return {
    working: spans.filter((s) => s.name === "claude_code.interaction"),
    waiting: spans.filter((s) => s.name === "claude_code.tool.blocked_on_user"),
    subagents: spans.filter((s) => s.name === "claude_code.tool" && s.attrs.tool_name === "Agent"),
    slowestTool: tools ?? null,
    hooks,
    permissionAsks: asks.n,
  };
}

export type Pattern = {
  tag: string;
  sessions: number;
  repos: string;
  since_fix: number;
  scored_since_fix: number;
  fix_number: number | null;
  fix_url: string | null;
  fix_synced_at: number | null;
};

// Mirrors "Measured" in improve/loop.md, that number's home; a test holds the two equal.
export const MEASURED = 10;

// "After a fix" is as improve/loop.md step 5 defines it.
export function patterns(db: DatabaseSync) {
  return db
    .prepare(
      // SQLite takes the bare columns from the row that holds the max.
      `WITH fixes AS (SELECT fix_tag AS tag, number, url, fix_synced_at AS synced_at,
         max(merged_at) FROM prs WHERE merged_at IS NOT NULL GROUP BY fix_tag)
       SELECT p.tag, p.sessions, p.repos, f.number AS fix_number, f.url AS fix_url,
         f.synced_at AS fix_synced_at,
         (SELECT count(DISTINCT s.session) FROM verdicts v JOIN scored s USING (repo, number)
           WHERE v.tag = p.tag AND coalesce(s.synced_at, 0) >= coalesce(f.synced_at, 0)) AS since_fix,
         CASE WHEN f.synced_at IS NULL THEN p.scored ELSE (SELECT count(DISTINCT session)
           FROM scored WHERE synced_at >= f.synced_at) END AS scored_since_fix
       FROM patterns p LEFT JOIN fixes f USING (tag)
       ORDER BY since_fix DESC, p.sessions DESC, p.tag`,
    )
    .all() as unknown as Pattern[];
}

export function inbox(db: DatabaseSync, repo?: string | null) {
  const open = db
    .prepare(
      `SELECT * FROM prs WHERE state = 'open' ${repoClause(repo)} ORDER BY COALESCE(ready_at, created_at), repo, number`,
    )
    .all(repo ? { repo } : {}) as unknown as PrRecord[];
  const waiting = open.filter((p) => p.ready_at != null || p.send_backs > 0);
  return { waiting, working: open.filter((p) => !waiting.includes(p)) };
}

export function recentPrs(db: DatabaseSync, repo?: string | null, limit = 5) {
  return db
    .prepare(
      `SELECT * FROM prs WHERE true ${repoClause(repo)} ORDER BY updated_at DESC LIMIT :limit`,
    )
    .all(repo ? { repo, limit } : { limit }) as unknown as PrRecord[];
}

export function loopPrs(db: DatabaseSync) {
  return db
    .prepare("SELECT * FROM prs WHERE fix_tag IS NOT NULL ORDER BY created_at DESC")
    .all() as unknown as PrRecord[];
}

export function scoring(db: DatabaseSync) {
  return db
    .prepare(
      `SELECT COUNT(DISTINCT s.session) AS scored,
         COUNT(DISTINCT CASE WHEN NOT EXISTS (SELECT 1 FROM verdicts v
           WHERE v.repo = s.repo AND v.number = s.number) THEN s.session END) AS clean
       FROM scored s`,
    )
    .get() as { scored: number; clean: number };
}

export const BLUEPRINT = [
  { stage: "Session", does: "builds the change", enforcedBy: "shell guard, permission classifier" },
  { stage: "Stop check", does: "types, lint, tests", enforcedBy: "stop-check hook" },
  { stage: "Stage release", does: "draft PR, owed tier", enforcedBy: "owed hook" },
  { stage: "Review", does: "a reviewer per concern, then a verifier", enforcedBy: "review skill" },
  { stage: "Your gate", does: "look or go-ahead", enforcedBy: "owed tier" },
  { stage: "Captain", does: "lands and deploys", enforcedBy: "release-captain skill" },
] as const;
export type Stage = (typeof BLUEPRINT)[number]["stage"];

export function stageOfTag(tag: string): Stage {
  const [kind, name] = tag.split(":");
  if (kind === "review") return "Review";
  if (kind === "send-back") return "Captain";
  if (kind === "skipped-skill" || kind === "skipped-step") {
    if (name === "review") return "Review";
    if (name === "release-captain") return "Captain";
    return "Stage release";
  }
  return "Session";
}

export function stageFailures(db: DatabaseSync) {
  const rows = db
    .prepare("SELECT DISTINCT v.tag, s.session FROM verdicts v JOIN scored s USING (repo, number)")
    .all() as { tag: string; session: string }[];
  const sessions = new Map<Stage, Set<string>>();
  for (const { tag, session } of rows) {
    const stage = stageOfTag(tag);
    sessions.set(stage, (sessions.get(stage) ?? new Set()).add(session));
  }
  const counts = new Map([...sessions].map(([stage, set]) => [stage, set.size]));
  const worst = Math.max(...counts.values(), 0);
  return { counts, isWorst: (stage: Stage) => worst > 0 && counts.get(stage) === worst };
}
