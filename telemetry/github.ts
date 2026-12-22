import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { TAG } from "./db.ts";
import { sessionKey } from "./ingest.ts";

type Gh = Record<string, any>;
export type Get = (path: string) => Promise<any>;

export const READY_LABEL = "ready-to-ship";
export const FIX_LABEL = "factory-improvement";
const API = "https://api.github.com";

const time = (iso: string | null | undefined) => (iso ? Date.parse(iso) : null);

export function sessionFromBody(body: string | null = "") {
  const ids = [...(body ?? "").matchAll(/https:\/\/claude\.ai\/code\/(session_[A-Za-z0-9]+)/g)];
  return ids.length ? sessionKey(ids.at(-1)![1]) : null;
}

export function tierFromBody(body: string | null = "") {
  return (body ?? "").match(/\*\*Tier:\*\*\s*(auto|look|go-ahead)/i)?.[1].toLowerCase() ?? null;
}

// The failure a loop PR fixes: the `Tag: <tag>` line that starts its body, bare or written as the
// list item improve/loop.md shows.
export function fixTag(pr: Gh) {
  if (!pr.labels?.some((l: Gh) => l.name === FIX_LABEL)) return null;
  const tag = (pr.body ?? "").match(/^(?:- )?(`?)Tag: ([^\s`]+)\1\r?(?:\n|$)/)?.[2];
  return tag && TAG.test(tag) ? tag : null;
}

export function prRow(repo: string, pr: Gh, events: Gh[]): Record<string, SQLInputValue> {
  const merged = time(pr.merged_at);
  const readyEvents = events.filter((e) => e.label?.name === READY_LABEL);
  const labeled = readyEvents.filter((e) => e.event === "labeled").map((e) => time(e.created_at)!);
  const sendBacks = readyEvents.filter(
    (e) => e.event === "unlabeled" && (merged === null || time(e.created_at)! < merged),
  ).length;
  return {
    repo,
    number: pr.number,
    title: pr.title,
    url: pr.html_url,
    session: sessionFromBody(pr.body),
    tier: tierFromBody(pr.body),
    createdAt: time(pr.created_at),
    readyAt: labeled.length ? Math.max(...labeled) : null,
    mergedAt: merged,
    mergeSha: merged ? pr.merge_commit_sha : null,
    sendBacks,
    state: merged ? "merged" : pr.state,
    updatedAt: time(pr.updated_at),
    fixTag: fixTag(pr),
  };
}

export function deployTime(runs: Gh[], deployWorkflow: RegExp) {
  const deploy = runs.find((r) => r.conclusion === "success" && deployWorkflow.test(r.name ?? ""));
  return deploy ? time(deploy.updated_at) : null;
}

