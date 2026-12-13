import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";

import {
  SIGN_OUT_COOKIE,
  bearerOk,
  finishLogin,
  sessionCookie,
  signedInLogin,
  startLogin,
} from "./auth.mjs";
import { RANGES, overview, project, signInPage } from "./dashboard.mjs";
import { SIGNAL_NAMES, ingest, openDb, openReadOnly, prune } from "./db.mjs";
import { githubClient, lastSync, syncRepo } from "./github.mjs";
import { runQuery } from "./query.mjs";

const MAX_BODY = 10 * 1024 * 1024;
const SYNC_EVERY = 5 * 60_000;
const PRUNE_EVERY = 86_400_000;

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
    ingestToken: env.INGEST_TOKEN,
    sessionSecret: env.SESSION_SECRET,
    origin: env.PUBLIC_ORIGIN,
    clientId: env.GITHUB_CLIENT_ID,
    clientSecret: env.GITHUB_CLIENT_SECRET,
    allowedLogin: env.ALLOWED_LOGIN,
    githubToken: env.GITHUB_TOKEN ?? null,
    repos: (env.TELEMETRY_REPOS ?? "")
      .split(",")
      .map((r) => r.trim())
      .filter(Boolean),
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) reject(Object.assign(new Error("body too large"), { status: 413 }));
      else chunks.push(chunk);
    });
    req.on("end", () => {
      const buffer = Buffer.concat(chunks);
      resolve(
        (req.headers["content-encoding"] === "gzip" ? gunzipSync(buffer) : buffer).toString("utf8"),
      );
    });
    req.on("error", reject);
  });
}

const send = (res, status, body, headers = {}) => res.writeHead(status, headers).end(body);
const sendJson = (res, status, value) =>
  send(res, status, JSON.stringify(value), { "content-type": "application/json" });
const redirect = (res, location, cookie) =>
  send(res, 302, "", { location, ...(cookie ? { "set-cookie": cookie } : {}) });

export function createApp(config, { db, readDb, fetchImpl = fetch, now = () => Date.now() }) {
  const get = config.githubToken ? githubClient(config.githubToken, fetchImpl) : null;
  let pruned = 0;

  async function freshen() {
    if (now() - pruned > PRUNE_EVERY) {
      prune(db, now());
      pruned = now();
    }
    if (!get || now() - (lastSync(db) ?? 0) < SYNC_EVERY) return;
    for (const repo of config.repos) await syncRepo(db, get, repo, now());
  }

  const routes = {
    "GET /healthz": (req, res) => send(res, 200, "ok"),
    "POST /query": async (req, res) => {
      if (!bearerOk(req, config.ingestToken)) return send(res, 401, "unauthorized");
      const { sql, limit } = JSON.parse((await readBody(req)) || "{}");
      const result = runQuery(readDb, sql, limit);
      return sendJson(res, result.error ? 400 : 200, result);
    },
    "GET /auth/login": (req, res) => {
      const { location, cookie } = startLogin(config.clientId, config.origin);
      return redirect(res, location, cookie);
    },
    "GET /auth/callback": async (req, res) => {
      const login = await finishLogin(req, config, fetchImpl);
      if (!login) return send(res, 403, "This dashboard is not yours to open.");
      return redirect(res, "/", sessionCookie(config.sessionSecret, login, now()));
    },
    "POST /auth/logout": (req, res) => redirect(res, "/", SIGN_OUT_COOKIE),
  };

  async function dashboard(req, res, url) {
    const login = signedInLogin(req, config.sessionSecret, now());
    if (!login) return send(res, 200, signInPage(), { "content-type": "text/html; charset=utf-8" });
    await freshen();
    const days = RANGES.includes(Number(url.searchParams.get("days")))
      ? Number(url.searchParams.get("days"))
      : 30;
    const match = url.pathname.match(/^\/p\/([\w.-]+\/[\w.-]+)$/);
    if (url.pathname !== "/" && !match) return send(res, 404, "not found");
    const html = match
      ? project(db, {
          login,
          days,
          repo: match[1],
          prNumber: Number(url.searchParams.get("pr")) || null,
          now: now(),
        })
      : overview(db, { login, days, now: now() });
    return send(res, 200, html, { "content-type": "text/html; charset=utf-8" });
  }

  return async (req, res) => {
    const url = new URL(req.url, config.origin);
    try {
      const signal = url.pathname.match(/^\/v1\/(\w+)$/)?.[1];
      if (req.method === "POST" && SIGNAL_NAMES.includes(signal)) {
        if (!bearerOk(req, config.ingestToken)) return send(res, 401, "unauthorized");
        ingest(db, signal, await readBody(req), now());
        return sendJson(res, 200, {});
      }
      const route = routes[`${req.method} ${url.pathname}`];
      if (route) return await route(req, res);
      if (req.method === "GET") return await dashboard(req, res, url);
      return send(res, 405, "method not allowed");
    } catch (error) {
      console.error(error);
      return send(res, error.status ?? 500, error.status ? error.message : "internal error");
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = configFromEnv();
  const db = openDb(config.dbPath);
  const app = createApp(config, { db, readDb: openReadOnly(config.dbPath) });
  createServer(app).listen(config.port, () => console.log(`factory-telemetry on :${config.port}`));
}
