import {
  BLUEPRINT,
  costBy,
  IDLE,
  inbox,
  LOOP_TITLE,
  loopPrs,
  median,
  mergedPrs,
  patterns,
  recentPrs,
  repos,
  scoring,
  stageFailures,
  stageOfTag,
  summary,
  timeline,
  weeklyCostPerPr,
} from "./metrics.ts";
import type { DatabaseSync } from "node:sqlite";
import type { MergedPr, Pattern, PrRecord, Span, Stage, stagesOf } from "./metrics.ts";

type Stages = ReturnType<typeof stagesOf>;
type Summary = ReturnType<typeof summary>;
export type View = {
  login: string;
  days: number;
  repo?: string | null;
  prNumber?: number | null;
  prRepo?: string | null;
  now?: number;
};
type Ctx = Required<Omit<View, "prNumber" | "prRepo">> & {
  prNumber: number | null;
  prRepo: string | null;
  from: number;
  inbox: ReturnType<typeof inbox>;
};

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
.ft{--ground:#0e1014;--surface:#13161b;--card:#181b21;--rule:#272b33;--rule-strong:#3b414b;--inner:#21252c;--ink:#e7e9ed;--muted:#9aa1ac;--bar:#8a929e;--s1:#c4c9d1;--s2:#949ba6;--s3:#6c737e;--s4:#4a515c;--ok:#56c26a;--ok-bg:#12241a;--ok-border:#24452f;--live:#e76624;--live-bg:#2c1a10;--live-border:#573019;color-scheme:dark;background:var(--ground);color:var(--ink);font-family:Inter,ui-sans-serif,system-ui,sans-serif;min-height:100vh;margin:0}
h1,h2,.brand{font-family:"Space Grotesk",ui-sans-serif,system-ui,sans-serif;letter-spacing:-.01em;margin:0}
h1{font-size:30px}h2{font-size:18px}
.num{font-family:"JetBrains Mono",ui-monospace,monospace;letter-spacing:-.02em}
a{color:var(--ink);text-decoration:none}a:hover{text-decoration:underline}.more{font-size:13px;font-weight:600;color:var(--muted)}
.shell{display:grid;grid-template-columns:232px minmax(0,1fr);min-height:100vh;background:linear-gradient(to right,var(--surface) 231px,var(--rule) 231px 232px,transparent 232px)}
.side{position:sticky;top:0;height:100vh;overflow-y:auto;min-width:0;box-sizing:border-box;background:var(--surface);border-right:1px solid var(--rule);padding:20px 14px;display:flex;flex-direction:column;gap:22px}
.side nav{display:flex;flex-direction:column;gap:2px}
.side nav a{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 12px;border-radius:8px;font-size:14px;font-weight:500;color:var(--muted);white-space:nowrap}
.side nav a:hover{text-decoration:none;background:var(--inner)}.side nav a[aria-current]{background:var(--inner);color:var(--ink);font-weight:600}
.who{margin-top:auto;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 12px;font-size:13px;color:var(--muted)}
main{min-width:0;box-sizing:border-box;padding:28px;display:flex;flex-direction:column;gap:24px}
.lbl{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
.card{background:var(--card);border:1px solid var(--rule);border-radius:14px;padding:20px;display:flex;flex-direction:column;gap:12px;min-width:0}
.card.attn{border-color:var(--live-border)}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}
.kpi{padding:16px;gap:6px}.kpi .num{font-size:28px;font-weight:700;line-height:1.1}
.note{font-size:12px;color:var(--muted);margin:0}
.title{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px 24px;align-items:end}
.head{display:flex;justify-content:space-between;align-items:baseline;gap:12px}
.row2{display:flex;flex-wrap:wrap;gap:24px;align-items:stretch}.wide{flex:999 1 560px}.narrow{flex:1 1 360px}.half{flex:1 1 420px}
.badge{font:600 11px "JetBrains Mono",monospace;padding:2px 7px;border-radius:999px;background:var(--live);color:#140b05}
.chip{font-size:13px;font-weight:600;padding:6px 14px;border-radius:999px;background:var(--card);border:1px solid var(--rule-strong);color:var(--muted);white-space:nowrap}
.chip[aria-current]{background:var(--inner);color:var(--ink)}
.btn{font:600 13px Inter,sans-serif;padding:8px 14px;border-radius:10px;border:1px solid var(--rule-strong);background:var(--card);color:var(--ink);white-space:nowrap;cursor:pointer}
.btn.primary{background:var(--ink);border-color:var(--ink);color:var(--card)}a.btn:hover{text-decoration:none}
.stack{display:flex;gap:2px;height:22px}.stack span{display:block;height:100%;border-radius:4px}
.legend{display:flex;flex-wrap:wrap;gap:14px;font-size:12px;color:var(--muted)}
.legend span{display:inline-flex;align-items:center;gap:6px}.sw{width:10px;height:10px;border-radius:3px}
.meter{height:8px;background:var(--inner);border-radius:4px}.meter div{height:8px;background:var(--bar);border-radius:4px}.meter.warn div{background:var(--live)}
.barrow{display:grid;grid-template-columns:minmax(0,240px) minmax(0,1fr) 76px;gap:12px;align-items:center;font-size:13px}.barrow .num{text-align:right}
.scroll{overflow-x:auto}table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;padding:10px 12px}td{padding:10px 12px;border-top:1px solid var(--inner);white-space:nowrap}tr[aria-current] td{background:var(--inner)}
.facts{grid-template-columns:repeat(auto-fit,minmax(150px,1fr))}.facts .kpi{padding:10px 12px}
.pill{font-size:12px;font-weight:600;padding:2px 8px;border-radius:999px;border:1px solid;white-space:nowrap}
.info{background:var(--inner);color:var(--muted);border-color:var(--rule-strong)}
.ok{background:var(--ok-bg);color:var(--ok);border-color:var(--ok-border)}
.warn{background:var(--live-bg);color:var(--live);border-color:var(--live-border)}
.dot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--bar)}.dot.ok{background:var(--ok)}.dot.warn{background:var(--live)}
.runs a{font-weight:600;font-size:14px}.runs>div{display:flex;gap:10px;align-items:center;padding:10px 0;border-top:1px solid var(--inner)}
.flow{display:flex;flex-wrap:wrap;gap:8px;align-items:stretch}
.flow>div{flex:1 1 130px;display:flex;flex-direction:column;gap:4px;padding:12px;border-radius:12px;border:1px solid var(--rule-strong);background:var(--card);font-size:13px;text-align:center}
.flow>div.warn{background:var(--live-bg);border-color:var(--live-border)}
.lane{position:relative;height:28px;background:var(--surface);border:1px solid var(--inner);border-radius:6px}
.lane span{position:absolute;top:6px;height:16px;border-radius:4px;min-width:4px}.lane i{position:absolute;top:0;bottom:0}.idle{border-left:2px dotted var(--rule-strong)}.sw.idle{width:4px;border-radius:0}
tr.detail td{white-space:normal;padding:4px 12px 16px;border-top:0}tr.detail .card{border:0;background:none;padding:12px 0 0}tr.detail .kpi{border:1px solid var(--rule);background:var(--card);padding:10px 12px}
.detailhead{display:flex;flex-wrap:wrap;align-items:center;gap:12px}.detailhead .facts{flex:1 1 400px}
.lanes{display:grid;grid-template-columns:150px minmax(0,1fr);gap:8px 12px;align-items:center}
.stagecell{min-width:180px}
.leadrow{display:grid;grid-template-columns:110px minmax(0,1fr) 70px;gap:12px;align-items:center}
.cols{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));gap:10px}
@media (max-width:640px){
.shell{grid-template-columns:minmax(0,1fr);background:none}
.side{position:static;height:auto;border-right:0;border-bottom:1px solid var(--rule);gap:12px}
.side nav{flex-direction:row;flex-wrap:wrap}.who{margin-top:0}
main{padding:20px 16px}.title{grid-template-columns:minmax(0,1fr)}.legend{gap:4px 8px;font-size:11px}.legend span{gap:4px}.ph{display:none}
.barrow{grid-template-columns:minmax(0,1fr) auto}.barrow .meter{grid-column:1/-1;grid-row:2}
.lanes{grid-template-columns:minmax(0,1fr);gap:4px}
.leadrow{grid-template-columns:minmax(0,1fr) auto}.leadrow .stack{grid-column:1/-1;grid-row:2}
.cols{gap:2px}.cols span{font-size:9px}
table,tbody,tr,td{display:block}thead{display:none}
tr{border-top:1px solid var(--inner);padding:8px 12px}td{border:0;padding:3px 0;display:flex;justify-content:space-between;gap:12px;white-space:normal}
td::before{content:attr(data-label);font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
td>div{flex:1;max-width:60%}.stagecell{min-width:0}
tr[aria-current]{background:var(--inner)}tr[aria-current] td.ph{display:flex}tr.detail td{display:block;padding:4px 0 8px}tr.detail td::before{content:none}tr.detail td>div{max-width:none}}
`;

const FONTS =
  "https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500..700&family=Inter:wght@400..700&family=JetBrains+Mono:wght@500..700&display=swap";

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><link rel="stylesheet" href="${FONTS}"><style>${CSS}</style></head>
<body class="ft">${body}</body></html>`;
}

