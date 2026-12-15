import {
  costBy,
  mergedPrs,
  patterns,
  repos,
  summary,
  timeline,
  weeklyCostPerPr,
} from "./metrics.ts";
import type { DatabaseSync } from "node:sqlite";
import type { MergedPr, Pattern, Span, stagesOf } from "./metrics.ts";

type Stages = ReturnType<typeof stagesOf>;
type Summary = ReturnType<typeof summary>;
type Page = { login: string; days: number; now?: number };

const DAY = 86_400_000;
export const RANGES = [7, 30, 90];
const STAGES: [keyof Stages, string][] = [
  ["working", "Working"],
  ["review", "Review and proof"],
  ["queue", "Captain queue"],
  ["deploy", "Deploy"],
];

const esc = (value: unknown) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (v: number | null | undefined) => (v == null ? "—" : `$${v.toFixed(2)}`);
const pct = (v: number | null | undefined) => (v == null ? "—" : `${Math.round(v * 100)}%`);
const num = (v: number | null | undefined) =>
  v == null ? "—" : Number.isInteger(v) ? String(v) : v.toFixed(1);

export function duration(ms: number | null | undefined) {
  if (ms == null) return "—";
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ${minutes % 60}m` : `${Math.round(hours / 24)}d`;
}

const CSS = `
.ft{--ground:light-dark(#f3f4f6,#0d1015);--surface:light-dark(#f9fafb,#13171d);--card:light-dark(#fff,#181d24);--rule:light-dark(#e1e4e8,#262d37);--rule-strong:light-dark(#c4c9d1,#3a434f);--inner:light-dark(#eceef1,#20262e);--ink:light-dark(#111418,#e6e9ee);--muted:light-dark(#5a6270,#98a2b0);--accent:light-dark(#257de0,#338ced);--link:light-dark(#1b64be,#6aabf1);--tint:light-dark(#e8f1fc,#142335);--tint-border:light-dark(#b6d5f8,#1f3d60);--ok:light-dark(#1d6b2c,#56c26a);--ok-bg:light-dark(#e9f5ec,#12241a);--ok-border:light-dark(#b9dcc1,#24452f);--live:light-dark(#b34d12,#e76624);--live-bg:light-dark(#fdf0e8,#2c1a10);--live-border:light-dark(#f4c9ad,#573019);--s1:light-dark(#9dc8f7,#b6d5f8);--s2:light-dark(#519ced,#6aabf1);--s3:light-dark(#2370cd,#338ced);--s4:light-dark(#0f4a96,#1b64be);color-scheme:light dark;background:var(--ground);color:var(--ink);font-family:Inter,ui-sans-serif,system-ui,sans-serif;min-height:100vh;margin:0}
h1,h2,.brand{font-family:"Space Grotesk",ui-sans-serif,system-ui,sans-serif;letter-spacing:-.01em;margin:0}
.num{font-family:"JetBrains Mono",ui-monospace,monospace;letter-spacing:-.02em}
a{color:var(--link);text-decoration:none}a:hover{text-decoration:underline}
header{background:var(--surface);border-bottom:1px solid var(--rule)}
.bar{max-width:1280px;margin:0 auto;padding:14px 24px;display:flex;flex-wrap:wrap;gap:12px 24px;align-items:center}
main{max-width:1280px;margin:0 auto;padding:24px;display:flex;flex-direction:column;gap:24px}
.lbl{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
.card{background:var(--card);border:1px solid var(--rule);border-radius:14px;padding:20px;display:flex;flex-direction:column;gap:12px;min-width:0}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}
.kpi{padding:16px;gap:6px}.kpi .num{font-size:30px;font-weight:700;line-height:1.1}
.note{font-size:12px;color:var(--muted);margin:0}
.row2{display:flex;flex-wrap:wrap;gap:24px;align-items:flex-start}.wide{flex:999 1 560px}.narrow{flex:1 1 360px}
.chip{font-size:13px;font-weight:600;padding:6px 14px;border-radius:999px;background:var(--card);border:1px solid var(--rule-strong);color:var(--muted)}
.chip[aria-current]{background:var(--tint);border-color:var(--tint-border);color:var(--link)}
.seg{display:flex;border:1px solid var(--rule-strong);border-radius:10px;overflow:hidden}
.seg a{font-size:13px;font-weight:600;padding:6px 12px;color:var(--muted);background:var(--card)}
.seg a+a{border-left:1px solid var(--rule-strong)}.seg a[aria-current]{background:var(--tint);color:var(--link)}
.stack{display:flex;gap:2px;height:22px}.stack span{display:block;height:100%;border-radius:4px}
.legend{display:flex;flex-wrap:wrap;gap:14px;font-size:12px;color:var(--muted)}
.legend span{display:inline-flex;align-items:center;gap:6px}.sw{width:10px;height:10px;border-radius:3px}
.meter{height:8px;background:var(--inner);border-radius:4px}.meter div{height:8px;background:var(--accent);border-radius:4px}
.scroll{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;padding:10px 12px}td{padding:10px 12px;border-top:1px solid var(--inner);white-space:nowrap}
.pill{font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;border:1px solid}
.auto{background:var(--ok-bg);color:var(--ok);border-color:var(--ok-border)}
.look{background:var(--tint);color:var(--link);border-color:var(--tint-border)}
.go-ahead{background:var(--live-bg);color:var(--live);border-color:var(--live-border)}
.lane{position:relative;height:28px;background:var(--surface);border:1px solid var(--inner);border-radius:6px}
.lane span{position:absolute;top:6px;height:16px;border-radius:4px;min-width:2px}
.lanes{display:grid;grid-template-columns:150px minmax(0,1fr);gap:8px 12px;align-items:center}
.stagecell{min-width:180px}
.leadrow{display:grid;grid-template-columns:110px minmax(0,1fr) 70px;gap:12px;align-items:center}
@media (max-width:640px){
.lanes{grid-template-columns:minmax(0,1fr);gap:4px}
.leadrow{grid-template-columns:minmax(0,1fr) auto}.leadrow .stack{grid-column:1/-1;grid-row:2}
.cols span:nth-child(odd){visibility:hidden}
table,tbody,tr,td{display:block}thead{display:none}
tr{border-top:1px solid var(--inner);padding:8px 12px}td{border:0;padding:3px 0;display:flex;justify-content:space-between;gap:12px;white-space:normal}
td::before{content:attr(data-label);font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
td>div{flex:1;max-width:60%}.stagecell{min-width:0}}
.cols{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:10px}
`;

const FONTS =
  "https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500..700&family=Inter:wght@400..700&family=JetBrains+Mono:wght@500..700&display=swap";

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><link rel="stylesheet" href="${FONTS}"><style>${CSS}</style></head>
<body class="ft">${body}</body></html>`;
}

function header({ login, days, path }: { login: string; days: number; path: string }) {
  const ranges = RANGES.map(
    (d) =>
      `<a href="${esc(path)}?days=${d}"${d === days ? ' aria-current="true"' : ""}>${d} days</a>`,
  ).join("");
  return `<header><div class="bar"><div style="display:flex;align-items:center;gap:10px;flex:1 1 auto">
<span class="brand" style="font-weight:700;font-size:18px">Factory telemetry</span></div>
<nav class="seg" aria-label="Time range">${ranges}</nav>
<div style="display:flex;align-items:center;gap:8px;font-size:13px;color:var(--muted)"><span>${esc(login)}</span>
<form method="post" action="/auth/logout" style="margin:0"><button class="chip" style="font-size:12px;padding:4px 10px;cursor:pointer">Sign out</button></form></div></div></header>`;
}

function tabs(all: string[], current: string | null, days: number) {
  const tab = (href: string, label: string, on: boolean) =>
    `<a class="chip" href="${esc(href)}?days=${days}"${on ? ' aria-current="page"' : ""}>${esc(label)}</a>`;
  return `<nav aria-label="Projects" style="display:flex;flex-wrap:wrap;gap:8px">${tab("/", "Overall", !current)}${all
    .map((r) => tab(`/p/${r}`, r.split("/")[1], r === current))
    .join("")}</nav>`;
}

function kpis(s: Summary, extra: [string, string, string]) {
  const tiles = [
    ["Merged PRs", String(s.merged), `in range`],
    ["Cost per merged PR", usd(s.costPerPr), "median, estimated"],
    ["Lead time", duration(s.lead), "median, session start → deployed"],
    ["Send-back rate", pct(s.sendBackRate), "PRs sent back at least once"],
    extra,
  ];
  return `<section class="kpis" aria-label="Headline numbers">${tiles
    .map(
      ([label, value, note]) =>
        `<div class="card kpi"><span class="lbl">${esc(label)}</span><span class="num">${esc(value)}</span><span class="note">${esc(note)}</span></div>`,
    )
    .join("")}</section>`;
}

const legend = () =>
  `<div class="legend">${STAGES.map(([, name], i) => `<span><span class="sw" style="background:var(--s${i + 1})"></span>${name}</span>`).join("")}</div>`;

function stackBar(stages: Stages, height = 22) {
  const total = STAGES.reduce((sum, [key]) => sum + (stages[key] ?? 0), 0);
  if (!total) return `<div class="stack" style="height:${height}px"></div>`;
  return `<div class="stack" style="height:${height}px">${STAGES.map(([key, name], i) =>
    stages[key]
      ? `<span title="${esc(name)}: ${duration(stages[key])}" style="width:${((stages[key]! / total) * 100).toFixed(1)}%;background:var(--s${i + 1})"></span>`
      : "",
  ).join("")}</div>`;
}

function meters(title: string, entries: [string, number][], note: string) {
  const top = [...entries].sort((a, b) => b[1] - a[1]).slice(0, 8);
  const max = top[0]?.[1] ?? 0;
  return `<section class="card narrow"><h2 style="font-size:18px">${esc(title)}</h2>${top
    .map(
      ([name, cost]) => `<div style="display:flex;flex-direction:column;gap:4px">
<div style="display:flex;justify-content:space-between;font-size:13px"><span>${esc(name)}</span><span class="num" style="font-weight:700">${usd(cost)}</span></div>
<div class="meter"><div style="width:${max ? ((cost / max) * 100).toFixed(1) : 0}%"></div></div></div>`,
    )
    .join("")}<p class="note">${esc(note)}</p></section>`;
}

function table(headers: string[], rows: string[][]) {
  return `<div class="scroll"><table><thead><tr>${headers.map((h) => `<th class="lbl">${esc(h)}</th>`).join("")}</tr></thead>
<tbody>${rows.map((cells) => `<tr>${cells.map((c, i) => `<td data-label="${esc(headers[i])}">${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function patternsSection(rows: Pattern[]) {
  if (!rows.length) return "";
  return `<section class="card" style="padding:20px 8px 8px"><h2 style="font-size:18px;margin:0 12px">Repeated failures</h2>${table(
    ["Failure", "Sessions", "Share of scored", "Projects", "Last scored"],
    rows.map((p) => [
      `<span style="text-align:right;max-width:60%">${esc(p.tag)}</span>`,
      `<span class="num">${p.sessions}</span>`,
      pct(p.scored ? p.sessions / p.scored : null),
      esc(
        p.repos
          .split(",")
          .map((r) => r.split("/")[1])
          .join(", "),
      ),
      new Date(p.last_scored).toISOString().slice(0, 10),
    ]),
  )}<p class="note" style="margin:0 12px 12px">Distinct sessions with each failure, across all projects since scoring began, from the weekly scoring of finished sessions. improve/loop.md decides which get a factory PR.</p></section>`;
}

export function overview(db: DatabaseSync, { login, days, now = Date.now() }: Page) {
  const from = now - days * DAY;
  const all = repos(db);
  const s = summary(db, { from });
  const perRepo = all.map((repo) => ({ repo, s: summary(db, { from, repo }) }));
  const leadRows: [string, Summary][] = [
    ["Overall", s],
    ...perRepo.map(({ repo, s: r }): [string, Summary] => [repo.split("/")[1], r]),
  ];
  const skills = costBy(db, { from }, "skill.name");
  const body = `${header({ login, days, path: "/" })}<main>${tabs(all, null, days)}
<h1 style="font-size:30px">All projects, last ${days} days</h1>
${kpis(s, ["Spend never shipped", usd(s.unshipped), s.total ? `${pct(s.unshipped / s.total)} of all spend` : "no spend yet"])}
<div class="row2"><section class="card wide"><h2 style="font-size:18px">Lead time by stage, median per merged PR</h2>${legend()}
${leadRows
  .map(
    ([name, r]) =>
      `<div class="leadrow"><span style="font-size:13px;font-weight:600">${esc(name)}</span>${stackBar(r.stages)}<span class="num" style="text-align:right;font-weight:700">${duration(r.lead)}</span></div>`,
  )
  .join(
    "",
  )}<p class="note">Captain queue is the wait from the ready-to-ship label to the merge. Hover a segment for its time.</p></section>
${meters(
  "Cost by skill",
  [...skills].map(([k, v]): [string, number] => [k || "No skill (main thread)", v]),
  "Estimates at API prices, not your bill.",
)}</div>
<section class="card" style="padding:20px 8px 8px"><h2 style="font-size:18px;margin:0 12px">Projects</h2>${table(
    [
      "Project",
      "Merged PRs",
      "Cost / PR",
      "Lead time",
      "Send-backs",
      "Tiers auto · look · go-ahead",
      "Prompts / PR",
      "Unshipped spend",
    ],
    perRepo.map(({ repo, s: r }) => [
      `<a href="/p/${esc(repo)}?days=${days}" style="font-weight:600">${esc(repo.split("/")[1])}</a>`,
      `<span class="num">${r.merged}</span>`,
      `<span class="num">${usd(r.costPerPr)}</span>`,
      duration(r.lead),
      pct(r.sendBackRate),
      `${r.tiers.auto ?? 0} · ${r.tiers.look ?? 0} · ${r.tiers["go-ahead"] ?? 0}`,
      num(r.promptsPerPr),
      usd(r.unshipped),
    ]),
  )}</section>
${patternsSection(patterns(db))}</main>`;
  return page("Factory telemetry", body);
}

function laneSpans(spans: Span[], from: number, to: number, color: string) {
  const width = to - from || 1;
  return spans
    .map(
      (s) =>
        `<span title="${duration(s.end - s.start)}" style="left:${(((s.start - from) / width) * 100).toFixed(2)}%;width:${(((s.end - s.start) / width) * 100).toFixed(2)}%;background:${color}"></span>`,
    )
    .join("");
}

function timelineSection(db: DatabaseSync, pr: MergedPr) {
  const t = timeline(db, pr.session!);
  const from = pr.started_at ?? pr.created_at;
  const to = pr.deployed_at ?? pr.merged_at ?? from;
  const subagentTypes = [
    ...new Set(t.subagents.map((s) => (s.attrs.subagent_type as string | undefined) ?? "subagent")),
  ];
  const lanes: [string, string][] = [
    [
      "Worker session",
      laneSpans(t.working, from, to, "var(--accent)") +
        laneSpans(t.waiting, from, to, "var(--live)"),
    ],
    ...subagentTypes.map((type): [string, string] => [
      type,
      laneSpans(
        t.subagents.filter((s) => (s.attrs.subagent_type ?? "subagent") === type),
        from,
        to,
        "var(--s3)",
      ),
    ]),
  ];
  const facts = [
    [
      "Slowest tool",
      t.slowestTool
        ? `${t.slowestTool.tool} · ${t.slowestTool.runs} runs · ${duration(t.slowestTool.ms)}`
        : "—",
    ],
    ["Hooks", `${t.hooks.runs} runs · ${duration(t.hooks.ms)}`],
    ["Interventions", `${pr.prompts} prompts · ${t.permissionAsks} permission answers`],
  ];
  return `<section id="timeline" class="card"><h2 style="font-size:18px">#${pr.number} ${esc(pr.title)}: sessions over time</h2>
<div class="legend"><span><span class="sw" style="background:var(--accent)"></span>Claude working</span><span><span class="sw" style="background:var(--live)"></span>Waiting on you</span><span><span class="sw" style="background:var(--s3)"></span>Subagent</span></div>
<div class="scroll"><div class="lanes">${lanes.map(([name, spans]) => `<span style="font-size:13px;font-weight:600">${esc(name)}</span><div class="lane">${spans}</div>`).join("")}</div></div>
<div class="kpis">${facts.map(([l, v]) => `<div class="card kpi" style="padding:10px 12px"><span class="lbl">${esc(l)}</span><span style="font-size:14px;font-weight:600">${esc(v)}</span></div>`).join("")}</div></section>`;
}

export function project(
  db: DatabaseSync,
  {
    login,
    days,
    repo,
    prNumber,
    now = Date.now(),
  }: Page & { repo: string; prNumber?: number | null },
) {
  const from = now - days * DAY;
  const recent = mergedPrs(db, { from: Math.min(from, now - 56 * DAY), repo });
  const s = summary(
    db,
    { from, repo },
    recent.filter((p) => p.merged_at >= from),
  );
  const agents = costBy(db, { from, repo }, "agent.name");
  const sources = costBy(db, { from, repo }, "query_source");
  const weekly = weeklyCostPerPr(recent, now);
  const max = Math.max(...weekly.map((w) => w.value ?? 0), 0.01);
  const selected = s.prs.find((p) => p.number === prNumber) ?? s.prs.find((p) => p.session);
  const body = `${header({ login, days, path: `/p/${repo}` })}<main>${tabs(repos(db), repo, days)}
<h1 style="font-size:30px">${esc(repo.split("/")[1])}, last ${days} days</h1>
${kpis(s, ["Prompts per PR", num(s.promptsPerPr), "your messages, median"])}
<div class="row2"><section class="card wide"><h2 style="font-size:18px">Cost per merged PR, by week</h2>
<div class="cols" style="align-items:end;height:170px;border-bottom:1px solid var(--rule)">${weekly
    .map(
      (w) =>
        `<div title="${w.count} PRs" style="display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:4px;height:100%"><span style="font-size:11px;color:var(--muted)">${usd(w.value)}</span><div style="width:100%;max-width:40px;height:${Math.round(((w.value ?? 0) / max) * 130)}px;background:var(--accent);border-radius:4px 4px 0 0"></div></div>`,
    )
    .join("")}</div>
<div class="cols" style="font-size:11px;color:var(--muted);text-align:center">${weekly
    .map((w) => `<span>${new Date(w.from).toISOString().slice(5, 10)}</span>`)
    .join("")}</div></section>
${meters(
  "Cost by who did the work",
  agents.size > 1 || !agents.has("")
    ? [...agents].map(([k, v]): [string, number] => [k || "Main session", v])
    : [...sources],
  "Named subagents need OTEL_LOG_TOOL_DETAILS=1; custom ones show as custom.",
)}</div>
<section class="card" style="padding:20px 8px 8px"><div style="margin:0 12px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px"><h2 style="font-size:18px">Merged PRs</h2>${legend()}</div>${table(
    ["PR", "Title", "Tier", "Stages", "Lead time", "Cost", "Prompts", "Sent back"],
    s.prs.map((p) => [
      `<a href="/p/${esc(repo)}?days=${days}&amp;pr=${p.number}#timeline" style="font-weight:600">#${p.number}</a>`,
      `<a href="${esc(p.url)}">${esc(p.title)}</a>`,
      p.tier ? `<span class="pill ${esc(p.tier)}">${esc(p.tier)}</span>` : "—",
      `<div class="stagecell">${stackBar(p.stages, 12)}</div>`,
      duration(p.lead),
      `<span class="num">${usd(p.cost)}</span>`,
      num(p.prompts),
      p.send_backs ? String(p.send_backs) : "—",
    ]),
  )}</section>
${selected?.session ? timelineSection(db, selected) : ""}</main>`;
  return page(`Factory telemetry: ${repo}`, body);
}

export function signInPage() {
  return page(
    "Factory telemetry",
    `<main style="min-height:80vh;justify-content:center;align-items:center"><div class="card" style="align-items:center;gap:16px;padding:32px">
<h1 style="font-size:24px">Factory telemetry</h1><a class="chip" href="/auth/login" style="background:var(--accent);color:#fff;border-color:var(--accent)">Sign in with GitHub</a></div></main>`,
  );
}
