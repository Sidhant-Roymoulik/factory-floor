import { RETENTION, diskUse } from "./db.ts";
import type { Disk } from "./db.ts";
import {
  BLUEPRINT,
  costBy,
  costOf,
  IDLE,
  inbox,
  MEASURED,
  loopPrs,
  median,
  mergedPrs,
  patterns,
  recentPrs,
  repos,
  scoring,
  spend,
  stageFailures,
  stageOfTag,
  summary,
  timeline,
  weeklyCostPerPr,
} from "./metrics.ts";
import type { DatabaseSync } from "node:sqlite";
import type { MergedPr, Pattern, PrRecord, Span, Stage } from "./metrics.ts";

type Stages = MergedPr["stages"];
type Summary = ReturnType<typeof summary>;
export type View = {
  login: string;
  days: number;
  repo?: string | null;
  prNumber?: number | null;
  prRepo?: string | null;
  sort?: "cost" | null;
  now?: number;
};
type Ctx = Required<Omit<View, "prNumber" | "prRepo" | "sort">> & {
  prNumber: number | null;
  prRepo: string | null;
  sort: "cost" | null;
  from: number;
  inbox: ReturnType<typeof inbox>;
};

const DAY = 86_400_000;
// No page may reach past the rows prune keeps: its figures would come out too low.
export const RANGES = [7, 30, RETENTION.rowDays];
const WEEKS = Math.floor(RETENTION.rowDays / 7);
const NEARLY_FULL = 0.85;
const STAGES: [keyof Stages, string][] = [
  ["working", "Working"],
  ["review", "Review and proof"],
];