export const PAGES = {
  "/": { name: "Overview", render: overviewBody },
  "/inbox": { name: "Waiting on you", render: inboxBody },
  "/improve": { name: "Self-improvement", render: improveBody },
  "/metrics": { name: "Metrics", render: metricsBody },
  "/runs": { name: "Runs", render: runsBody },
  "/blueprint": { name: "Blueprint", render: blueprintBody },
} as const;
export type PagePath = keyof typeof PAGES;

function link(path: string, ctx: Pick<Ctx, "days" | "repo">, extra = "") {
  const repo = ctx.repo ? `&amp;repo=${encodeURIComponent(ctx.repo)}` : "";
  return `${path}?days=${ctx.days}${repo}${extra}`;
}

function sidebar(db: DatabaseSync, ctx: Ctx, current: PagePath) {
  const waiting = ctx.inbox.waiting.length;
  const pages = Object.entries(PAGES)
    .map(
      ([path, { name }]) =>
        `<a href="${link(path, ctx)}"${path === current ? ' aria-current="page"' : ""}><span>${esc(name)}</span>${path === "/inbox" && waiting ? `<span class="badge">${waiting}</span>` : ""}</a>`,
    )
    .join("");
  const projectLink = (repo: string | null, label: string) =>
    `<a href="${link(current, { ...ctx, repo })}"${repo === ctx.repo ? ' aria-current="true"' : ""}><span>${esc(label)}</span></a>`;
  return `<aside class="side"><span class="brand" style="font-weight:700;font-size:18px;padding:0 12px">Factory telemetry</span>
<nav aria-label="Pages">${pages}</nav>
<nav aria-label="Projects"><span class="lbl" style="padding:0 12px 6px">Projects</span>${projectLink(null, "All projects")}${repos(
    db,
  )
    .map((r) => projectLink(r, repoName(r)))
    .join("")}</nav>
<div class="who"><span>${esc(ctx.login)}</span><form method="post" action="/auth/logout" style="margin:0"><button class="chip" style="font-size:12px;padding:4px 10px;cursor:pointer">Sign out</button></form></div></aside>`;
}

