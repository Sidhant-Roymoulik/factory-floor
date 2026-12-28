---
name: telemetry-query
description: "Read-only SQL against your factory-telemetry collector: where a session's time and tokens went, cost by skill or subagent, a PR's stages, loops and send-backs. Use when asked what a session, PR or project cost, what was slow, or to check telemetry is arriving. Needs FACTORY_TELEMETRY_URL."
---

# Query factory telemetry

```sh
NODE_USE_ENV_PROXY=1 node .claude/skills/telemetry-query/telemetry-query.mts "select metric, sum(value) as v from points group by metric"
```

- One argument per statement; each runs in its own request. `--limit N` (1–5000, default 200) caps
  the rows. Output is a JSON array of `{ sql, rows, truncated }`.
- `FACTORY_TELEMETRY_URL` is the collector's origin, set on the cloud environment (or your shell
  locally). Unset means this project has no collector: say so and stop.
- The token: in a cloud session the proxy adds it (a network secret saved for the collector's host).
  Locally, set `FACTORY_TELEMETRY_TOKEN`. A `401` means neither is set.
- `NODE_USE_ENV_PROXY=1` makes Node's fetch use the session's proxy. It does nothing where there is
  none.
- The collector accepts one `SELECT`, `WITH` or `EXPLAIN` per request on a read-only connection.
  `ATTACH`, `DETACH` and `PRAGMA` are refused even inside a string literal (the `pragma_…()` table
  functions are fine). A query blocks the collector while it runs: filter on `session`, `ts`, `name`
  or `metric`, which are indexed.

## Tables

`telemetry/db.ts` in factory-floor is the schema. `attrs` is JSON: read fields with
`json_extract(attrs, '$."skill.name"')` (quote names that hold dots).

| Table      | One row per                                                                  |
| ---------- | ---------------------------------------------------------------------------- |
| `events`   | Claude Code event (`name`: `user_prompt`, `tool_result`, `api_request`, …)   |
| `points`   | metric data point, a delta (`metric`: `claude_code.cost.usage`, …): sum them |
| `spans`    | trace span (`claude_code.interaction`, `.tool`, `.tool.blocked_on_user`, …)  |
| `prs`      | pull request synced from GitHub: stage times, tier, send-backs, deploy       |
| `weekly`   | metric sums per repo and week, kept after rows age out                       |
| `raw`      | received OTLP payload, redacted like the rows; expires first                 |
| `sync`     | repo and when its PRs were last synced                                       |
| `scored`   | PR scored by factory-floor's improvement loop, clean or not                  |
| `verdicts` | failure the loop found in a scored PR: `tag`, `rule`, `evidence`, `pointer`  |
| `patterns` | view: each tag's distinct sessions, projects and the sessions scored         |
| `meta`     | `pruned_at`: when retention last ran                                         |
| `pruned`   | session that lost rows to retention; `until`: the newest one deleted         |

- `session` is the cloud session id without its `cse_`/`session_` prefix, so it equals the part
  after `session_` in a PR body's last `https://claude.ai/code/session_…` line, and `prs.session`.
  Local sessions have no `session`; use `local_session`.
- `repo` is `owner/name` from the session's origin remote; a session outside a repo has none.
- Times are milliseconds since the epoch.
- `events`, `points` and `spans` rows are deleted after `RETENTION.rowDays` (`telemetry/db.ts`), so
  a sum that reaches further back is too low: say so rather than give the figure. `pruned` names the
  cloud sessions this has touched; a local session, or a sum by time or repo, has no such mark.
  `weekly` still has a repo's totals.
- Cost is Claude Code's estimate at API prices, not the bill.

## Examples

```sql
-- this session's cost by skill
select json_extract(attrs, '$."skill.name"') as skill, round(sum(value), 2) as usd
from points where metric = 'claude_code.cost.usage' and session = '<id>' group by skill order by usd desc
-- the slowest tools in a session
select json_extract(attrs, '$.tool_name') as tool, count(*) as runs,
  sum(json_extract(attrs, '$.duration_ms')) as ms
from events where name = 'tool_result' and session = '<id>' group by tool order by ms desc
```

This session's id is `CLAUDE_CODE_REMOTE_SESSION_ID` without its prefix.
