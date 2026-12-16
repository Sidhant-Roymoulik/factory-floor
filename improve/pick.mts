// improve/loop.md step 1: the runs to score this week, and the backlog left behind.
import { query } from "../files/.claude/skills/telemetry-query/telemetry-query.mts";

export const WINDOW_DAYS = 60;
export const PER_WEEK = 30;

const unscored = `from prs p left join scored s using (repo, number)
where s.number is null and p.session is not null and p.state in ('merged', 'closed')`;

export function statements(now: number) {
  const cutoff = now - WINDOW_DAYS * 86_400_000;
  return [
    // Oldest first, so a run is scored before it ages out of the window.
    `select p.repo, p.number, p.session, p.url, p.created_at,
  (select max(q.created_at) from prs q where q.session = p.session
    and q.created_at < p.created_at) as span_from,
  (select min(q.created_at) from prs q where q.session = p.session
    and q.created_at > p.created_at) as span_to
${unscored} and p.created_at >= ${cutoff}
order by p.created_at limit ${PER_WEEK}`,
    `select count(case when p.created_at >= ${cutoff} then 1 end) as unscored,
  count(case when p.created_at < ${cutoff} then 1 end) as aged_out
${unscored}`,
  ];
}

type Result = { rows: Record<string, unknown>[] };

export function summarize([picked, counts]: Result[]) {
  const runs = picked.rows;
  const { unscored, aged_out } = counts.rows[0] as { unscored: number; aged_out: number };
  const waiting = unscored - runs.length;
  return {
    runs,
    backlog: {
      waiting,
      aged_out,
      say:
        `${waiting} unscored runs wait for next week, ${aged_out} aged out unscored` +
        (waiting > 0 || aged_out > 0 ? `: ${PER_WEEK} a week is too few.` : "."),
    },
  };
}

async function main() {
  const base = process.env.FACTORY_TELEMETRY_URL;
  if (!base) throw new Error("FACTORY_TELEMETRY_URL must name the collector");
  const results = (await query(
    base,
    statements(Date.now()),
    PER_WEEK,
    process.env.FACTORY_TELEMETRY_TOKEN,
  )) as unknown as Result[];
  console.log(JSON.stringify(summarize(results), null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
