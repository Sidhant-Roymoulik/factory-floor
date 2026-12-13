const READ_START = /^\s*(select|with|explain)\b/i;
const WRITE_WORDS =
  /\b(insert|update|delete|replace|create|drop|alter|attach|detach|pragma|vacuum|reindex)\b/i;
export const MAX_ROWS = 5000;

export function readOnlyProblem(sql) {
  if (typeof sql !== "string" || !sql.trim()) return "sql is required";
  if (!READ_START.test(sql)) return "only SELECT, WITH or EXPLAIN";
  if (sql.replace(/;\s*$/, "").includes(";")) return "one statement per request";
  if (WRITE_WORDS.test(sql)) return "write keywords are refused, even inside strings";
  return null;
}

export function runQuery(db, sql, limit = 200) {
  const problem = readOnlyProblem(sql);
  if (problem) return { error: problem };
  const cap = Math.min(Math.max(1, Number(limit) || 200), MAX_ROWS);
  const rows = [];
  for (const row of db.prepare(sql).iterate()) {
    if (rows.length === cap) return { rows, truncated: true };
    rows.push(row);
  }
  return { rows, truncated: false };
}