function titleRow(ctx: Ctx, current: PagePath, heading: string, note: string) {
  const ranges = RANGES.map(
    (d) =>
      `<a class="chip" href="${link(current, { ...ctx, days: d })}"${d === ctx.days ? ' aria-current="true"' : ""}>${d} days</a>`,
  ).join("");
  return `<div class="title"><div style="display:flex;flex-direction:column;gap:6px"><h1>${esc(heading)}</h1><p class="note" style="font-size:14px">${esc(note)}</p></div>
<nav aria-label="Time range" style="display:flex;gap:8px">${ranges}</nav></div>`;
}

const repoName = (repo: string) => repo.split("/")[1];
// Selects a run without changing the dashboard's project filter.
const runParam = (p: { repo: string; number: number }) =>
  `&amp;pr=${p.number}&amp;pr_repo=${encodeURIComponent(p.repo)}`;
const scope = (ctx: Ctx) => (ctx.repo ? repoName(ctx.repo) : "All projects");

export function render(db: DatabaseSync, path: PagePath, view: View) {
  const now = view.now ?? Date.now();
  const ctx: Ctx = {
    inbox: inbox(db, view.repo ?? null),
    login: view.login,
    days: view.days,
    repo: view.repo ?? null,
    prNumber: view.prNumber ?? null,
    prRepo: view.prRepo ?? null,
    now,
    from: now - view.days * DAY,
  };
  const { name, render: body } = PAGES[path];
  return page(
    `${name} · Factory telemetry`,
    `<div class="shell">${sidebar(db, ctx, path)}<main>${body(db, ctx)}</main></div>`,
  );
}

const head = (title: string, href: string, label: string) =>
  `<div class="head"><h2>${esc(title)}</h2><a class="more" href="${href}">${esc(label)} →</a></div>`;

function kpis(tiles: [string, string, string][]) {
  return `<section class="kpis" aria-label="Headline numbers">${tiles
    .map(
      ([label, value, note]) =>
        `<div class="card kpi"><span class="lbl">${esc(label)}</span><span class="num">${esc(value)}</span><span class="note">${esc(note)}</span></div>`,
    )
    .join("")}</section>`;
}

const headline = (s: Summary): [string, string, string][] => [
  ["Cost per merged PR", usd(s.costPerPr), "median, estimated"],
  ["Lead time", duration(s.lead), "median, active work + PR → deployed"],
  ["Send-back rate", pct(s.sendBackRate), "PRs sent back at least once"],
  ["Merged PRs", String(s.merged), "in range"],
];

