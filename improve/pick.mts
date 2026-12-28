import { query } from "../files/.claude/skills/telemetry-query/telemetry-query.mts";
import { RETENTION } from "../telemetry/db.ts";
import { MAX_ROWS } from "../telemetry/query.ts";

const DAY = 86_400_000;
// A run is scored from its events, which begin before its PR opens, so the window ends a week
// before the collector deletes them.
export const WINDOW_DAYS = RETENTION.rowDays - 7;

const unscored = `from prs p left join scored s using (repo, number)
where s.number is null and p.session is not null and p.state in ('merged', 'closed')`;

export function statements(now: number) {
  const cutoff = now - WINDOW_DAYS * DAY;
  return [
    `select p.repo, p.number, p.session, p.url, p.created_at,
  (select max(q.created_at) from prs q where q.session = p.session
    and q.created_at < p.created_at) as span_from,
  (select min(q.created_at) from prs q where q.session = p.session
    and q.created_at > p.created_at) as span_to
${unscored} and p.created_at >= ${cutoff}
order by p.created_at`,
    `select count(*) as aged_out
${unscored} and p.created_at < ${cutoff} and p.created_at >= ${cutoff - 7 * DAY}`,
  ];
}

type Result = { sql: string; rows: Record<string, unknown>[]; truncated?: boolean };

type Synced = { repo: string; synced_at: number | null; fresh: boolean };

async function syncWarning(base: string, token: string | undefined, fetchImpl: typeof fetch) {
  const missing = "so finished runs may be missing from this pick";
  try {
    const res = await fetchImpl(new URL("/sync", base), {
      method: "POST",
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
    const { repos } = (await res.json()) as { repos: Synced[] };
    const stale = repos
      .filter((r) => !r.fresh)
      .map(({ repo, synced_at }) =>
        synced_at === null
          ? `${repo} (never synced)`
          : `${repo} (last synced ${new Date(synced_at).toISOString()})`,
      );
    return stale.length
      ? `The collector's PR list is not fresh for ${stale.join(", ")}, ${missing}.`
      : null;
  } catch (error) {
    return `The collector's PR sync did not finish (${(error as Error).message}), ${missing}.`;
  }
}

export function summarize([picked, counts]: Result[], notFresh: string | null = null) {
  if (picked.truncated)
    throw new Error("More unscored runs than the collector returns in one query");
  const { aged_out } = counts.rows[0] as { aged_out: number };
  const aged =
    aged_out > 0
      ? `${aged_out} runs aged out of the ${WINDOW_DAYS}-day window unscored this week.`
      : "No run aged out unscored this week.";
  return { runs: picked.rows, aged_out, say: notFresh ? `${aged} ${notFresh}` : aged };
}

export async function pick(
  base: string,
  token: string | undefined,
  now: number,
  fetchImpl: typeof fetch = fetch,
) {
  const notFresh = await syncWarning(base, token, fetchImpl);
  const results = (await query(base, statements(now), MAX_ROWS, token, fetchImpl)) as Result[];
  return summarize(results, notFresh);
}

async function main() {
  const base = process.env.FACTORY_TELEMETRY_URL;
  if (!base) throw new Error("FACTORY_TELEMETRY_URL must name the collector");
  const picked = await pick(base, process.env.FACTORY_TELEMETRY_TOKEN, Date.now());
  console.log(JSON.stringify(picked, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
