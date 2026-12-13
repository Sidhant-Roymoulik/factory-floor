import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const SESSION_COOKIE = "ft_session";
const STATE_COOKIE = "ft_oauth_state";
const SESSION_DAYS = 30;

const sign = (secret, value) => createHmac("sha256", secret).update(value).digest("base64url");

export function sameSecret(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
}

export function bearerOk(req, token) {
  const header = req.headers.authorization ?? "";
  return Boolean(token) && header.startsWith("Bearer ") && sameSecret(header.slice(7), token);
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return "";
  }
}

export function cookies(req) {
  return Object.fromEntries(
    (req.headers.cookie ?? "")
      .split(";")
      .map((c) => c.trim().split("="))
      .filter(([k, v]) => k && v)
      .map(([k, v]) => [k, safeDecode(v)]),
  );
}

export function sessionCookie(secret, login, now = Date.now()) {
  const value = `${login}.${now + SESSION_DAYS * 86_400_000}`;
  return `${SESSION_COOKIE}=${value}.${sign(secret, value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_DAYS * 86_400}`;
}

const sameLogin = (a, b) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();

export function signedInLogin(req, secret, allowedLogin, now = Date.now()) {
  const raw = cookies(req)[SESSION_COOKIE];
  if (!raw) return null;
  const [login, expires, mac] = raw.split(".");
  if (!sameSecret(mac, sign(secret, `${login}.${expires}`))) return null;
  return Number(expires) > now && sameLogin(login, allowedLogin) ? login : null;
}

export function startLogin(clientId, origin) {
  const state = randomBytes(16).toString("base64url");
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", `${origin}/auth/callback`);
  url.searchParams.set("scope", "");
  url.searchParams.set("state", state);
  return {
    location: url.toString(),
    cookie: `${STATE_COOKIE}=${state}; Path=/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=600`,
  };
}

export async function finishLogin(req, config, fetchImpl = fetch) {
  const url = new URL(req.url, config.origin);
  const state = url.searchParams.get("state");
  if (!state || !sameSecret(state, cookies(req)[STATE_COOKIE])) return null;
  const tokenRes = await fetchImpl("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      code: url.searchParams.get("code"),
      redirect_uri: `${config.origin}/auth/callback`,
    }),
  });
  const { access_token: accessToken } = await tokenRes.json();
  if (!accessToken) return null;
  const userRes = await fetchImpl("https://api.github.com/user", {
    headers: { authorization: `Bearer ${accessToken}`, "user-agent": "factory-telemetry" },
  });
  const { login } = await userRes.json();
  return sameLogin(login, config.allowedLogin) ? login : null;
}

export const CLEAR_STATE_COOKIE = `${STATE_COOKIE}=; Path=/auth; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
export const SIGN_OUT_COOKIE = `${SESSION_COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
