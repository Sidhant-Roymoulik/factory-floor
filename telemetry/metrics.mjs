const DAY = 86_400_000;
const COST = "claude_code.cost.usage";
const SESSION_REPO =
  "COALESCE(repo, (SELECT prs.repo FROM prs WHERE prs.session = t.session LIMIT 1))";

export function median(values) {
  const sorted = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const gap = (from, to) => (from != null && to != null && to >= from ? to - from : null);

export function stagesOf(pr) {
  return {
    working: gap(pr.started_at, pr.created_at),
    review: gap(pr.created_at, pr.ready_at),
    queue: gap(pr.ready_at, pr.merged_at),
    deploy: gap(pr.merged_at, pr.deployed_at),
  };
}

export function leadOf(pr) {
  return gap(pr.started_at ?? pr.created_at, pr.deployed_at ?? pr.merged_at);
}

const repoClause = (repo) => (repo ? "AND repo = :repo" : "");
const params = (from, repo) => (repo ? { from, repo } : { from });

export function mergedPrs(db, { from, repo }) {
  return db
    .prepare(
      `SELECT p.*,
        (SELECT MIN(ts) FROM events e WHERE e.session = p.session) AS started_at,
        (SELECT SUM(value) FROM points pt WHERE pt.session = p.session AND pt.metric = '${COST}') AS cost,
        CASE WHEN p.session IS NULL THEN NULL ELSE
          (SELECT COUNT(*) FROM events e WHERE e.session = p.session AND e.name = 'user_prompt') END AS prompts
      FROM prs p WHERE merged_at >= :from ${repoClause(repo)} ORDER BY merged_at DESC`,
    )
    .all(params(from, repo))
    .map((pr) => ({ ...pr, stages: stagesOf(pr), lead: leadOf(pr) }));
}

function costGroups(db, { from, repo }, key) {
  return db
    .prepare(
      `SELECT ${key} AS key, ${SESSION_REPO} AS repo, SUM(value) AS cost FROM points t
       WHERE metric = '${COST}' AND ts >= :from GROUP BY key, repo`,
    )
    .all({ from })
    .filter((row) => !repo || row.repo === repo);
}

function spend(db, range) {
  const bySession = new Map();
  for (const { key, repo, cost } of costGroups(db, range, "session")) {
    const seen = bySession.get(key);
    bySession.set(key, { session: key, repo: seen?.repo ?? repo, cost: (seen?.cost ?? 0) + cost });
  }
  return [...bySession.values()];
}

export function summary(db, { from, repo }, prs = mergedPrs(db, { from, repo })) {
  const shipped = new Set(prs.map((p) => p.session).filter(Boolean));
  const sessions = spend(db, { from, repo });
  const total = sessions.reduce((sum, s) => sum + s.cost, 0);
  const unshipped = sessions
    .filter((s) => !shipped.has(s.session))
    .reduce((sum, s) => sum + s.cost, 0);
  return {
    prs,
    merged: prs.length,
    costPerPr: median(prs.map((p) => p.cost)),
    lead: median(prs.map((p) => p.lead)),
    sendBackRate: prs.length ? prs.filter((p) => p.send_backs > 0).length / prs.length : null,
    promptsPerPr: median(prs.map((p) => p.prompts)),
    total,
    unshipped,
    stages: {
      working: median(prs.map((p) => p.stages.working)),
      review: median(prs.map((p) => p.stages.review)),
      queue: median(prs.map((p) => p.stages.queue)),
      deploy: median(prs.map((p) => p.stages.deploy)),
    },
    tiers: countBy(prs, (p) => p.tier ?? "none"),
  };
}

const countBy = (rows, key) =>
  rows.reduce((acc, r) => ({ ...acc, [key(r)]: (acc[key(r)] ?? 0) + 1 }), {});

export function costBy(db, range, attribute) {
  return costGroups(db, range, `COALESCE(json_extract(attrs, '$."${attribute}"'), '')`).reduce(
    (acc, row) => acc.set(row.key, (acc.get(row.key) ?? 0) + row.cost),
    new Map(),
  );
}

export function repos(db) {
  return db
    .prepare(
      "SELECT repo FROM prs UNION SELECT DISTINCT repo FROM points WHERE repo IS NOT NULL ORDER BY repo",
    )
    .all()
    .map((r) => r.repo);
}

export const WATCH = { repeatedCommand: 5, compactions: 2, apiErrors: 3 };

export function watchList(db, { from, repo }) {
  const signals = db
    .prepare(
      `SELECT session, ${SESSION_REPO} AS repo, 'Same command ×' || COUNT(*) AS signal
         FROM events t WHERE name = 'tool_result' AND ts >= :from AND tool = 'Bash'
         GROUP BY session, tool_input HAVING COUNT(*) >= ${WATCH.repeatedCommand}
       UNION ALL
       SELECT session, ${SESSION_REPO}, COUNT(*) || ' compactions'
         FROM events t WHERE name = 'compaction' AND ts >= :from
         GROUP BY session HAVING COUNT(*) >= ${WATCH.compactions}
       UNION ALL
       SELECT session, ${SESSION_REPO}, COUNT(*) || ' API errors'
         FROM events t WHERE name = 'api_error' AND ts >= :from
         GROUP BY session HAVING COUNT(*) >= ${WATCH.apiErrors}`,
    )
    .all({ from });
  const sessions = spend(db, { from, repo });
  const costs = new Map(sessions.map((s) => [s.session, s.cost]));
  const prBySession = new Map(
    db
      .prepare("SELECT session, number, title FROM prs WHERE session IS NOT NULL ORDER BY number")
      .all()
      .map((p) => [p.session, { number: p.number, title: p.title }]),
  );
  const noPr = sessions
    .filter((s) => s.session && !prBySession.has(s.session))
    .map((s) => ({ session: s.session, repo: s.repo, signal: "No PR opened" }));
  return [...signals, ...noPr]
    .filter((s) => s.session && (!repo || s.repo === repo))
    .map((s) => ({ ...s, cost: costs.get(s.session) ?? 0, pr: prBySession.get(s.session) ?? null }))
    .sort((a, b) => b.cost - a.cost)
    .slice(0, 12);
}

export function weeklyCostPerPr(prs, now, weeks = 8) {
  const start = now - weeks * 7 * DAY;
  return Array.from({ length: weeks }, (_, i) => {
    const from = start + i * 7 * DAY;
    const inWeek = prs.filter((p) => p.merged_at >= from && p.merged_at < from + 7 * DAY);
    return { from, value: median(inWeek.map((p) => p.cost)), count: inWeek.length };
  });
}

export function timeline(db, session) {
  const spans = db
    .prepare(
      `SELECT name, start, end, attrs FROM spans WHERE session = ?
         AND name IN ('claude_code.interaction', 'claude_code.tool.blocked_on_user', 'claude_code.tool')
       ORDER BY start`,
    )
    .all(session)
    .map((s) => ({ ...s, attrs: JSON.parse(s.attrs) }));
  const tools = db
    .prepare(
      `SELECT tool, COUNT(*) AS runs,
         SUM(json_extract(attrs, '$.duration_ms')) AS ms
       FROM events WHERE session = ? AND name = 'tool_result' GROUP BY tool ORDER BY ms DESC LIMIT 1`,
    )
    .get(session);
  const hooks = db
    .prepare(
      `SELECT COUNT(*) AS runs, SUM(json_extract(attrs, '$.duration_ms')) AS ms
       FROM events WHERE session = ? AND name = 'hook_execution_complete'`,
    )
    .get(session);
  const asks = db
    .prepare(
      `SELECT COUNT(*) AS n FROM events WHERE session = ? AND name = 'tool_decision'
         AND json_extract(attrs, '$.source') LIKE 'user%'`,
    )
    .get(session);
  return {
    working: spans.filter((s) => s.name === "claude_code.interaction"),
    waiting: spans.filter((s) => s.name === "claude_code.tool.blocked_on_user"),
    subagents: spans.filter((s) => s.name === "claude_code.tool" && s.attrs.tool_name === "Agent"),
    slowestTool: tools ?? null,
    hooks,
    permissionAsks: asks.n,
  };
}

// A tag seen in this many distinct sessions is a recurring failure: improve/SKILL.md opens a
// factory PR for it.
export const RECURRING = 5;

export function patterns(db, limit = 10) {
  return db.prepare("SELECT * FROM patterns ORDER BY sessions DESC, tag LIMIT ?").all(limit);
}