const esc = (value: unknown) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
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
.shell{display:grid;grid-template-columns:232px minmax(0,1fr);min-height:100vh;background:linear-gradient(to right,transparent 231px,var(--rule) 231px 232px,transparent 232px)}
.side{position:sticky;top:0;height:100vh;overflow-y:auto;min-width:0;box-sizing:border-box;border-right:1px solid var(--rule);padding:24px 20px;display:flex;flex-direction:column;gap:22px}
.side nav{display:flex;flex-direction:column;gap:2px}
.side nav a{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 0;font-size:14px;font-weight:500;color:var(--muted);white-space:nowrap}
.side nav a:hover{text-decoration:none;color:var(--ink)}.side nav a[aria-current]{color:var(--ink);font-weight:600}
.disk{margin-top:auto;display:flex;flex-direction:column;gap:6px}
.who{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:13px;color:var(--muted)}
main{min-width:0;box-sizing:border-box;padding:28px 40px 48px;display:flex;flex-direction:column}
.lbl{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
.card{border-top:1px solid var(--rule);padding:20px 0;display:flex;flex-direction:column;gap:12px;min-width:0}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));border-block:1px solid var(--rule);margin-bottom:-1px}
.kpi{display:flex;flex-direction:column;gap:4px;padding:20px 20px 20px 0;min-width:0}.kpi+.kpi{border-left:1px solid var(--inner);padding-left:20px}.kpi .num{font-size:28px;font-weight:700;line-height:1.1}
.note{font-size:12px;color:var(--muted);margin:0}
.title{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px 24px;align-items:end;padding-bottom:20px}
.ranges{display:flex;gap:18px;font-size:13px}.ranges a{color:var(--muted)}.ranges a[aria-current]{color:var(--ink);font-weight:600}
.head{display:flex;justify-content:space-between;align-items:baseline;gap:12px}
.row2{display:flex;flex-wrap:wrap;gap:0 40px;align-items:stretch}.wide{flex:999 1 560px}.narrow{flex:1 1 360px}
.badge{font:600 11px "JetBrains Mono",monospace;padding:2px 7px;border-radius:999px;background:var(--live);color:#140b05}
.chip{font-size:13px;font-weight:600;padding:6px 14px;border-radius:999px;background:var(--card);border:1px solid var(--rule-strong);color:var(--muted);white-space:nowrap}
.btn{font:600 13px Inter,sans-serif;padding:8px 14px;border-radius:10px;border:1px solid var(--rule-strong);background:var(--card);color:var(--ink);white-space:nowrap;cursor:pointer}
.btn.primary{background:var(--ink);border-color:var(--ink);color:var(--card)}a.btn:hover{text-decoration:none}
.stack{display:flex;gap:2px;height:22px}.stack span{display:block;height:100%;min-width:4px;border-radius:4px}
.legend{display:flex;flex-wrap:wrap;gap:14px;font-size:12px;color:var(--muted)}
.legend span{display:inline-flex;align-items:center;gap:6px}.sw{width:10px;height:10px;border-radius:3px}
.meter{height:8px;background:var(--inner);border-radius:4px}.meter div{height:8px;background:var(--bar);border-radius:4px}.meter.warn div{background:var(--live)}
.barrow{display:grid;grid-template-columns:minmax(0,min(240px,42%)) minmax(0,1fr) 76px;gap:12px;align-items:center;font-size:13px}.barrow .num{text-align:right}
.scroll{overflow-x:auto;margin-inline:-8px;padding-inline:8px}table{width:100%;border-collapse:collapse;font-size:13px}
th{text-align:left;padding:10px 12px;white-space:nowrap}td{padding:10px 12px;border-top:1px solid var(--inner);white-space:nowrap;text-wrap-style:balance}th:first-child,td:first-child{padding-left:0}th:last-child,td:last-child{padding-right:0}tr[aria-current] td{background:var(--inner)}tr[aria-current] td:first-child{box-shadow:-8px 0 var(--inner)}tr[aria-current] td:last-child{box-shadow:8px 0 var(--inner)}
.facts{grid-template-columns:repeat(auto-fit,minmax(150px,1fr));border-block:0;margin-bottom:0}.facts .kpi{padding-block:4px}
.pill{font-size:13px;font-weight:600;white-space:nowrap}
.info{color:var(--muted)}.ok{color:var(--ok)}.warn{color:var(--live)}
.rows{display:grid;grid-template-columns:minmax(0,1fr) repeat(3,auto);column-gap:20px}.rows>div{grid-column:1/-1;display:grid;grid-template-columns:subgrid;align-items:center;padding:10px 0;border-top:1px solid var(--inner);font-size:13px}.rows a:first-child{font-weight:600;font-size:14px}.rows .num{text-align:right;color:var(--muted)}.rows.two{grid-template-columns:minmax(0,1fr) repeat(2,auto)}.rows.four{grid-template-columns:minmax(0,1fr) repeat(4,auto)}
.flow{display:flex;flex-wrap:wrap;gap:12px 0}
.flow>div{flex:1 1 130px;position:relative;display:flex;flex-direction:column;gap:3px;padding-right:28px;font-size:13px}.flow>div:not(:last-child)::after{content:"→";position:absolute;right:10px;top:0;color:var(--s4)}
.flow strong{font-weight:600}.flow .num{font-size:22px;font-weight:700;color:var(--muted)}.flow .hit .num{color:var(--ink)}.flow .warn,.flow .warn .num{color:var(--live)}
.lane{position:relative;height:28px;background:var(--surface);border-radius:4px}
.lane span{position:absolute;top:6px;height:16px;border-radius:4px;min-width:4px}.lane i{position:absolute;top:0;bottom:0}.idle{border-left:2px dotted var(--rule-strong)}.sw.idle{width:4px;border-radius:0}
tr.detail td{white-space:normal;padding:4px 0 16px;border-top:0}tr.detail .card{border:0;padding:12px 0 0}
.detailhead{display:flex;flex-wrap:wrap;align-items:center;gap:12px}.detailhead .facts{flex:1 1 400px}
.lanes{display:grid;grid-template-columns:150px minmax(0,1fr);gap:8px 12px;align-items:center}
.stagecell{min-width:140px}
.activerow{display:grid;grid-template-columns:110px minmax(0,1fr) 70px;gap:12px;align-items:center}
.cols{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:10px}
@media (max-width:640px){
.shell{grid-template-columns:minmax(0,1fr);background:none}
.side{position:static;height:auto;border-right:0;border-bottom:1px solid var(--rule);gap:12px}
.side nav{flex-direction:row;flex-wrap:wrap;gap:0 18px}.side nav .lbl{flex-basis:100%}.disk{margin-top:0}
main{padding:20px 16px}.kpi+.kpi{border-left:0;padding-left:0}.kpi{padding-block:12px}.rows{display:block}.rows>div{display:flex;flex-wrap:wrap;gap:4px 16px}.rows>div>a:first-child{flex-basis:100%}.flow{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))}.flow>div::after{content:none!important}.title{grid-template-columns:minmax(0,1fr)}.legend{gap:4px 8px;font-size:11px}.legend span{gap:4px}.ph{display:none}
.barrow{grid-template-columns:minmax(0,1fr) auto}.barrow .meter{grid-column:1/-1;grid-row:2}
.lanes{grid-template-columns:minmax(0,1fr);gap:4px}
.activerow{grid-template-columns:minmax(0,1fr) auto}.activerow .stack{grid-column:1/-1;grid-row:2}
.cols{gap:2px}.cols span{font-size:9px}
table,tbody,tr,td{display:block}thead{display:none}
tr{border-top:1px solid var(--inner);padding:8px 0}td{border:0;padding:3px 0;display:flex;justify-content:space-between;gap:12px;white-space:normal}
td::before{content:attr(data-label);font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.08em;color:var(--muted)}
td>div{flex:1;max-width:60%}.stagecell{min-width:0}
tr[aria-current]{background:var(--inner);box-shadow:-8px 0 var(--inner),8px 0 var(--inner)}tr[aria-current] td.ph{display:flex}tr.detail td{display:block;padding:4px 0 8px}tr.detail td::before{content:none}tr.detail td>div{max-width:none}}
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
} as const;
export type PagePath = keyof typeof PAGES;

