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
  idle: string | null;
  cost: number | null;
  prompts: number | null;
  share_from: number | null;
  share_to: number | null;
};
export type MergedPr = PrRecord & ReturnType<typeof timesOf>;
type CostRow = { key: string; repo: string | null; cost: number };
export type Span = { name: string; start: number; end: number; attrs: Record<string, unknown> };

const DAY = 86_400_000;
/** A gap between a session's events longer than this counts as waiting, not active. */
export const IDLE = 15 * 60_000;
const COST = "claude_code.cost.usage";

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
    working: gap(pr.started_at, pr.created_at),
    review: gap(pr.created_at, pr.ready_at),
    queue: gap(pr.ready_at, pr.merged_at),
    deploy: gap(pr.merged_at, pr.deployed_at),
  };
}

export function leadOf(pr: Partial<PrRecord>) {
  return gap(pr.started_at ?? pr.created_at, pr.deployed_at ?? pr.merged_at);
}

type Stages = ReturnType<typeof stagesOf>;

function waitingOf(pr: Partial<PrRecord>, stages: Stages): Stages {
  const [working, review]: (number | null)[] = JSON.parse(pr.idle ?? "[null,null]");
  const inSession = (stage: number | null, idle: number | null) =>
    stage == null || pr.started_at == null ? null : (idle ?? 0);
  return {
    working: inSession(stages.working, working),
    review: inSession(stages.review, review),
    queue: stages.queue && 0,
    deploy: stages.deploy && 0,
  };
}

function timesOf(pr: PrRecord) {
  const stages = stagesOf(pr);
  const waiting = waitingOf(pr, stages);
  const active = (key: "working" | "review") => (stages[key] ?? 0) - (waiting[key] ?? 0);
  return {
    stages,
    waiting,
    lead: leadOf(pr),
    active: pr.started_at == null ? null : active("working") + active("review"),
  };
}

const repoClause = (repo: Range["repo"]) => (repo ? "AND repo = :repo" : "");
const params = (from: number, repo: Range["repo"]): Record<string, SQLInputValue> =>
  repo ? { from, repo } : { from };

const SHARES = `starts AS (SELECT repo, number, session, created_at, merged_at, state,
    COALESCE(CASE WHEN LAG(merged_at) OVER opened <= created_at THEN LAG(merged_at) OVER opened
      ELSE LAG(created_at) OVER opened END, 0) AS share_from
    FROM prs p WHERE session IS NOT NULL AND (state <> 'closed' OR created_at >= COALESCE(
      (SELECT COALESCE(q.merged_at, ${Number.MAX_SAFE_INTEGER}) FROM prs q
        WHERE q.session = p.session AND q.state <> 'closed'
        ORDER BY q.created_at DESC, q.repo DESC, q.number DESC LIMIT 1), 0))
    WINDOW opened AS (PARTITION BY session ORDER BY created_at, repo, number)),
  shares AS (SELECT *, LEAD(share_from, 1, ${Number.MAX_SAFE_INTEGER}) OVER
    (PARTITION BY session ORDER BY created_at, repo, number) AS share_to FROM starts)`;
const SESSION_END = "MAX(s.created_at, COALESCE(s.ready_at, s.created_at))";
const STARTED = `started AS MATERIALIZED (SELECT s.*, COALESCE(
    (SELECT MIN(ts) FROM events e WHERE e.session = s.session AND e.name = 'user_prompt'
      AND e.ts > s.share_from AND e.ts <= s.created_at),
    (SELECT MIN(ts) FROM events e WHERE e.session = s.session
      AND e.ts > s.share_from AND e.ts <= s.created_at)) AS started_at
    FROM picked s)`;
const idleWithin = (from: string, to: string) => `SUM(MAX(0, MIN(next, ${to}) - MAX(ts, ${from})))`;
const IDLE_BY_STAGE = `(SELECT json_array(${idleWithin("s.started_at", "s.created_at")},
    ${idleWithin("s.created_at", SESSION_END)})
  FROM (SELECT ts, LEAD(ts, 1, ${SESSION_END}) OVER (ORDER BY ts) AS next FROM events e
    WHERE e.session = s.session AND e.ts >= s.started_at AND e.ts <= ${SESSION_END})
  WHERE next - ts > ${IDLE})`;

export function mergedPrs(db: DatabaseSync, { from, repo }: Range): MergedPr[] {
  const rows = db
    .prepare(
      `WITH ${SHARES},
      picked AS (SELECT p.*, share_from, share_to FROM prs p LEFT JOIN shares USING (repo, number)
        WHERE p.merged_at >= :from ${repoClause(repo)}),
      ${STARTED}
      SELECT s.*, ${IDLE_BY_STAGE} AS idle,
        (SELECT SUM(value) FROM points pt WHERE pt.session = s.session AND pt.metric = '${COST}'
          AND pt.ts > s.share_from AND pt.ts <= s.share_to) AS cost,
        (SELECT SUM(e.name = 'user_prompt') FROM events e WHERE e.session = s.session
          AND e.ts > s.share_from AND e.ts <= s.share_to) AS prompts
      FROM started s ORDER BY s.merged_at DESC`,
    )
    .all(params(from, repo)) as unknown as PrRecord[];
  return rows.map((pr) => ({ ...pr, ...timesOf(pr) }));
}

