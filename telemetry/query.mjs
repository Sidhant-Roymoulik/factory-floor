const READ_START = /^\s*(select|with|explain)\b/i;
const OUTSIDE_THE_DATABASE = /\b(attach|detach|pragma)\b/i;
export const MAX_ROWS = 5000;

export function readOnlyProblem(sql) {
  if (typeof sql !== "string" || !sql.trim()) return "sql is required";
  if (!READ_START.test(sql)) return "only SELECT, WITH or EXPLAIN";
  if (OUTSIDE_THE_DATABASE.test(sql))
    return "ATTACH, DETACH and PRAGMA are refused, even inside strings";
  return null;
}

export function runQuery(db, sql, limit = 200) {
  const problem = readOnlyProblem(sql);
  if (problem) return { error: problem };
  const cap = Math.min(Math.max(1, Number(limit) || 200), MAX_ROWS);
  const rows = [];
  try {
    for (const row of db.prepare(sql).iterate()) {
      if (rows.length === cap) return { rows, truncated: true };
      rows.push(row);
    }
  } catch (error) {
    return { error: error.message };
  }
  return { rows, truncated: false };
}