function barRows(rows: { label: string; value: number; shown: string; warn?: boolean }[]) {
  const max = Math.max(...rows.map((r) => r.value), 0);
  return rows
    .map(
      (r) =>
        `<div class="barrow"><span>${esc(r.label).replaceAll(":", ":<wbr>")}</span><div class="meter${r.warn ? " warn" : ""}"><div style="width:${max ? ((r.value / max) * 100).toFixed(1) : 0}%"></div></div><span class="num">${esc(r.shown)}</span></div>`,
    )
    .join("");
}

const TIERS = ["auto", "look", "go-ahead"] as const;

function byTier(prs: MergedPr[]) {
  return [...TIERS, null].map((tier) => {
    const inTier = prs.filter((p) => p.tier === tier);
    return {
      tier: tier ?? "no tier",
      prs: inTier,
      lead: median(inTier.map((p) => p.lead)),
      sendBacks: inTier.reduce((sum, p) => sum + p.send_backs, 0),
    };
  });
}

const tierPill = (tier: string | null) =>
  `<span class="pill info">${esc(tier ?? "no tier")}</span>`;

type Kind = { label: string; tone: "info" | "warn" | "ok" };
export function kindOf(pr: PrRecord): Kind {
  if (pr.state === "merged") return { label: pr.deployed_at ? "Deployed" : "Merged", tone: "ok" };
  if (pr.send_backs > 0 && pr.ready_at == null) return { label: "Sent back", tone: "warn" };
  if (pr.ready_at != null) return { label: pr.tier ?? "Ready", tone: "info" };
  return { label: pr.state === "open" ? "Working" : "Closed", tone: "info" };
}
const kindPill = (k: Kind) => `<span class="pill ${k.tone}">${esc(k.label)}</span>`;
const project = (repo: string) => esc(repoName(repo));

function runRow(p: PrRecord, href: string, tone: string, note: string) {
  return `<div><span class="dot ${tone}"></span><div style="display:flex;flex-direction:column;gap:2px;flex:1;min-width:0"><a href="${href}">#${p.number} ${esc(p.title)}</a><span class="note">${project(p.repo)} · ${note}</span></div></div>`;
}

function tableCard(title: string, inner: string, note = "", headExtra = "") {
  return `<section class="card" style="padding:20px 8px 8px">${title ? `<div style="margin:0 12px;display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px"><h2>${esc(title)}</h2>${headExtra}</div>` : ""}${inner}${note ? `<p class="note" style="margin:0 12px 12px">${note}</p>` : ""}</section>`;
}

function failureRows(rows: Pattern[], limit: number) {
  return barRows(
    rows.slice(0, limit).map((p, i) => ({
      label: p.tag,
      value: p.sessions,
      shown: `${p.sessions} of ${p.scored}`,
      warn: i === 0,
    })),
  );
}

function overviewBody(db: DatabaseSync, ctx: Ctx) {
  const s = summary(db, ctx);
  const { waiting } = ctx.inbox;
  const kinds = Object.entries(
    waiting.reduce<Record<string, Kind & { n: number }>>((acc, p) => {
      const k = kindOf(p);
      acc[k.label] = { ...k, n: (acc[k.label]?.n ?? 0) + 1 };
      return acc;
    }, {}),
  );
  const attention = waiting.length
    ? `<section class="card attn" style="flex-direction:row;flex-wrap:wrap;align-items:center;gap:12px 24px">
<div style="display:flex;align-items:baseline;gap:10px"><span class="num" style="font-size:30px;font-weight:700;color:var(--live)">${waiting.length}</span><span style="font-weight:600">waiting on you</span></div>
<div style="display:flex;flex-wrap:wrap;gap:8px;flex:1 1 300px">${kinds.map(([, k]) => `<span class="pill ${k.tone}">${k.n} ${esc(k.label)}</span>`).join("")}</div>
<a class="btn primary" href="${link("/inbox", ctx)}">Open inbox</a></section>`
    : `<section class="card" style="flex-direction:row;align-items:center"><span class="note" style="font-size:14px">Nothing is waiting on you.</span></section>`;
  const failures = patterns(db);
  const stages = stageFailures(db);
  const recent = recentPrs(db, ctx.repo);
  return `${titleRow(ctx, "/", "Overview", `${scope(ctx)}, last ${ctx.days} days. Each section opens its own page.`)}
${attention}${kpis(headline(s))}
<div class="row2"><section class="card half">${head("Lead time by tier", link("/metrics", ctx), "Metrics")}
${barRows(byTier(s.prs).map((t) => ({ label: `${t.tier} · ${t.prs.length} PRs`, value: t.lead ?? 0, shown: duration(t.lead) })))}
<p class="note">Median: active work, then PR opened to deployed.</p></section>
<section class="card half">${head("Top failure patterns", link("/improve", ctx), "Self-improvement")}
${failures.length ? failureRows(failures, 4) : `<p class="note">No sessions scored yet.</p>`}</section></div>
<div class="row2"><section class="card half" style="gap:4px">${head("Recent runs", link("/runs", ctx), "Runs")}
<div class="runs" style="margin-top:8px">${recent
    .map((p) => {
      const k = kindOf(p);
      const href =
        p.state === "merged" && p.merged_at! >= ctx.from
          ? link("/runs", ctx, runParam(p) + "#timeline")
          : esc(p.url);
      return runRow(p, href, k.tone, `${esc(k.label)}${p.cost != null ? ` · ${usd(p.cost)}` : ""}`);
    })
    .join("")}</div></section>
<section class="card half" style="align-self:start">${head("Blueprint", link("/blueprint", ctx), "Blueprint")}
${barRows(
  BLUEPRINT.map((b, i) => {
    const n = stages.counts.get(b.stage) ?? 0;
    return {
      label: `${i + 1}. ${b.stage}`,
      value: n,
      shown: n ? String(n) : "—",
      warn: stages.isWorst(b.stage),
    };
  }),
)}
<p class="note">Failure sessions per stage, from scored sessions.</p></section></div>`;
}

