import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";

import {
  CLEAR_STATE_COOKIE,
  SIGN_OUT_COOKIE,
  bearerOk,
  finishLogin,
  sessionCookie,
  signedInLogin,
  startLogin,
} from "./auth.ts";
import { PAGES, RANGES, render, signInPage } from "./dashboard.ts";
import type { PagePath } from "./dashboard.ts";
import {
  SIGNAL_NAMES,
  ingest,
  openDb,
  openReadOnly,
  prune,
  prunedAt,
  recordVerdicts,
  runProblem,
} from "./db.ts";
import type { Run, Signal } from "./db.ts";
import { DEFAULT_DEPLOY_WORKFLOW, githubClient, lastSync, syncRepo, syncedAt } from "./github.ts";
import { runQuery } from "./query.ts";

const MAX_BODY = 4 * 1024 * 1024;
const SYNC_EVERY = 5 * 60_000;
const KEEP_ALIVE = 15_000;
const PRUNE_EVERY = 86_400_000;
const PRUNE_RETRY = 5 * 60_000;

type Req = IncomingMessage;
type Res = ServerResponse;
type HttpError = Error & { status?: number };
export type ServerConfig = ReturnType<typeof configFromEnv>;

export function configFromEnv(env = process.env) {
  const required = [
    "INGEST_TOKEN",
    "SESSION_SECRET",
    "GITHUB_CLIENT_ID",
    "GITHUB_CLIENT_SECRET",
    "ALLOWED_LOGIN",
    "PUBLIC_ORIGIN",
  ];
  const missing = required.filter((k) => !env[k]);
  if (missing.length) throw new Error(`missing ${missing.join(", ")}`);
  return {
    dbPath: env.DB_PATH ?? "/data/telemetry.db",
    port: Number(env.PORT ?? 8080),
    ingestToken: env.INGEST_TOKEN!,
    sessionSecret: env.SESSION_SECRET!,
    origin: env.PUBLIC_ORIGIN!,
    clientId: env.GITHUB_CLIENT_ID!,
    clientSecret: env.GITHUB_CLIENT_SECRET!,
    allowedLogin: env.ALLOWED_LOGIN!,
    githubToken: env.GITHUB_TOKEN ?? null,
    deployWorkflow: env.DEPLOY_WORKFLOW
      ? new RegExp(env.DEPLOY_WORKFLOW, "i")
      : DEFAULT_DEPLOY_WORKFLOW,
    repos: (env.TELEMETRY_REPOS ?? "")
      .split(",")
      .map((r) => r.trim().toLowerCase())
      .filter(Boolean),
  };
}

const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 });

function decode(req: Req, buffer: Buffer) {
  if (req.headers["content-encoding"] !== "gzip") return buffer.toString("utf8");
  try {
    return gunzipSync(buffer, { maxOutputLength: MAX_BODY }).toString("utf8");
  } catch {
    throw badRequest("body is not gzip within the size limit");
  }
}