export function githubClient(token: string, fetchImpl: typeof fetch = fetch): Get {
  return async (path) => {
    const res = await fetchImpl(`${API}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "factory-telemetry",
      },
    });
    if (!res.ok)
      throw Object.assign(new Error(`GitHub ${path}: ${res.status}`), { status: res.status });
    return res.json();
  };
}

async function allPages(get: Get, path: string) {
  const items: Gh[] = [];
  for (let page = 1; ; page++) {
    const batch = await get(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

const pullEvents = (get: Get, repo: string, number: number) =>
  allPages(get, `/repos/${repo}/issues/${number}/events`);

async function changedPulls(get: Get, repo: string, since: number) {
  const pulls: Gh[] = [];
  for (let page = 1; ; page++) {
    const batch = await get(
      `/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`,
    );
    const fresh = batch.filter((p: Gh) => time(p.updated_at)! >= since);
    pulls.push(...fresh);
    if (batch.length < 100 || fresh.length < batch.length) return pulls;
  }
}

// The commit a closed PR landed as when the release captain pushed it to `main`, which GitHub doesn't
// mark merged; improve/loop.md defines it. Its committer date stands in for the merge time: a
// commit made by the landing's rebase, so minutes before the push. Null for a dropped PR.
async function pushLanding(get: Get, repo: string, number: number) {
  const comments = await allPages(get, `/repos/${repo}/issues/${number}/comments`);
  const sha = comments
    .filter((c) => c.author_association === "OWNER")
    .map((c) => c.body?.match(/^Landed on main as ([0-9a-f]{7,40})/)?.[1])
    .findLast(Boolean);
  if (!sha) return null;
  const compared = await get(`/repos/${repo}/compare/main...${sha}`).catch((error) => {
    if (error.status === 404) return null; // no such commit
    throw error;
  });
  if (!["behind", "identical"].includes(compared?.status)) return null;
  // A commit on `main` is its own merge base with it.
  const { sha: full, commit } = compared.merge_base_commit;
  return { merged_at: commit.committer.date, merge_commit_sha: full };
}

// One PR's failed lookup leaves it for the next sync and doesn't hold up the rest.
async function syncPushLandings(
  db: DatabaseSync,
  get: Get,
  repo: string,
  now: number,
  store: (pr: Gh, events: Gh[]) => void,
) {
  const closed = db
    .prepare(
      "SELECT number FROM prs WHERE repo = ? AND state = 'closed' AND landing_checked_at IS NULL",
    )
    .all(repo) as { number: number }[];
  const checked = db.prepare("UPDATE prs SET landing_checked_at = ? WHERE repo = ? AND number = ?");
  let failed: unknown;
  for (const { number } of closed) {
    try {
      const landing = await pushLanding(get, repo, number);
      if (landing) {
        const pr = await get(`/repos/${repo}/pulls/${number}`);
        store({ ...pr, ...landing }, await pullEvents(get, repo, number));
      }
      checked.run(now, repo, number);
    } catch (error) {
      failed ??= error;
    }
  }
  if (failed) throw failed;
}

// When a merged fix reached its own repo: the last factory sync as of the merge. Never `merged_at`,
// which GitHub records just after it stamps the PR's own commits (improve/loop.md).
async function syncFixTimes(db: DatabaseSync, get: Get, repo: string) {
  const fixes = db
    .prepare(
      `SELECT number, merge_sha FROM prs WHERE repo = ? AND fix_tag IS NOT NULL
         AND merge_sha IS NOT NULL AND fix_synced_at IS NULL`,
    )
    .all(repo);
  const store = db.prepare("UPDATE prs SET fix_synced_at = ? WHERE repo = ? AND number = ?");
  for (const fix of fixes) {
    const [last] = await get(
      `/repos/${repo}/commits?path=.claude/factory.lock&sha=${fix.merge_sha}&per_page=1`,
    );
    store.run(time(last?.commit.committer.date), repo, fix.number as number);
  }
}

// GitHub's times are whole seconds on its own clock, so a PR closed just after the last sync read it
// can look older than that sync.
const OVERLAP = 60_000;
const DEPLOY_WAIT = 3 * 86_400_000;
export const DEFAULT_DEPLOY_WORKFLOW = /deploy/i;

export async function syncRepo(
  db: DatabaseSync,
  get: Get,
  repo: string,
  now = Date.now(),
  deployWorkflow = DEFAULT_DEPLOY_WORKFLOW,
) {
  const since =
    (db.prepare("SELECT synced_at FROM sync WHERE repo = ?").get(repo)?.synced_at as
      number | undefined) ?? 0;
  const upsert = db.prepare(`INSERT INTO prs (repo, number, title, url, session, tier, created_at,
      ready_at, merged_at, merge_sha, send_backs, state, updated_at, fix_tag)
    VALUES (:repo, :number, :title, :url, :session, :tier, :createdAt, :readyAt, :mergedAt,
      :mergeSha, :sendBacks, :state, :updatedAt, :fixTag)
    ON CONFLICT (repo, number) DO UPDATE SET title = excluded.title, url = excluded.url,
      session = excluded.session, tier = excluded.tier, ready_at = excluded.ready_at,
      merged_at = excluded.merged_at, merge_sha = excluded.merge_sha,
      send_backs = excluded.send_backs, state = excluded.state, updated_at = excluded.updated_at,
      fix_tag = excluded.fix_tag, landing_checked_at = NULL`);
  const store = (pr: Gh, events: Gh[]) => upsert.run(prRow(repo, pr, events));
  // A landing is final, so a landed PR that changes again keeps it: GitHub still calls it unmerged.
  const stored = db.prepare(
    "SELECT merged_at, merge_sha FROM prs WHERE repo = ? AND number = ? AND state = 'merged'",
  );
  for (const pr of await changedPulls(get, repo, since - OVERLAP)) {
    const landed = pr.state === "closed" && !pr.merged_at && stored.get(repo, pr.number);
    const landing = landed && {
      merged_at: new Date(landed.merged_at as number).toISOString(),
      merge_commit_sha: landed.merge_sha,
    };
    store({ ...pr, ...landing }, await pullEvents(get, repo, pr.number));
  }
  const awaitingDeploy = db
    .prepare(
      `SELECT number, merge_sha FROM prs WHERE repo = ? AND merge_sha IS NOT NULL
         AND deployed_at IS NULL AND (merged_at > ? OR deploy_checked_at IS NULL)`,
    )
    .all(repo, now - DEPLOY_WAIT);
  const checked = db.prepare(
    "UPDATE prs SET deployed_at = ?, deploy_checked_at = ? WHERE repo = ? AND number = ?",
  );
  for (const pr of awaitingDeploy) {
    const runs = await get(`/repos/${repo}/actions/runs?event=push&head_sha=${pr.merge_sha}`);
    checked.run(deployTime(runs.workflow_runs, deployWorkflow), now, repo, pr.number as number);
  }
  db.prepare(
    "INSERT INTO sync (repo, synced_at) VALUES (?, ?) ON CONFLICT DO UPDATE SET synced_at = excluded.synced_at",
  ).run(repo, now);
  // Last: both read commits, which a token may not be allowed to, and a refusal must stop nothing else.
  try {
    await syncPushLandings(db, get, repo, now, store);
  } finally {
    await syncFixTimes(db, get, repo);
  }
}

export function lastSync(db: DatabaseSync) {
  return (db.prepare("SELECT MIN(synced_at) AS at FROM sync").get()?.at as number | null) ?? null;
}
