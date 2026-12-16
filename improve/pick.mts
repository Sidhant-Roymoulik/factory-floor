import { query } from "../files/.claude/skills/telemetry-query/telemetry-query.mts";
import { MAX_ROWS } from "../telemetry/query.ts";

const DAY = 86_400_000;
export const WINDOW_DAYS = 60;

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

export function summarize([picked, counts]: Result[]) {
  if (picked.truncated)
    throw new Error("More unscored runs than the collector returns in one query");
  const { aged_out } = counts.rows[0] as { aged_out: number };
  return {
    runs: picked.rows,
    aged_out,
    say:
      aged_out > 0
        ? `${aged_out} runs aged out of the ${WINDOW_DAYS}-day window unscored this week.`
        : "No run aged out unscored this week.",
  };
}

async function main() {
  const base = process.env.FACTORY_TELEMETRY_URL;
  if (!base) throw new Error("FACTORY_TELEMETRY_URL must name the collector");
  const results = (await query(
    base,
    statements(Date.now()),
    MAX_ROWS,
    process.env.FACTORY_TELEMETRY_TOKEN,
  )) as Result[];
  console.log(JSON.stringify(summarize(results), null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exit(1);
  });
}