function readBody(req: Req) {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(decode(req, Buffer.concat(chunks)));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

async function readJson(req: Req): Promise<Record<string, unknown>> {
  const text = await readBody(req);
  try {
    const value = JSON.parse(text || "{}");
    if (value && typeof value === "object") return value;
  } catch {
    throw badRequest("body is not JSON");
  }
  throw badRequest("body is not a JSON object");
}

const HARDENING = {
  "x-content-type-options": "nosniff",
  "content-security-policy": "frame-ancestors 'none'",
  "referrer-policy": "same-origin",
};
const send = (
  res: Res,
  status: number,
  body: string,
  headers: Record<string, string | string[]> = {},
) => res.writeHead(status, { ...HARDENING, ...headers }).end(body);
const sendJson = (res: Res, status: number, value: unknown) =>
  send(res, status, JSON.stringify(value), { "content-type": "application/json" });
const redirect = (res: Res, location: string, cookie?: string) =>
  send(res, 302, "", { location, ...(cookie ? { "set-cookie": cookie } : {}) });

export function createApp(
  config: Omit<ServerConfig, "dbPath" | "port">,
  {
    db,
    readDb,
    fetchImpl = fetch,
    now = () => Date.now(),
  }: {
    db: DatabaseSync;
    readDb: DatabaseSync;
    fetchImpl?: typeof fetch;
    now?: () => number;
  },
) {
  const get = config.githubToken ? githubClient(config.githubToken, fetchImpl) : null;
  let syncing: Promise<void> | null = null;
  let triedAt = 0;
  let pruning: Promise<void> | null = null;
  let pruneTriedAt = 0;

  function pruneIfDue() {
    if (pruning || now() - pruneTriedAt < PRUNE_RETRY) return;
    if (now() - prunedAt(db) <= PRUNE_EVERY) return;
    pruneTriedAt = now();
    pruning = prune(db, now())
      .catch((error) => console.error("prune:", error))
      .finally(() => {
        pruning = null;
      });
  }

  async function syncAll() {
    for (const repo of config.repos) {
      try {
        await syncRepo(db, get!, repo, now(), config.deployWorkflow);
      } catch (error) {
        console.error(`sync ${repo}: ${(error as Error).message}`);
      }
    }
  }

  function startSyncIfStale() {
    if (!get || syncing || now() - Math.max(lastSync(db, config.repos), triedAt) < SYNC_EVERY) {
      return syncing;
    }
    triedAt = now();
    syncing = syncAll().finally(() => {
      syncing = null;
    });
    return syncing;
  }

  type Route = (req: Req, res: Res) => unknown;
  const routes: Record<string, Route> = {
    "GET /healthz": (req, res) => send(res, 200, "ok"),
    "POST /query": async (req, res) => {
      if (!bearerOk(req, config.ingestToken)) return send(res, 401, "unauthorized");
      const { sql, limit } = await readJson(req);
      const result = runQuery(readDb, sql, limit);
      return sendJson(res, result.error ? 400 : 200, result);
    },
    // Held open until the sync ends, since the machine suspends when idle (fly.toml), with a space
    // now and then, since a proxy drops a silent connection. JSON allows leading spaces.
    "POST /sync": async (req, res) => {
      if (!bearerOk(req, config.ingestToken)) return send(res, 401, "unauthorized");
      const asked = syncing ? triedAt : now();
      res.writeHead(200, { ...HARDENING, "content-type": "application/json" });
      const beat = setInterval(() => res.write(" "), KEEP_ALIVE);
      await startSyncIfStale();
      clearInterval(beat);
      const repos = config.repos.map((repo) => {
        const at = syncedAt(db, repo);
        return { repo, synced_at: at, fresh: at !== null && asked - at < SYNC_EVERY };
      });
      return res.end(JSON.stringify({ repos }));
    },
    "POST /verdicts": async (req, res) => {
      if (!bearerOk(req, config.ingestToken)) return send(res, 401, "unauthorized");
      const run = await readJson(req);
      const problem = runProblem(run);
      if (problem) return send(res, 400, problem);
      if (!recordVerdicts(db, run as Run, now()))
        return send(res, 400, "no synced PR with a session");
      return sendJson(res, 200, {});
    },
    "GET /auth/login": (req, res) => {
      const { location, cookie } = startLogin(config.clientId, config.origin);
      return redirect(res, location, cookie);
    },
    "GET /auth/callback": async (req, res) => {
      const login = await finishLogin(req, config, fetchImpl);
      if (!login) return send(res, 403, "This dashboard is not yours to open.");
      return send(res, 302, "", {
        location: "/",
        "set-cookie": [sessionCookie(config.sessionSecret, login, now()), CLEAR_STATE_COOKIE],
      });
    },
    "POST /auth/logout": (req, res) => redirect(res, "/", SIGN_OUT_COOKIE),
  };

  async function dashboard(req: Req, res: Res, url: URL) {
    const login = signedInLogin(req, config.sessionSecret, config.allowedLogin, now());
    if (!login) return send(res, 200, signInPage(), { "content-type": "text/html; charset=utf-8" });
    pruneIfDue();
    startSyncIfStale();
    const oldProject = url.pathname.match(/^\/p\/([\w.-]+\/[\w.-]+)$/)?.[1];
    if (oldProject) return redirect(res, `/?repo=${encodeURIComponent(oldProject)}`);
    if (!Object.hasOwn(PAGES, url.pathname)) return send(res, 404, "not found");
    const asked = Number(url.searchParams.get("days"));
    const html = render(db, url.pathname as PagePath, {
      login,
      days: RANGES.includes(asked) ? asked : 30,
      repo: url.searchParams.get("repo")?.toLowerCase() || null,
      prNumber: Number(url.searchParams.get("pr")) || null,
      prRepo: url.searchParams.get("pr_repo")?.toLowerCase() || null,
      sort: url.searchParams.get("sort") === "cost" ? "cost" : null,
      now: now(),
    });
    return send(res, 200, html, { "content-type": "text/html; charset=utf-8" });
  }

  const app = async (req: Req, res: Res) => {
    const url = new URL(req.url!, config.origin);
    try {
      const signal = url.pathname.match(/^\/v1\/(\w+)$/)?.[1];
      if (req.method === "POST" && SIGNAL_NAMES.includes(signal as Signal)) {
        if (!bearerOk(req, config.ingestToken)) return send(res, 401, "unauthorized");
        const text = await readBody(req);
        pruneIfDue();
        try {
          ingest(db, signal as Signal, text, now());
        } catch (error) {
          if (error instanceof SyntaxError) throw badRequest("body is not JSON");
          throw error;
        }
        return sendJson(res, 200, {});
      }
      const route = routes[`${req.method} ${url.pathname}`];
      if (route) return await route(req, res);
      if (req.method === "GET") return await dashboard(req, res, url);
      return send(res, 405, "method not allowed");
    } catch (caught) {
      const error = caught as HttpError;
      if (!error.status) console.error(error);
      return send(res, error.status ?? 500, error.status ? error.message : "internal error");
    }
  };
  return Object.assign(app, { startSyncIfStale });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = configFromEnv();
  const db = openDb(config.dbPath);
  const app = createApp(config, { db, readDb: openReadOnly(config.dbPath) });
  createServer(app).listen(config.port, () => console.log(`factory-telemetry on :${config.port}`));
}