function link(path: string, ctx: Pick<Ctx, "days" | "repo"> & { sort?: Ctx["sort"] }, extra = "") {
  const repo = ctx.repo ? `&amp;repo=${encodeURIComponent(ctx.repo)}` : "";
  const sort = path === "/runs" && ctx.sort ? `&amp;sort=${ctx.sort}` : "";
  return `${path}?days=${ctx.days}${repo}${sort}${extra}`;
}

const meter = (fraction: number, warn = false) =>
  `<div class="meter${warn ? " warn" : ""}"><div style="width:${(fraction * 100).toFixed(1)}%"></div></div>`;

export function diskPanel(disk: Disk | null) {
  const label = `<span class="lbl">Disk</span>`;
  if (!disk) return `<div class="disk">${label}<span class="note">Disk use unknown</span></div>`;
  const gb = (bytes: number) => `${(bytes / 2 ** 30).toFixed(1)} GB`;
  const inUse = disk.used - disk.reusable;
  const full = inUse / disk.total;
  const warn = full >= NEARLY_FULL;
  return `<div class="disk">${label}${meter(full, warn)}
<span class="note"><span class="num"${warn ? "" : ' style="color:var(--ink)"'}>${Math.floor(full * 100)}%</span> used, ${gb(inUse)} of ${gb(disk.total)}</span>${warn ? `<span class="note warn" role="status" style="font-weight:600">Nearly full. Extend the volume, or new telemetry will be lost.</span>` : ""}</div>`;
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
  return `<aside class="side"><span class="brand" style="font-weight:700;font-size:17px">Factory telemetry</span>
<nav aria-label="Pages">${pages}</nav>
<nav aria-label="Projects"><span class="lbl" style="padding-bottom:6px">Projects</span>${projectLink(null, "All projects")}${repos(
    db,
  )
    .map((r) => projectLink(r, repoName(r)))
    .join("")}</nav>
${diskPanel(diskUse(db))}
<div class="who"><span>${esc(ctx.login)}</span><form method="post" action="/auth/logout" style="margin:0"><button class="chip" style="font-size:12px;padding:4px 10px;cursor:pointer">Sign out</button></form></div></aside>`;
}

