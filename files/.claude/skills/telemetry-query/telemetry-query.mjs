const usage =
  'usage: node telemetry-query.mjs [--limit N] "select ..." ["select ..." ...] (FACTORY_TELEMETRY_URL must name the collector)';

export function parseArgs(argv) {
  const statements = [];
  let limit = 200;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--limit") limit = Number(argv[++i]);
    else statements.push(argv[i]);
  }
  if (!statements.length || !Number.isInteger(limit) || limit < 1) throw new Error(usage);
  return { statements, limit };
}

export async function query(base, statements, limit, token, fetchImpl = fetch) {
  const results = [];
  for (const sql of statements) {
    const res = await fetchImpl(new URL("/query", base), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ sql, limit }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${res.status} on "${sql}": ${text}`);
    results.push({ sql, ...JSON.parse(text) });
  }
  return results;
}

async function main() {
  const base = process.env.FACTORY_TELEMETRY_URL;
  if (!base) throw new Error(usage);
  const { statements, limit } = parseArgs(process.argv.slice(2));
  const results = await query(base, statements, limit, process.env.FACTORY_TELEMETRY_TOKEN);
  console.log(JSON.stringify(results, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
