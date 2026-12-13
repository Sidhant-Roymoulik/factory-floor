import { sessionKey } from "./ingest.mjs";

export const READY_LABEL = "ready-to-ship";
const API = "https://api.github.com";

const time = (iso) => (iso ? Date.parse(iso) : null);

export function sessionFromBody(body = "") {
  const ids = [...(body ?? "").matchAll(/https:\/\/claude\.ai\/code\/(session_[A-Za-z0-9]+)/g)];
  return ids.length ? sessionKey(ids.at(-1)[1]) : null;
}

export function tierFromBody(body = "") {
  return (body ?? "").match(/\*\*Tier:\*\*\s*(auto|look|go-ahead)/i)?.[1].toLowerCase() ?? null;
}

export function prRow(repo, pr, events, runs) {
  const merged = time(pr.merged_at);
  const readyEvents = events.filter((e) => e.label?.name === READY_LABEL);
  const labeled = readyEvents.filter((e) => e.event === "labeled").map((e) => time(e.created_at));
  const sendBacks = readyEvents.filter(
    (e) => e.event === "unlabeled" && (merged === null || time(e.created_at) < merged),
  ).length;
  const deploy = runs.find((r) => r.conclusion === "success");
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
    deployedAt: deploy ? time(deploy.updated_at) : null,
    sendBacks,
    state: merged ? "merged" : pr.state,
    updatedAt: time(pr.updated_at),
  };
}

export function githubClient(token, fetchImpl = fetch) {
  return async (path) => {
    const res = await fetchImpl(`${API}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "factory-telemetry",
      },
    });
    if (!res.ok) throw new Error(`GitHub ${path}: ${res.status}`);
    return res.json();
  };
}

async function changedPulls(get, repo, since) {
  const pulls = [];
  for (let page = 1; ; page++) {
    const batch = await get(
      `/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`,
    );
    const fresh = batch.filter((p) => time(p.updated_at) >= since);
    pulls.push(...fresh);
    if (batch.length < 100 || fresh.length < batch.length) return pulls;
  }
}

const DEPLOY_WAIT = 3 * 86_400_000;

const pushRuns = async (get, repo, sha) =>
  sha ? (await get(`/repos/${repo}/actions/runs?event=push&head_sha=${sha}`)).workflow_runs : [];

export async function syncRepo(db, get, repo, now = Date.now()) {
  const since = db.prepare("SELECT synced_at FROM sync WHERE repo = ?").get(repo)?.synced_at ?? 0;
  const upsert = db.prepare(`INSERT INTO prs (repo, number, title, url, session, tier, created_at,
      ready_at, merged_at, merge_sha, deployed_at, send_backs, state, updated_at)
    VALUES (:repo, :number, :title, :url, :session, :tier, :createdAt, :readyAt, :mergedAt,
      :mergeSha, :deployedAt, :sendBacks, :state, :updatedAt)
    ON CONFLICT (repo, number) DO UPDATE SET title = excluded.title, url = excluded.url,
      session = excluded.session, tier = excluded.tier, ready_at = excluded.ready_at,
      merged_at = excluded.merged_at, merge_sha = excluded.merge_sha,
      deployed_at = excluded.deployed_at, send_backs = excluded.send_backs,
      state = excluded.state, updated_at = excluded.updated_at`);
  for (const pr of await changedPulls(get, repo, since)) {
    const events = await get(`/repos/${repo}/issues/${pr.number}/events?per_page=100`);
    const sha = pr.merged_at ? pr.merge_commit_sha : null;
    upsert.run({ ...prRow(repo, pr, events, await pushRuns(get, repo, sha)), mergeSha: sha });
  }
  const awaitingDeploy = db
    .prepare(
      "SELECT number, merge_sha FROM prs WHERE repo = ? AND merged_at > ? AND deployed_at IS NULL",
    )
    .all(repo, now - DEPLOY_WAIT);
  const setDeployed = db.prepare("UPDATE prs SET deployed_at = ? WHERE repo = ? AND number = ?");
  for (const pr of awaitingDeploy) {
    const deploy = (await pushRuns(get, repo, pr.merge_sha)).find(
      (r) => r.conclusion === "success",
    );
    if (deploy) setDeployed.run(time(deploy.updated_at), repo, pr.number);
  }
  db.prepare(
    "INSERT INTO sync (repo, synced_at) VALUES (?, ?) ON CONFLICT DO UPDATE SET synced_at = excluded.synced_at",
  ).run(repo, now);
}

export function lastSync(db) {
  return db.prepare("SELECT MIN(synced_at) AS at FROM sync").get()?.at ?? null;
}