function titleRow(ctx: Ctx, current: PagePath, heading: string, note: string) {
  const ranges = RANGES.map(
    (d) =>
      `<a href="${link(current, { ...ctx, days: d })}"${d === ctx.days ? ' aria-current="true"' : ""}>${d} days</a>`,
  ).join("");
  return `<div class="title"><div style="display:flex;flex-direction:column;gap:6px"><h1>${esc(heading)}</h1><p class="note" style="font-size:14px">${esc(note)}</p></div>
<nav aria-label="Time range" class="ranges">${ranges}</nav></div>`;
}

const repoName = (repo: string) => repo.split("/")[1];
const runHref = (ctx: Ctx, p: { repo: string; number: number }) =>
  link("/runs", ctx, `&amp;pr=${p.number}&amp;pr_repo=${encodeURIComponent(p.repo)}#run`);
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
    sort: view.sort ?? null,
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
        `<div class="kpi"><span class="lbl">${esc(label)}</span><span class="num">${esc(value)}</span><span class="note">${esc(note)}</span></div>`,
    )
    .join("")}</section>`;
}

function medianOf({ prs, merged }: Summary, figure: "cost" | "active" | "prompts") {
  if (!prs.some((p) => p.expired)) return "median";
  return `median of ${prs.filter((p) => p[figure] != null).length} of ${plural(merged, "PR")}`;
}

const headline = (s: Summary): [string, string, string][] => [
  ["Cost per merged PR", usd(s.costPerPr), `${medianOf(s, "cost")}, estimated, split by PR`],
  ["Active time", duration(s.active), `${medianOf(s, "active")}, idle left out`],
  ["Send-back rate", pct(s.sendBackRate), "PRs sent back at least once"],
  ["Merged PRs", String(s.merged), "in range"],
];

function barRows(rows: { label: string; value: number; shown: string; warn?: boolean }[]) {
  const max = Math.max(...rows.map((r) => r.value), 0);
  return rows
    .map(
      (r) =>
        `<div class="barrow"><span>${esc(r.label).replaceAll(":", ":<wbr>")}</span>${meter(max && r.value / max, r.warn)}<span class="num">${esc(r.shown)}</span></div>`,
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
      active: median(inTier.map((p) => p.active)),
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

function tableCard(title: string, inner: string, note = "", headExtra = "") {
  return `<section class="card">${title ? `<div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px"><h2>${esc(title)}</h2>${headExtra}</div>` : ""}${inner}${note ? `<p class="note">${note}</p>` : ""}</section>`;
}

function stageLegend(stages?: Stages) {
  return `<div class="legend">${STAGES.map(([key, name], i) => {
    if (stages && !stages[key]) return "";
    const time = stages
      ? `<span class="num" style="color:var(--ink)">${duration(stages[key])}</span>`
      : "";
    return `<span><span class="sw" style="background:var(--s${i + 1})"></span>${time}${esc(name)}</span>`;
  }).join("")}</div>`;
}

function stageFlow(db: DatabaseSync, detail: boolean) {
  const stages = stageFailures(db);
  return `<div class="flow">${BLUEPRINT.map((b) => {
    const n = stages.counts.get(b.stage) ?? 0;
    const tone = stages.isWorst(b.stage) ? "warn" : n ? "hit" : "";
    const about = detail
      ? `<span class="note">${esc(b.does)}</span><span class="note">${esc(b.enforcedBy)}</span>`
      : "";
    return `<div class="${tone}"><strong>${esc(b.stage)}</strong><span class="num">${n || "—"}</span>${about}</div>`;
  }).join("")}</div>`;
}

const sinceFix = (p: Pattern) => `${p.since_fix} of ${p.scored_since_fix}`;

function topTags(failures: Pattern[]) {
  if (!failures.length) return `<p class="note">No sessions scored yet.</p>`;
  const tags = failures
    .filter((p) => p.since_fix)
    .slice(0, 3)
    .map((p, i) => `<span${i ? "" : ' class="warn"'}>${esc(p.tag)} ${sinceFix(p)}</span>`)
    .join(" · ");
  return `<p class="note" style="font-size:13px">${tags ? `Stages count all time. Top tags: ${tags} scored sessions, each since its last fix if it has one.` : "Stages count all time. No failure has come back since its fix."}</p>`;
}

function overviewBody(db: DatabaseSync, ctx: Ctx) {
  const s = summary(db, ctx);
  const { waiting } = ctx.inbox;
  const projectCell = (repo: string) =>
    ctx.repo ? "" : `<span class="note">${project(repo)}</span>`;
  const waitingRows = waiting
    .map((p) => {
      const k = kindOf(p);
      return `<div><a href="${esc(p.url)}">#${p.number} ${esc(p.title)}</a>${projectCell(p.repo)}${kindPill(k)}<span class="num">${p.ready_at != null ? duration(ctx.now - p.ready_at) : "—"}</span><a class="more" href="${esc(p.url)}">Open PR →</a></div>`;
    })
    .join("");
  const recent = recentPrs(db, ctx.repo)
    .map((p) => {
      const href = p.state === "merged" && p.merged_at >= ctx.from ? runHref(ctx, p) : esc(p.url);
      return `<div><a href="${href}">#${p.number} ${esc(p.title)}</a>${projectCell(p.repo)}${kindPill(kindOf(p))}<span class="num">${duration(p.active)}</span></div>`;
    })
    .join("");
  const waitingHead = `<div class="head"><h2>Waiting on you${waiting.length ? ` <span class="num" style="color:var(--live)">${waiting.length}</span>` : ""}</h2><a class="more" href="${link("/inbox", ctx)}">All →</a></div>`;
  return `${titleRow(ctx, "/", "Overview", `${scope(ctx)}, last ${ctx.days} days.`)}
<section class="card" style="gap:4px">${waitingHead}${waiting.length ? `<div class="rows${ctx.repo ? "" : " four"}">${waitingRows}</div>` : `<p class="note" style="font-size:14px">Nothing is waiting on you.</p>`}</section>
${kpis(headline(s))}
<section class="card">${head("Active time by stage, median per merged PR", link("/metrics", ctx), "Metrics")}
${stackBar(s.stages, 28)}${stageLegend(s.stages)}</section>
<section class="card">${head("Where sessions fail", link("/improve", ctx), "Self-improvement")}
${stageFlow(db, false)}${topTags(patterns(db))}</section>
<section class="card" style="gap:4px">${head("Recent runs", link("/runs", ctx), "Runs")}
<div class="rows${ctx.repo ? " two" : ""}">${recent}</div></section>`;
}