function prLink(p: PrRecord) {
  return `<div style="display:flex;flex-direction:column;gap:4px;white-space:normal"><a href="${esc(p.url)}" style="font-weight:600">#${p.number} ${esc(p.title)}</a></div>`;
}

function inboxBody(db: DatabaseSync, ctx: Ctx) {
  const { waiting, working } = ctx.inbox;
  const day = summary(db, { from: ctx.now - DAY, repo: ctx.repo });
  const rows = waiting.map((p) => [
    kindPill(kindOf(p)),
    prLink(p),
    project(p.repo),
    p.ready_at != null ? `<span class="num">${duration(ctx.now - p.ready_at)}</span>` : "—",
    p.send_backs ? String(p.send_backs) : "—",
    `<a class="btn primary" href="${esc(p.url)}">Open PR</a>`,
  ]);
  return `${titleRow(ctx, "/inbox", "Waiting on you", "Open PRs labeled ready to ship, and PRs sent back. Each clears when it merges or closes on GitHub.")}
${tableCard(
  "",
  rows.length ? table(["Kind", "PR", "Project", "Ready for", "Sent back", "Action"], rows) : "",
  rows.length ? "" : "Nothing is waiting on you.",
)}
<div class="row2"><section class="card wide"><h2>Working now</h2>${
    working.length
      ? `<div class="runs">${working.map((p) => runRow(p, esc(p.url), "", `opened ${duration(ctx.now - p.created_at)} ago`)).join("")}</div>`
      : `<p class="note">No open PRs in progress.</p>`
  }</section>
<section class="card narrow"><h2>Last 24 hours</h2>${kpis([
    ["Merged", String(day.merged), ""],
    ["Deployed", String(day.prs.filter((p) => p.deployed_at).length), ""],
    ["Spend", usd(day.total), "estimated"],
  ])}</section></div>`;
}

function patternsTable(rows: Pattern[]) {
  return table(
    ["Failure", "Stage", "Sessions", "Share of scored", "Projects", "Last scored"],
    rows.map((p) => [
      esc(p.tag),
      esc(stageOfTag(p.tag)),
      `<span class="num">${p.sessions}</span>`,
      pct(p.scored ? p.sessions / p.scored : null),
      esc(p.repos.split(",").map(repoName).join(", ")),
      new Date(p.last_scored).toISOString().slice(0, 10),
    ]),
  );
}