function costGroups(db: DatabaseSync, { from, repo }: Range, key: string) {
  const rows = db
    .prepare(
      `WITH ${SHARES}
      SELECT ${key} AS key, COALESCE(t.repo, s.repo) AS repo, SUM(t.value) AS cost
      FROM points t LEFT JOIN shares s
        ON s.session = t.session AND t.ts > s.share_from AND t.ts <= s.share_to
      WHERE t.metric = '${COST}' AND t.ts >= :from GROUP BY 1, 2`,
    )
    .all({ from }) as unknown as CostRow[];
  return rows.filter((row) => !repo || row.repo === repo);
}

export const spend = (db: DatabaseSync, from: number) =>
  costGroups(
    db,
    { from },
    "CASE WHEN s.state IN ('merged', 'open') THEN s.state ELSE 'unshipped' END",
  );

export const costOf = (rows: CostRow[]) => rows.reduce((sum, r) => sum + r.cost, 0);

export function summary(
  db: DatabaseSync,
  { from, repo }: Range,
  prs = mergedPrs(db, { from, repo }),
  allSpend = spend(db, from),
) {
  const spent = allSpend.filter((r) => !repo || r.repo === repo);
  const stages = {
    working: median(prs.map((p) => p.stages.working)),
    review: median(prs.map((p) => p.stages.review)),
    queue: median(prs.map((p) => p.stages.queue)),
    deploy: median(prs.map((p) => p.stages.deploy)),
  };
  const waiting = (key: keyof typeof stages) => {
    const idle = median(prs.map((p) => p.waiting[key]));
    return idle && Math.min(idle, stages[key] ?? 0);
  };
  return {
    prs,
    merged: prs.length,
    costPerPr: median(prs.map((p) => p.cost)),
    lead: median(prs.map((p) => p.lead)),
    sendBackRate: prs.length ? prs.filter((p) => p.send_backs > 0).length / prs.length : null,
    promptsPerPr: median(prs.map((p) => p.prompts)),
    total: costOf(spent),
    unshipped: costOf(spent.filter((r) => r.key === "unshipped")),
    inOpenPrs: costOf(spent.filter((r) => r.key === "open")),
    stages,
    waiting: {
      working: waiting("working"),
      review: waiting("review"),
      queue: waiting("queue"),
      deploy: waiting("deploy"),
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

// Claude Code records every permission check, most of them settled by config or a hook.
const USER_ANSWERED = "json_extract(attrs, '$.source') LIKE 'user%'";

export function timeline(
  db: DatabaseSync,
  { session, share_from, share_to }: Pick<PrRecord, "session" | "share_from" | "share_to">,
) {
  const share = [session, share_from, share_to];
  const spans = db
    .prepare(
      `SELECT name, max(start, :from) AS start, min(end, :to) AS end, attrs
       FROM spans WHERE session = :session AND end > :from AND start <= :to
         AND (name IN ('claude_code.interaction', 'claude_code.tool')
           OR (name = 'claude_code.tool.blocked_on_user' AND ${USER_ANSWERED}))
       ORDER BY start`,
    )
    .all({ session, from: share_from, to: share_to })
    .map((s): Span => ({ ...(s as Omit<Span, "attrs">), attrs: JSON.parse(s.attrs as string) }));
  const tools = db
    .prepare(
      `SELECT tool, COUNT(*) AS runs,
         SUM(json_extract(attrs, '$.duration_ms')) AS ms
       FROM events WHERE session = ? AND ts > ? AND ts <= ? AND name = 'tool_result' GROUP BY tool ORDER BY ms DESC LIMIT 1`,
    )
    .get(...share) as { tool: string; runs: number; ms: number } | undefined;
  const hooks = db
    .prepare(
      `SELECT COUNT(*) AS runs, SUM(json_extract(attrs, '$.duration_ms')) AS ms
       FROM events WHERE session = ? AND ts > ? AND ts <= ? AND name = 'hook_execution_complete'`,
    )
    .get(...share) as { runs: number; ms: number | null };
  const asks = db
    .prepare(
      `SELECT COUNT(*) AS n FROM events WHERE session = ? AND ts > ? AND ts <= ? AND name = 'tool_decision'
         AND ${USER_ANSWERED}`,
    )
    .get(...share) as { n: number };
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
      `WITH ${SHARES},
      picked AS (SELECT p.*, share_from FROM prs p LEFT JOIN shares USING (repo, number)
        WHERE true ${repoClause(repo)} ORDER BY p.updated_at DESC LIMIT :limit),
      ${STARTED}
      SELECT * FROM started ORDER BY updated_at DESC`,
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