function prLink(p: PrRecord) {
  return `<div style="display:flex;flex-direction:column;gap:4px;white-space:normal"><a href="${esc(p.url)}" style="font-weight:600">#${p.number} ${esc(p.title)}</a></div>`;
}

function inboxBody(db: DatabaseSync, ctx: Ctx) {
  const { waiting, working } = ctx.inbox;
  const rows = waiting.map((p) => [
    kindPill(kindOf(p)),
    prLink(p),
    project(p.repo),
    p.ready_at != null ? `<span class="num">${duration(ctx.now - p.ready_at)}</span>` : "—",
    p.send_backs ? String(p.send_backs) : "—",
    `<a class="more" href="${esc(p.url)}">Open PR →</a>`,
  ]);
  return `${titleRow(ctx, "/inbox", "Waiting on you", "Open PRs labeled ready to ship, and PRs sent back. Each clears when it merges or closes on GitHub.")}
${tableCard(
  "",
  rows.length ? table(["Kind", "PR", "Project", "Ready for", "Sent back", "Action"], rows) : "",
  rows.length ? "" : "Nothing is waiting on you.",
)}
<section class="card"><h2>Working now</h2>${
    working.length
      ? `<div class="rows two">${working.map((p) => `<div><a href="${esc(p.url)}">#${p.number} ${esc(p.title)}</a><span class="note">${project(p.repo)}</span><span class="num">opened ${duration(ctx.now - p.created_at)} ago</span></div>`).join("")}</div>`
      : `<p class="note">No open PRs in progress.</p>`
  }</section>`;
}