function improveBody(db: DatabaseSync, ctx: Ctx) {
  const scored = scoring(db);
  const failures = patterns(db);
  const loop = loopPrs(db);
  return `${titleRow(ctx, "/improve", "Self-improvement", "The weekly loop scores finished sessions across all projects, groups repeated failures, and proposes factory fixes as PRs.")}
${kpis([
  ["Sessions scored", String(scored.scored), "all projects, since scoring began"],
  ["Clean sessions", String(scored.clean), "scored with no failure"],
  ["Failure kinds", String(failures.length), "distinct tags"],
  ["Loop PRs", String(loop.length), `titled "${LOOP_TITLE}"`],
])}
${tableCard(
  "Loop PRs",
  loop.length
    ? table(
        ["PR", "Status", "Opened"],
        loop.map((p) => [
          prLink(p),
          kindPill(kindOf(p)),
          new Date(p.created_at).toISOString().slice(0, 10),
        ]),
      )
    : "",
  loop.length ? "" : "The loop has opened no PRs yet.",
)}
${tableCard(
  "Repeated failures",
  failures.length ? patternsTable(failures) : "",
  failures.length
    ? "Distinct sessions with each failure, across all projects. improve/loop.md decides which get a factory PR."
    : "No sessions scored yet.",
)}`;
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
  return `<section class="card narrow"><h2>${esc(title)}</h2>${barRows(
    top.map(([name, cost]) => ({ label: name, value: cost, shown: usd(cost) })),
  )}<p class="note">${esc(note)}</p></section>`;
}

function table(
  headers: string[],
  rows: string[][],
  { phoneHides = [] as string[], current = -1, detail = "" } = {},
) {
  const ph = (i: number) => (phoneHides.includes(headers[i]) ? ' class="ph"' : "");
  const below = (r: number) =>
    r === current && detail
      ? `<tr class="detail"><td colspan="${headers.length}">${detail}</td></tr>`
      : "";
  return `<div class="scroll"><table><thead><tr>${headers.map((h) => `<th class="lbl">${esc(h)}</th>`).join("")}</tr></thead>
<tbody>${rows.map((cells, r) => `<tr${r === current ? ' aria-current="true"' : ""}>${cells.map((c, i) => `<td data-label="${esc(headers[i])}"${ph(i)}>${c}</td>`).join("")}</tr>${below(r)}`).join("")}</tbody></table></div>`;
}

function metricsBody(db: DatabaseSync, ctx: Ctx) {
  const s = summary(db, ctx);
  const all = repos(db).filter((r) => !ctx.repo || r === ctx.repo);
  const perRepo = all.map((repo) => ({
    repo,
    s: summary(
      db,
      { from: ctx.from, repo },
      s.prs.filter((p) => p.repo === repo),
    ),
  }));
  const leadRows: [string, Summary][] = [
    [scope(ctx), s],
    ...(ctx.repo
      ? []
      : perRepo
          .filter(({ s: r }) => r.merged)
          .map(({ repo, s: r }): [string, Summary] => [repoName(repo), r])),
  ];
  const weekly = weeklyCostPerPr(
    mergedPrs(db, { from: ctx.now - 56 * DAY, repo: ctx.repo }),
    ctx.now,
  );
  const max = Math.max(...weekly.map((w) => w.value ?? 0), 0.01);
  const agents = costBy(db, ctx, "agent.name");
  const sources = costBy(db, ctx, "query_source");
  const expensive = [...s.prs].sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0)).slice(0, 5);
  return `${titleRow(ctx, "/metrics", `Metrics, last ${ctx.days} days`, `${scope(ctx)}. Spend figures are estimates at API prices, not your bill.`)}
${kpis([
  ...headline(s).slice(0, 3),
  ["Prompts per PR", num(s.promptsPerPr), "your messages, median"],
  [
    "Spend never shipped",
    usd(s.unshipped),
    s.total ? `${pct(s.unshipped / s.total)} of all spend` : "no spend yet",
  ],
])}
<div class="row2"><section class="card wide"><h2>Lead time by stage, median per merged PR</h2>${legend()}
${leadRows
  .map(
    ([name, r]) =>
      `<div class="leadrow"><span style="font-size:13px;font-weight:600">${esc(name)}</span>${stackBar(r.stages)}<span class="num" style="text-align:right;font-weight:700">${duration(r.lead)}</span></div>`,
  )
  .join(
    "",
  )}<p class="note">Working is active time: a gap over ${IDLE / 60_000} minutes between a session's events is idle and left out. Captain queue is the wait from the ready-to-ship label to the merge. Hover a segment for its time.</p></section>
${meters(
  "Cost by skill",
  [...costBy(db, ctx, "skill.name")].map(([k, v]): [string, number] => [
    k || "No skill (main thread)",
    v,
  ]),
  "Estimates at API prices, not your bill.",
)}</div>
${tableCard(
  "Lead time by tier",
  table(
    ["Tier", "Merged", "Lead time", "Send-backs"],
    byTier(s.prs).map((t) => [
      tierPill(t.tier),
      `<span class="num">${t.prs.length}</span>`,
      duration(t.lead),
      String(t.sendBacks),
    ]),
  ),
)}
<div class="row2"><section class="card wide"><h2>Cost per merged PR, by week</h2>
<div class="cols" style="align-items:end;height:170px;border-bottom:1px solid var(--rule)">${weekly
    .map(
      (w) =>
        `<div title="${w.count} PRs" style="display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:4px;height:100%"><span class="val" style="font-size:11px;color:var(--muted)">${usd(w.value)}</span><div style="width:100%;max-width:40px;height:${Math.round(((w.value ?? 0) / max) * 130)}px;background:var(--bar);border-radius:4px 4px 0 0"></div></div>`,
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
${tableCard(
  "Most expensive PRs",
  table(
    ["PR", "Project", "Tier", "Cost"],
    expensive.map((p) => [
      prLink(p),
      project(p.repo),
      tierPill(p.tier),
      `<span class="num">${usd(p.cost)}</span>`,
    ]),
  ),
  "A session that opened several PRs counts its whole cost on each.",
)}
${tableCard(
  "Projects",
  table(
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
      `<a href="${link("/metrics", { ...ctx, repo })}" style="font-weight:600">${project(repo)}</a>`,
      `<span class="num">${r.merged}</span>`,
      `<span class="num">${usd(r.costPerPr)}</span>`,
      duration(r.lead),
      pct(r.sendBackRate),
      `${r.tiers.auto ?? 0} · ${r.tiers.look ?? 0} · ${r.tiers["go-ahead"] ?? 0}`,
      num(r.promptsPerPr),
      usd(r.unshipped),
    ]),
  ),
)}`;
}

