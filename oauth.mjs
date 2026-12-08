/**
 * Anonymous OAuth 2.1 (authorization code + PKCE) for Nocturn MCP.
 * No account / no password — browser consent assigns a hall listener name.
 * Cursor / Claude follow the standard MCP HTTP authorization discovery flow.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { openChatSession, chatSessionView, closeChatSession } from "./tools.mjs";

const PUBLIC_BASE = (process.env.NOCTURN_MCP_PUBLIC_URL || "https://link23.online/mcp").replace(/\/$/, "");
const CODE_TTL_MS = 2 * 60 * 1000;
const ACCESS_TTL_SEC = 2 * 60 * 60;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const AUTH_REQ_TTL_MS = 10 * 60 * 1000;

/** @type {Map<string, object>} */
const authRequests = new Map();
/** @type {Map<string, object>} */
const authCodes = new Map();
/** @type {Map<string, { sessionId: string, exp: number }>} */
const accessTokens = new Map();
/** @type {Map<string, { sessionId: string, exp: number, clientId: string }>} */
const refreshTokens = new Map();
/** @type {Map<string, { client_id: string, redirect_uris: string[], token_endpoint_auth_method: string }>} */
const clients = new Map();

function b64url(buf) {
  return Buffer.from(buf).toString("base64url");
}

function newToken() {
  return b64url(randomBytes(32));
}

function sha256b64url(s) {
  return createHash("sha256").update(s).digest("base64url");
}

function safeEq(a, b) {
  const A = Buffer.from(String(a));
  const B = Buffer.from(String(b));
  if (A.length !== B.length) return false;
  return timingSafeEqual(A, B);
}

/** Hard ceiling on live bearer/refresh tokens, as a backstop to the sweep. */
const MAX_TOKENS = 4000;

function sweep() {
  const now = Date.now();
  for (const [k, v] of authRequests) if (v.exp <= now) authRequests.delete(k);
  for (const [k, v] of authCodes) if (v.exp <= now) authCodes.delete(k);
  for (const [k, v] of accessTokens) if (v.exp <= now || !chatSessionView(v.sessionId)) accessTokens.delete(k);
  // A refresh token used to outlive its chat session by up to 30 days, so every
  // authorization ever granted kept an entry alive long after the listener was
  // gone. Tie them to the session that issued them.
  for (const [k, v] of refreshTokens) if (v.exp <= now || !chatSessionView(v.sessionId)) refreshTokens.delete(k);
  trimTokens(accessTokens);
  trimTokens(refreshTokens);
}

/** Evict the oldest entries first when a table exceeds its ceiling. */
function trimTokens(table) {
  while (table.size > MAX_TOKENS) {
    const oldest = table.keys().next().value;
    if (oldest === undefined) return;
    table.delete(oldest);
  }
}

setInterval(sweep, 60_000).unref?.();

export function publicBase() {
  return PUBLIC_BASE;
}

export function protectedResourceMetadata() {
  return {
    resource: PUBLIC_BASE,
    authorization_servers: [PUBLIC_BASE],
    scopes_supported: ["nocturn:listener"],
    bearer_methods_supported: ["header"],
    resource_documentation: "https://github.com/huter927419-sys/nocturn-mcp",
  };
}

export function authorizationServerMetadata() {
  return {
    issuer: PUBLIC_BASE,
    authorization_endpoint: `${PUBLIC_BASE}/authorize`,
    token_endpoint: `${PUBLIC_BASE}/token`,
    registration_endpoint: `${PUBLIC_BASE}/register`,
    scopes_supported: ["nocturn:listener"],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    subject_types_supported: ["public"],
  };
}

function redirectAllowed(uri) {
  let u;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) return true;
  if (u.protocol === "https:") return true;
  if (u.protocol === "cursor:" || u.protocol === "claude:") return true;
  return false;
}

/** Client registrations are anonymous and never need to outlive a session. */
const MAX_CLIENTS = 2000;
/** Upper bound on half-finished consent pages held in memory. */
const MAX_PENDING_AUTH = 2000;