function fixCell(p: Pattern) {
  if (!p.fix_url) return "none";
  const undated = p.fix_synced_at == null;
  const note = undated ? ", date unknown" : p.scored_since_fix < MEASURED ? ", measuring" : "";
  return `<a href="${esc(p.fix_url)}" style="font-weight:600">#${p.fix_number}</a> merged${note}`;
}

function patternsTable(rows: Pattern[]) {
  return table(
    ["Failure", "Stage", "Since fix", "All time", "Fix", "Projects"],
    rows.map((p) => [
      esc(p.tag),
      esc(stageOfTag(p.tag)),
      `<span class="num">${sinceFix(p)}</span>`,
      `<span class="num">${p.sessions}</span>`,
      `<span>${fixCell(p)}</span>`,
      esc(p.repos.split(",").map(repoName).join(", ")),
    ]),
    { phoneHides: ["Stage", "Projects"] },
  );
}

function improveBody(db: DatabaseSync, ctx: Ctx) {
  const scored = scoring(db);
  const failures = patterns(db);
  const loop = loopPrs(db);
  return `${titleRow(ctx, "/improve", "Self-improvement", "Where scored sessions fail, by stage, and the factory PRs the weekly loop opened. All projects, since scoring began.")}
${kpis([
  ["Sessions scored", String(scored.scored), "all projects"],
  ["Clean sessions", String(scored.clean), "scored with no failure"],
  ["Failure kinds", String(failures.length), "distinct tags"],
  ["Loop PRs", String(loop.length), "each fixing one failure"],
])}
<section class="card"><h2>Failure sessions by stage</h2>${stageFlow(db, true)}
<p class="note">${failures.length ? "Under each stage: what runs, then what enforces it, where a fix lands." : "No sessions scored yet."}</p></section>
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
    ? `Since fix: sessions with the failure, of all sessions scored since its latest merged fix, or since scoring began if it has no merged fix. A fix is measuring until ${MEASURED} sessions are scored after it, and one later reverted still counts.`
    : "No sessions scored yet.",
)}`;
}