/** A run's time axis with every gap of more than IDLE in which no lane is busy folded away. */
export function idleAxis(spans: { start: number; end: number }[], from: number, to: number) {
  const gaps: [number, number][] = [];
  let cursor = from;
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    if (s.start - cursor > IDLE) gaps.push([cursor, s.start]);
    cursor = Math.max(cursor, s.end);
  }
  if (to - cursor > IDLE) gaps.push([cursor, to]);
  const shown = (t: number) =>
    t - from - gaps.reduce((cut, [a, b]) => cut + Math.max(0, Math.min(t, b) - a), 0);
  const total = shown(to) || 1;
  return {
    gaps,
    at: (t: number) => (shown(Math.min(Math.max(t, from), to)) / total) * 100,
  };
}
type Axis = ReturnType<typeof idleAxis>;

function laneSpans(spans: Span[], axis: Axis, color: string) {
  return spans
    .map((s) => {
      const left = axis.at(s.start);
      return `<span title="${duration(s.end - s.start)}" style="left:${left.toFixed(2)}%;width:${(axis.at(s.end) - left).toFixed(2)}%;background:${color}"></span>`;
    })
    .join("");
}

/** A mark for each fold between busy spans; a fold at either end has nothing to separate. */
const gapMarks = (axis: Axis) =>
  axis.gaps
    .filter(([a]) => axis.at(a) > 0 && axis.at(a) < 100)
    .map(
      ([a, b]) =>
        `<i class="idle" title="Idle ${duration(b - a)}" style="left:${axis.at(a).toFixed(2)}%"></i>`,
    )
    .join("");

function timelineSection(db: DatabaseSync, pr: MergedPr) {
  const from = pr.started_at ?? pr.created_at;
  const to = pr.deployed_at ?? pr.merged_at ?? from;
  const all = timeline(db, pr.session!);
  const within = (spans: Span[]) => spans.filter((s) => s.end >= from && s.start <= to);
  const t = {
    ...all,
    working: within(all.working),
    waiting: within(all.waiting),
    subagents: within(all.subagents),
  };
  const axis = idleAxis([...t.working, ...t.waiting, ...t.subagents], from, to);
  const marks = gapMarks(axis);
  const subagentTypes = [
    ...new Set(t.subagents.map((s) => (s.attrs.subagent_type as string | undefined) ?? "subagent")),
  ];
  const lanes: [string, string][] = [
    [
      "Worker session",
      laneSpans(t.working, axis, "var(--s1)") + laneSpans(t.waiting, axis, "var(--live)"),
    ],
    ...subagentTypes.map((type): [string, string] => [
      type,
      laneSpans(
        t.subagents.filter((s) => (s.attrs.subagent_type ?? "subagent") === type),
        axis,
        "var(--s3)",
      ),
    ]),
  ];
  const facts: [string, string][] = [
    [
      "Slowest tool",
      t.slowestTool
        ? `${t.slowestTool.tool} · ${t.slowestTool.runs} runs · ${duration(t.slowestTool.ms)}`
        : "—",
    ],
    ["Hooks", `${t.hooks.runs} runs · ${duration(t.hooks.ms)}`],
    ["Approvals asked", String(t.permissionAsks)],
  ];
  return `<section id="timeline" class="card"><div class="detailhead"><div class="kpis facts">${facts.map(([l, v]) => `<div class="card kpi"><span class="lbl">${esc(l)}</span><span style="font-size:14px;font-weight:600">${esc(v)}</span></div>`).join("")}</div><a class="btn" href="${esc(pr.url)}">Open PR</a></div>
<span class="lbl">Sessions over time</span>
<div class="legend"><span><span class="sw" style="background:var(--s1)"></span>Claude working</span><span><span class="sw" style="background:var(--live)"></span>Waiting on you</span><span><span class="sw" style="background:var(--s3)"></span>Subagent</span>${marks ? `<span><span class="sw idle"></span>Idle over ${duration(IDLE)}, folded away</span>` : ""}</div>
<div class="scroll"><div class="lanes">${lanes.map(([name, spans]) => `<span style="font-size:13px;font-weight:600">${esc(name)}</span><div class="lane">${spans}${marks}</div>`).join("")}</div></div></section>`;
}