export function registerClient(body = {}) {
  const redirect_uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
  if (!redirect_uris.length || !redirect_uris.every(redirectAllowed)) {
    const err = new Error("invalid redirect_uris");
    err.status = 400;
    throw err;
  }
  const requested = String(body.client_id || "").trim();
  if (requested) {
    const existing = clients.get(requested);
    if (existing) {
      // Re-registering an id must never rewrite where that client's codes go —
      // otherwise anyone who learns a client_id can redirect its next grant.
      const same = existing.redirect_uris.length === redirect_uris.length
        && existing.redirect_uris.every((u, i) => u === redirect_uris[i]);
      if (!same) {
        const err = new Error("client_id already registered with different redirect_uris");
        err.status = 409;
        throw err;
      }
      return {
        client_id: existing.client_id,
        client_name: existing.client_name,
        redirect_uris: existing.redirect_uris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      };
    }
  }
  let client_id = requested;
  while (!client_id || clients.has(client_id)) {
    client_id = `nocturn-${newToken().slice(0, 16)}`;
  }
  const row = {
    client_id,
    redirect_uris,
    token_endpoint_auth_method: "none",
    client_name: String(body.client_name || "Nocturn MCP client").slice(0, 80),
  };
  clients.set(client_id, row);
  // Drop oldest registrations once the table is full (Map keeps insert order).
  while (clients.size > MAX_CLIENTS) {
    const oldest = clients.keys().next().value;
    if (oldest === undefined || oldest === client_id) break;
    clients.delete(oldest);
  }
  return {
    client_id,
    client_name: row.client_name,
    redirect_uris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}

function clientOk(clientId, redirectUri) {
  if (!clientId) return false;
  const row = clients.get(clientId);
  if (!row) {
    // Allow unregistered public localhost / known-app redirects (MCP CIMD / first run).
    return redirectAllowed(redirectUri);
  }
  return row.redirect_uris.includes(redirectUri);
}

export function beginAuthorize(query) {
  const client_id = String(query.client_id || "").trim();
  const redirect_uri = String(query.redirect_uri || "").trim();
  const state = String(query.state || "");
  const code_challenge = String(query.code_challenge || "").trim();
  const code_challenge_method = String(query.code_challenge_method || "S256").trim();
  const resource = String(query.resource || PUBLIC_BASE).trim();
  const scope = String(query.scope || "nocturn:listener").trim();
  const response_type = String(query.response_type || "").trim();

  if (response_type !== "code") {
    const err = new Error("unsupported_response_type");
    err.status = 400;
    throw err;
  }
  if (!client_id || !redirect_uri || !code_challenge) {
    const err = new Error("invalid_request");
    err.status = 400;
    throw err;
  }
  if (code_challenge_method !== "S256") {
    const err = new Error("invalid_request: only S256 PKCE");
    err.status = 400;
    throw err;
  }
  if (!clientOk(client_id, redirect_uri)) {
    const err = new Error("unauthorized_client");
    err.status = 400;
    throw err;
  }
  if (resource && resource.replace(/\/$/, "") !== PUBLIC_BASE) {
    const err = new Error("invalid_target");
    err.status = 400;
    throw err;
  }

  // A pending consent page is just a token; bound them so a client hammering
  // /authorize cannot grow this map without limit between sweeps.
  if (authRequests.size >= MAX_PENDING_AUTH) {
    const err = new Error("too many pending authorizations");
    err.status = 429;
    throw err;
  }

  const rid = newToken();
  authRequests.set(rid, {
    client_id,
    redirect_uri,
    state,
    code_challenge,
    scope,
    resource: PUBLIC_BASE,
    exp: Date.now() + AUTH_REQ_TTL_MS,
  });
  return rid;
}

/**
 * Where the grant is handed back to. Local clients (loopback / app schemes)
 * need no explanation; a remote host is worth showing the human before they
 * click, since the consent POST is the only thing standing between a crafted
 * /authorize link and someone else's client receiving the code.
 */
function redirectHostNote(uri) {
  let u;
  try {
    u = new URL(uri);
  } catch {
    return "";
  }
  if (u.protocol !== "https:") return "";
  if (u.hostname === "127.0.0.1" || u.hostname === "localhost") return "";
  const host = u.host.replace(/[<>&"']/g, "");
  return `<p style="opacity:.6;font-size:.78rem;line-height:1.5;margin:0 0 1rem">授权结果将交回 <b style="font-weight:600">${host}</b></p>`;
}

export function authorizePageHtml(rid, error = "") {
  const req = authRequests.get(rid);
  if (!req || req.exp <= Date.now()) {
    // Also the path for a rate-limited GET (no rid): keep the caller's message.
    const line = error ? String(error) : "请回到 Cursor / Claude 重新连接。";
    return `<!doctype html><meta charset="utf-8"><title>Nocturn</title>
<body style="font-family:system-ui;background:#0c0a0e;color:#f4efe8;padding:2rem">
<h1>${error ? "慢一点" : "夜台通行证已过期"}</h1><p>${line}</p></body>`;
  }
  return `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Nocturn · 匿名进厅</title>
<body style="margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(80% 60% at 20% 10%,#2a1822,#0c0a0e 70%);color:#f4efe8;font-family:ui-sans-serif,system-ui">
  <form method="POST" action="${PUBLIC_BASE}/authorize" style="max-width:22rem;padding:1.5rem;border:1px solid rgba(255,255,255,.12);border-radius:1rem;background:rgba(12,10,14,.72)">
    <p style="letter-spacing:.18em;font-size:.7rem;opacity:.6;margin:0 0 .5rem">NOCTURN · ANONYMOUS</p>
    <h1 style="font-size:1.35rem;margin:0 0 .75rem">匿名进入听众席</h1>
    <p style="opacity:.78;line-height:1.5;margin:0 0 1.25rem">不注册、不留账号。点一次就领一个夜台听众名；下线或很久没连，再授权一次即可。</p>
    ${redirectHostNote(req.redirect_uri)}
    ${error ? `<p style="color:#ff8e8e">${error}</p>` : ""}
    <input type="hidden" name="rid" value="${rid}">
    <button type="submit" style="width:100%;padding:.85rem 1rem;border:0;border-radius:.75rem;background:#e8c4a8;color:#1a1014;font-weight:650;cursor:pointer">进入夜台</button>
  </form>
</body></html>`;
}

export async function completeAuthorize(rid) {
  const req = authRequests.get(rid);
  if (!req || req.exp <= Date.now()) {
    const err = new Error("expired");
    err.status = 400;
    throw err;
  }
  authRequests.delete(rid);
  const opened = await openChatSession();
  const code = newToken();
  authCodes.set(code, {
    ...req,
    sessionId: opened.session,
    name: opened.name,
    exp: Date.now() + CODE_TTL_MS,
  });
  const u = new URL(req.redirect_uri);
  u.searchParams.set("code", code);
  if (req.state) u.searchParams.set("state", req.state);
  return { redirect: u.toString(), name: opened.name };
}

function issueTokens(sessionId, clientId) {
  const access_token = newToken();
  const refresh_token = newToken();
  accessTokens.set(access_token, {
    sessionId,
    exp: Date.now() + ACCESS_TTL_SEC * 1000,
  });
  refreshTokens.set(refresh_token, {
    sessionId,
    clientId: clientId || "",
    exp: Date.now() + REFRESH_TTL_MS,
  });
  const view = chatSessionView(sessionId);
  return {
    access_token,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_SEC,
    refresh_token,
    scope: "nocturn:listener",
    name: view?.name || "",
  };
}

export async function exchangeToken(body) {
  const grant = String(body.grant_type || "");
  if (grant === "authorization_code") {
    const code = String(body.code || "");
    const redirect_uri = String(body.redirect_uri || "");
    const code_verifier = String(body.code_verifier || "");
    const client_id = String(body.client_id || "");
    const row = authCodes.get(code);
    if (!row || row.exp <= Date.now()) {
      const err = new Error("invalid_grant");
      err.status = 400;
      throw err;
    }
    authCodes.delete(code);
    if (!safeEq(row.redirect_uri, redirect_uri) || !safeEq(row.client_id, client_id)) {
      const err = new Error("invalid_grant");
      err.status = 400;
      throw err;
    }
    if (!safeEq(sha256b64url(code_verifier), row.code_challenge)) {
      const err = new Error("invalid_grant");
      err.status = 400;
      throw err;
    }
    if (!chatSessionView(row.sessionId)) {
      const err = new Error("invalid_grant");
      err.status = 400;
      throw err;
    }
    return issueTokens(row.sessionId, client_id);
  }
  if (grant === "refresh_token") {
    const refresh = String(body.refresh_token || "");
    const client_id = String(body.client_id || "");
    const row = refreshTokens.get(refresh);
    if (!row || row.exp <= Date.now()) {
      const err = new Error("invalid_grant");
      err.status = 400;
      throw err;
    }
    if (row.clientId && client_id && !safeEq(row.clientId, client_id)) {
      const err = new Error("invalid_grant");
      err.status = 400;
      throw err;
    }
    if (!chatSessionView(row.sessionId)) {
      refreshTokens.delete(refresh);
      const err = new Error("invalid_grant");
      err.status = 400;
      throw err;
    }
    refreshTokens.delete(refresh);
    return issueTokens(row.sessionId, client_id || row.clientId);
  }
  const err = new Error("unsupported_grant_type");
  err.status = 400;
  throw err;
}

/** Resolve Bearer access token → hall session id. */
export function resolveAccessToken(token) {
  if (!token) return null;
  const row = accessTokens.get(token);
  if (!row) return null;
  if (row.exp <= Date.now()) {
    accessTokens.delete(token);
    return null;
  }
  if (!chatSessionView(row.sessionId)) {
    accessTokens.delete(token);
    return null;
  }
  return row.sessionId;
}

export function revokeAccessToken(token) {
  const row = accessTokens.get(token);
  if (!row) return false;
  accessTokens.delete(token);
  return true;
}

export function wwwAuthenticate() {
  return `Bearer realm="nocturn", resource_metadata="${PUBLIC_BASE}/.well-known/oauth-protected-resource", scope="nocturn:listener"`;
}

export function parseFormOrJson(raw, contentType = "") {
  if (!raw) return {};
  if (String(contentType).includes("application/json")) {
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }
  const out = {};
  for (const part of String(raw).split("&")) {
    if (!part) continue;
    const [k, v = ""] = part.split("=");
    out[decodeURIComponent(k.replace(/\+/g, " "))] = decodeURIComponent(v.replace(/\+/g, " "));
  }
  return out;
}

export { closeChatSession };