function stackBar(stages: Stages, height = 22) {
  const total = STAGES.reduce((sum, [key]) => sum + (stages[key] ?? 0), 0);
  const segments = STAGES.map(([key, name], i) => {
    const ms = stages[key];
    return ms
      ? `<span title="${esc(name)}: ${duration(ms)}" style="width:${((ms / total) * 100).toFixed(1)}%;background:var(--s${i + 1})"></span>`
      : "";
  });
  return `<div class="stack" style="height:${height}px">${segments.join("")}</div>`;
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
<tbody>${rows.map((cells, r) => `<tr${r === current ? ' id="run" aria-current="true"' : ""}>${cells.map((c, i) => `<td data-label="${esc(headers[i])}"${ph(i)}>${c}</td>`).join("")}</tr>${below(r)}`).join("")}</tbody></table></div>`;
}

function tierLine(prs: Summary["prs"]) {
  const tiers = byTier(prs).filter((t) => t.prs.length);
  if (!tiers.length) return "";
  return `<p class="note" style="font-size:13px">By tier: ${tiers
    .map(
      (t) =>
        `${esc(t.tier)} ${plural(t.prs.length, "PR")} <span class="num">${duration(t.active)}</span>`,
    )
    .join(" · ")}</p>`;
}

function metricsBody(db: DatabaseSync, ctx: Ctx) {
  const allSpend = spend(db, ctx.from);
  const s = summary(db, ctx, undefined, allSpend);
  const perRepo = (ctx.repo ? [] : repos(db)).map((repo) => ({
    repo,
    s: summary(
      db,
      { from: ctx.from, repo },
      s.prs.filter((p) => p.repo === repo),
      allSpend,
    ),
  }));
  const noProject = costOf(allSpend.filter((r) => !r.repo && r.key === "unshipped"));
  const activeRows: [string, Summary][] = [
    [scope(ctx), s],
    ...(ctx.repo
      ? []
      : perRepo
          .filter(({ s: r }) => r.merged)
          .map(({ repo, s: r }): [string, Summary] => [repoName(repo), r])),
  ];
  const weekly = weeklyCostPerPr(
    mergedPrs(db, { from: ctx.now - WEEKS * 7 * DAY, repo: ctx.repo }),
    ctx.now,
    WEEKS,
  );
  const max = Math.max(...weekly.map((w) => w.value ?? 0), 0.01);
  const agents = costBy(db, ctx, "agent.name");
  const sources = costBy(db, ctx, "query_source");
  return `${titleRow(ctx, "/metrics", `Metrics, last ${ctx.days} days`, `${scope(ctx)}. Spend figures are estimates at API prices, not your bill.`)}
${kpis([
  ...headline(s).slice(0, 3),
  ["Prompts per PR", num(s.promptsPerPr), `${medianOf(s, "prompts")}, incl. automated`],
  [
    "Spend never shipped",
    usd(s.unshipped),
    s.total
      ? `${pct(s.unshipped / s.total)} of all spend, plus ${usd(s.inOpenPrs)} in open PRs`
      : "no spend yet",
  ],
])}
<div class="row2"><section class="card wide"><h2>Active time by stage, median per merged PR</h2>${stageLegend()}
${activeRows
  .map(
    ([name, r]) =>
      `<div class="activerow"><span style="font-size:13px;font-weight:600">${esc(name)}</span>${stackBar(r.stages)}<span class="num" style="text-align:right;font-weight:700">${duration(r.active)}</span></div>`,
  )
  .join(
    "",
  )}<p class="note">The session's time from the first prompt to the ready-to-ship label, or the merge without one, leaving out gaps of over ${duration(IDLE)}. Working ends when the PR opens; if the session opens another PR before this one merges, the rest counts as that PR's. Hover a segment for its time.</p>
${tierLine(s.prs)}</section>
${meters(
  "Cost by skill",
  [...costBy(db, ctx, "skill.name")].map(([k, v]): [string, number] => [k || "No skill", v]),
  "Estimates at API prices, not your bill.",
)}</div>
<div class="row2"><section class="card wide"><h2>Cost per merged PR, by week</h2>
<div class="cols" style="align-items:end;height:170px;border-bottom:1px solid var(--rule)">${weekly
    .map(
      (w) =>
        `<div title="${plural(w.count, "PR")}" style="display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:4px;height:100%"><span class="val" style="font-size:11px;color:var(--muted)">${usd(w.value)}</span><div style="width:100%;max-width:40px;height:${Math.round(((w.value ?? 0) / max) * 130)}px;background:var(--bar);border-radius:4px 4px 0 0"></div></div>`,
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
${
  ctx.repo
    ? ""
    : tableCard(
        "Projects",
        table(
          [
            "Project",
            "Merged PRs",
            "Cost / PR",
            "Active time",
            "Send-backs",
            "Tiers auto · look · go-ahead",
            "Prompts / PR",
            "Unshipped spend",
          ],
          perRepo.map(({ repo, s: r }) => [
            `<a href="${link("/metrics", { ...ctx, repo })}" style="font-weight:600">${project(repo)}</a>`,
            `<span class="num">${r.merged}</span>`,
            `<span class="num">${usd(r.costPerPr)}</span>`,
            duration(r.active),
            pct(r.sendBackRate),
            `${r.tiers.auto ?? 0} · ${r.tiers.look ?? 0} · ${r.tiers["go-ahead"] ?? 0}`,
            num(r.promptsPerPr),
            usd(r.unshipped),
          ]),
        ),
        noProject ? `Another ${usd(noProject)} of unshipped spend has no project.` : "",
      )
}`;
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
  const all = timeline(db, pr);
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
  return `<section class="card"><div class="detailhead"><div class="kpis facts">${facts.map(([l, v]) => `<div class="kpi"><span class="lbl">${esc(l)}</span><span style="font-size:14px;font-weight:600">${esc(v)}</span></div>`).join("")}</div><a class="more" href="${esc(pr.url)}">Open PR →</a></div>
<span class="lbl">Sessions over time</span>
<div class="legend"><span><span class="sw" style="background:var(--s1)"></span>Claude working</span><span><span class="sw" style="background:var(--live)"></span>Waiting on you</span><span><span class="sw" style="background:var(--s3)"></span>Subagent</span>${marks ? `<span><span class="sw idle"></span>Idle over ${duration(IDLE)}, folded away</span>` : ""}</div>
<div class="scroll"><div class="lanes">${lanes.map(([name, spans]) => `<span style="font-size:13px;font-weight:600">${esc(name)}</span><div class="lane">${spans}${marks}</div>`).join("")}</div></div></section>`;
}

const KEEP_ROW_IN_PLACE = `<script>
{
  const saved = JSON.parse(sessionStorage.getItem("pressedRun"));
  sessionStorage.removeItem("pressedRun");
  const row = document.getElementById("run");
  if (row && saved?.url === location.pathname + location.search) {
    scrollBy(0, row.getBoundingClientRect().top - saved.top);
    if (saved.keyboard) row.querySelector("a")?.focus({ preventScroll: true });
  }
  document.querySelector("tbody")?.addEventListener("click", (e) => {
    const a = e.target.closest('a[href$="#run"]');
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    const { top } = a.closest("tr").getBoundingClientRect();
    const url = a.pathname + a.search;
    sessionStorage.setItem("pressedRun", JSON.stringify({ url, top, keyboard: e.detail === 0 }));
    location.href = url;
  });
}
</script>`;

function runsBody(db: DatabaseSync, ctx: Ctx) {
  const merged = mergedPrs(db, ctx);
  const prs =
    ctx.sort === "cost" ? [...merged].sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0)) : merged;
  const sorts = (["newest", "cost"] as const)
    .map((key) => {
      const on = (ctx.sort ?? "newest") === key;
      return `<a href="${link("/runs", { ...ctx, sort: key === "cost" ? key : null })}"${on ? ' aria-current="true"' : ""}>${key === "cost" ? "Cost" : "Newest"}</a>`;
    })
    .join("");
  const selected =
    ctx.prNumber == null
      ? prs.find((p) => p.session)
      : prs.find((p) => p.number === ctx.prNumber && (!ctx.prRepo || p.repo === ctx.prRepo));
  const noRun = `<p class="note" style="font-size:14px">PR #${ctx.prNumber} has no merged run with a session in the last ${ctx.days} days.</p>`;
  const expired = `<p class="note" style="font-size:14px;padding-top:12px">Some of this run's detailed data is past the ${RETENTION.rowDays} days kept, so its figures are left out.</p>`;
  const detail = selected?.expired
    ? expired
    : selected?.session
      ? timelineSection(db, selected)
      : noRun;
  const missing =
    !selected && ctx.prNumber != null ? `<section id="run" class="card">${noRun}</section>` : "";
  return `${titleRow(ctx, "/runs", "Runs", "Each merged PR with the session that made it. Select one to see where its time and money went.")}
${tableCard(
  "Merged PRs",
  table(
    ["PR", "Project", "Status", "Tier", "Stages", "Active time", "Cost", "Prompts", "Sent back"],
    prs.map((p) => [
      `<a href="${runHref(ctx, p)}" style="font-weight:600;white-space:normal">#${p.number} ${esc(p.title)}</a>`,
      project(p.repo),
      kindPill(kindOf(p)),
      tierPill(p.tier),
      p.active == null ? "—" : `<div class="stagecell">${stackBar(p.stages, 12)}</div>`,
      `<span style="font-weight:600">${duration(p.active)}</span>`,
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
  stageLegend(),
  `<nav aria-label="Sort" class="ranges">${sorts}</nav>`,
)}
${missing}${KEEP_ROW_IN_PLACE}`;
}

export function signInPage() {
  return page(
    "Factory telemetry",
    `<main style="min-height:80vh;justify-content:center;align-items:center"><div class="card" style="align-items:center;gap:16px;padding:32px">
<h1 style="font-size:24px">Factory telemetry</h1><a class="btn primary" href="/auth/login">Sign in with GitHub</a></div></main>`,
  );
}