function runsBody(db: DatabaseSync, ctx: Ctx) {
  const prs = mergedPrs(db, ctx);
  const selected =
    ctx.prNumber == null
      ? prs.find((p) => p.session)
      : prs.find(
          (p) =>
            p.number === ctx.prNumber &&
            (ctx.prRepo ? p.repo === ctx.prRepo : !ctx.repo || p.repo === ctx.repo),
        );
  const detail = selected?.session ? timelineSection(db, selected) : "";
  const missing =
    !detail && ctx.prNumber != null
      ? `<section id="timeline" class="card"><p class="note" style="font-size:14px">PR #${ctx.prNumber} has no merged run with a session in the last ${ctx.days} days.</p></section>`
      : "";
  return `${titleRow(ctx, "/runs", "Runs", "Each merged PR with the session that made it. Select one to see where its time and money went.")}
${tableCard(
  "Merged PRs",
  table(
    ["PR", "Project", "Status", "Tier", "Stages", "Lead time", "Cost", "Prompts", "Sent back"],
    prs.map((p) => [
      `<a href="${link("/runs", ctx, runParam(p))}#timeline" style="font-weight:600;white-space:normal">#${p.number} ${esc(p.title)}</a>`,
      project(p.repo),
      kindPill(kindOf(p)),
      tierPill(p.tier),
      `<div class="stagecell">${stackBar(p.stages, 12)}</div>`,
      duration(p.lead),
      `<span class="num">${usd(p.cost)}</span>`,
      num(p.prompts),
      p.send_backs ? String(p.send_backs) : "—",
    ]),
    {
      phoneHides: ["Status", "Tier", "Stages", "Prompts", "Sent back"],
      current: selected ? prs.indexOf(selected) : -1,
      detail,
    },
  ),
  "",
  legend(),
)}
${missing}`;
}

function blueprintBody(db: DatabaseSync, ctx: Ctx) {
  const failures = patterns(db);
  const stages = stageFailures(db);
  const sentBack = mergedPrs(db, ctx).reduce((sum, p) => sum + p.send_backs, 0);
  return `${titleRow(ctx, "/blueprint", "Blueprint", "The stages every change passes through, and where scored sessions failed, across all projects.")}
<section class="card"><span class="lbl">Feature PR · ${esc(scope(ctx))} · ${ctx.days} days</span>
<div class="flow">${BLUEPRINT.map(
    (b) =>
      `<div class="${stages.isWorst(b.stage) ? "warn" : ""}"><strong>${esc(b.stage)}</strong><span class="note">${esc(b.does)}</span></div>`,
  ).join("")}</div>
<p class="note">Captain sent merged PRs back to the session <span class="num">${sentBack}</span> times in range.</p></section>
${tableCard(
  "Stages",
  table(
    ["Stage", "What runs", "Enforced by", "Failure sessions"],
    BLUEPRINT.map((b) => [
      `<strong>${esc(b.stage)}</strong>`,
      esc(b.does),
      esc(b.enforcedBy),
      `<span class="num">${stages.counts.get(b.stage) ?? 0}</span>`,
    ]),
  ),
)}
<section class="card"><h2>Where sessions stalled</h2>${
    failures.length
      ? failureRows(failures, failures.length)
      : `<p class="note">No sessions scored yet.</p>`
  }<p class="note">Each failure tag counted once per scored session, across all projects.</p></section>`;
}
export function signInPage() {
  return page(
    "Factory telemetry",
    `<main style="min-height:80vh;justify-content:center;align-items:center"><div class="card" style="align-items:center;gap:16px;padding:32px">
<h1 style="font-size:24px">Factory telemetry</h1><a class="btn primary" href="/auth/login">Sign in with GitHub</a></div></main>`,
  );
}
