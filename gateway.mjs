#!/usr/bin/env node
/**
 * Nocturn NNP MCP HTTP gateway.
 * Ops: Bearer NOCTURN_AGENT_SECRET
 * Chat / Cursor / Claude: OAuth 2.1 authorization code + PKCE (anonymous, no account)
 *
 * Discovery:
 *   GET /.well-known/oauth-protected-resource
 *   GET /.well-known/oauth-authorization-server
 * Auth:
 *   GET|POST /authorize   browser consent → redirect with code
 *   POST /register        dynamic client registration
 *   POST /token           code|refresh → access_token
 * MCP Streamable HTTP (JSON-RPC at /):
 *   POST /  initialize | tools/list | tools/call | ping
 *   (no Bearer → 401 + WWW-Authenticate; web /h5 stay anonymous elsewhere)
 * REST helpers:
 *   GET  /tools
 *   POST /tools/call
 * Legacy anonymous (non-MCP clients):
 *   POST /session/start → POST /session
 */
import http from "node:http";
import { randomBytes } from "node:crypto";
import {
  TOOLS,
  callTool,
  callToolAsSession,
  chatSessionView,
  closeChatSession,
  getDeck,
  getRelay,
  listenerToolNames,
  openChatSession,
} from "./tools.mjs";
import * as oauth from "./oauth.mjs";

const HOST = process.env.MCP_LISTEN_HOST || "127.0.0.1";
const PORT = Number(process.env.MCP_LISTEN_PORT || 8792);
const SECRET = (process.env.NOCTURN_AGENT_SECRET || "").trim();
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
// Minting a listener is the expensive step (a relay join + a 2h slot), so
// /session/start and the OAuth consent POST share one bucket.
const MINT_PER_MINUTE = 12;
// Opening a consent page is cheap but still allocates a pending request; cap it
// separately so one client can't hold thousands of half-finished authorizations.
const AUTHORIZE_PER_MINUTE = 20;
const REGISTER_PER_MINUTE = 10;
const RATE_WINDOW_MS = 60_000;
/** @type {Map<string, number>} */
const challenges = new Map();
/** @type {Map<string, number[]>} */
const mintHits = new Map();
/** @type {Map<string, number[]>} */
const authorizeHits = new Map();
/** @type {Map<string, number[]>} */
const registerHits = new Map();

function json(res, status, body, extraHeaders = {}) {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(raw),
    ...extraHeaders,
  });
  res.end(raw);
}

function html(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let n = 0;
    req.on("data", (c) => {
      n += c.length;
      if (n > 1 << 20) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readBody(req) {
  const raw = await readRaw(req);
  if (!raw) return {};
  const ct = req.headers["content-type"] || "";
  if (ct.includes("application/json")) {
    try {
      return JSON.parse(raw);
    } catch (err) {
      throw err;
    }
  }
  return oauth.parseFormOrJson(raw, ct);
}

function bearerOf(req) {
  const h = req.headers.authorization || "";
  const bearer = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  const alt = (req.headers["x-nocturn-agent-secret"] || "").toString().trim();
  return bearer || alt;
}

function isOps(token) {
  return !!SECRET && token === SECRET;
}

function sessionFromBearer(token) {
  if (!token || isOps(token)) return null;
  return oauth.resolveAccessToken(token) || (chatSessionView(token) ? token : null);
}

function unauthorized(res) {
  return json(res, 401, { error: "unauthorized" }, {
    "WWW-Authenticate": oauth.wwwAuthenticate(),
  });
}

// --- MCP Streamable HTTP ---------------------------------------------------
// Protocol revisions this server speaks, newest first. A client that asks for
// one of these gets it echoed back; anything else gets the newest, which the
// client may reject.
const MCP_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MCP_LATEST = MCP_VERSIONS[0];
const MCP_SESSION_TTL_MS = 6 * 60 * 60 * 1000;
/** @type {Map<string, number>} */
const mcpSessions = new Map();

function negotiateVersion(requested) {
  const v = String(requested || "").trim();
  return MCP_VERSIONS.includes(v) ? v : MCP_LATEST;
}

function newMcpSession() {
  const id = randomBytes(18).toString("hex");
  mcpSessions.set(id, Date.now() + MCP_SESSION_TTL_MS);
  return id;
}

/** Unknown session ids are 404 per spec; a missing one is tolerated (older clients). */
function sessionKnown(id) {
  const exp = mcpSessions.get(id);
  if (!exp) return false;
  if (exp <= Date.now()) {
    mcpSessions.delete(id);
    return false;
  }
  return true;
}

function wantsSseOnly(req) {
  const accept = String(req.headers.accept || "");
  return accept.includes("text/event-stream") && !accept.includes("application/json");
}

/**
 * JSON-RPC over either a JSON body or a single SSE event. Streamable HTTP lets
 * a server answer a POST with either; clients that ask for SSE only (no
 * application/json in Accept) get one `message` event and the stream closes,
 * because this server never sends anything unsolicited.
 */
function rpcSend(req, res, status, payload, extraHeaders = {}) {
  if (wantsSseOnly(req)) {
    const body = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
    res.writeHead(status, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Content-Length": Buffer.byteLength(body),
      ...extraHeaders,
    });
    return res.end(body);
  }
  return json(res, status, payload, extraHeaders);
}

function rpcResult(req, res, id, result, extraHeaders = {}) {
  return rpcSend(req, res, 200, { jsonrpc: "2.0", id: id ?? null, result }, extraHeaders);
}

function rpcError(req, res, id, code, message, httpStatus = 200) {
  return rpcSend(req, res, httpStatus, {
    jsonrpc: "2.0",
    id: id ?? null,
    error: { code, message },
  });
}

function toolsForAuth(token) {
  if (isOps(token)) return TOOLS;
  const sid = sessionFromBearer(token);
  if (!sid) return null;
  const allow = new Set(listenerToolNames());
  return TOOLS.filter((t) => allow.has(t.name));
}

async function handleMcpRpc(req, res, msg) {
  if (!msg || msg.jsonrpc !== "2.0" || !msg.method) {
    return rpcError(req, res, msg?.id, -32600, "invalid JSON-RPC request");
  }
  const { id, method, params } = msg;
  const token = bearerOf(req);

  // OAuth-protected MCP resource: bare POSTs advertise Bearer (not 404).
  // Web /h5 anonymous listen stays on the relay; Agent path requires nocturn:listener.
  if (!token) return unauthorized(res);

  if (method === "initialize") {
    const session = newMcpSession();
    return rpcResult(req, res, id, {
      protocolVersion: negotiateVersion(params?.protocolVersion),
      serverInfo: { name: "nocturn-nnp-mcp", version: "0.4.0" },
      capabilities: { tools: {} },
      instructions:
        "Nocturn listener MCP. Scope nocturn:listener. Use presence_join_listener → presence_list_djs → presence_tune_in. Web /h5 stays anonymous; this Agent path uses OAuth Bearer.",
    }, { "Mcp-Session-Id": session });
  }
  // A session id that we never issued (or already expired) means the client
  // must start over — spec asks for 404 here.
  const mcpSession = String(req.headers["mcp-session-id"] || "").trim();
  if (mcpSession && !sessionKnown(mcpSession)) {
    return rpcError(req, res, id, -32000, "unknown MCP session — send initialize again", 404);
  }
  if (method === "notifications/initialized") {
    res.writeHead(202, { "Content-Length": "0" });
    return res.end();
  }
  if (method === "ping") {
    return rpcResult(req, res, id, {});
  }
  if (method === "tools/list") {
    const tools = toolsForAuth(token);
    if (!tools) return unauthorized(res);
    return rpcResult(req, res, id, { tools });
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};
    if (!name) return rpcError(req, res, id, -32602, "name required");
    try {
      let result;
      if (isOps(token)) {
        const sessionHeader = (req.headers["x-nocturn-session"] || "").toString().trim();
        result = sessionHeader
          ? await callToolAsSession(sessionHeader, name, args)
          : await callTool(name, args);
      } else {
        const sid = sessionFromBearer(token);
        if (!sid) return unauthorized(res);
        result = await callToolAsSession(sid, name, args);
      }
      return rpcResult(req, res, id, {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      });
    } catch (err) {
      return rpcError(req, res, id, -32000, err.message || String(err));
    }
  }
  if (id !== undefined) return rpcError(req, res, id, -32601, `method not found: ${method}`);
  res.writeHead(204);
  return res.end();
}

/**
 * Client IP for rate limiting.
 *
 * Only proxy-written headers are trusted. `X-Forwarded-For` is taken from its
 * LAST entry because nginx uses `$proxy_add_x_forwarded_for`, which appends the
 * peer address to whatever the client sent — the first entry is attacker
 * controlled and rotating it used to defeat every limiter here.
 */
function clientIp(req) {
  const real = req.headers["x-real-ip"];
  if (typeof real === "string" && real.trim()) return real.trim();
  const xf = req.headers["x-forwarded-for"];
  if (typeof xf === "string" && xf.trim()) {
    const parts = xf.split(",").map((p) => p.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return req.socket?.remoteAddress || "local";
}

/** Sliding-window limiter shared by the mint/authorize/register buckets. */
function allow(bucket, ip, limit) {
  const now = Date.now();
  const recent = (bucket.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (recent.length >= limit) {
    bucket.set(ip, recent);
    return false;
  }
  recent.push(now);
  bucket.set(ip, recent);
  return true;
}

function allowMint(ip) {
  return allow(mintHits, ip, MINT_PER_MINUTE);
}

function allowAuthorize(ip) {
  return allow(authorizeHits, ip, AUTHORIZE_PER_MINUTE);
}

function allowRegister(ip) {
  return allow(registerHits, ip, REGISTER_PER_MINUTE);
}

/** Drop idle limiter keys so per-IP maps can't grow without bound. */
function sweepRateBuckets() {
  const now = Date.now();
  for (const bucket of [mintHits, authorizeHits, registerHits]) {
    for (const [ip, stamps] of bucket) {
      const recent = stamps.filter((t) => now - t < RATE_WINDOW_MS);
      if (recent.length) bucket.set(ip, recent);
      else bucket.delete(ip);
    }
  }
}

function takeChallenge(id) {
  const exp = challenges.get(id);
  if (!exp) return false;
  challenges.delete(id);
  return exp >= Date.now();
}

setInterval(() => {
  const now = Date.now();
  for (const [id, exp] of challenges) {
    if (exp <= now) challenges.delete(id);
  }
  sweepRateBuckets();
  for (const [id, exp] of mcpSessions) {
    if (exp <= now) mcpSessions.delete(id);
  }
}, 30_000).unref?.();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  try {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "")) {
      // An MCP client opening the listening stream: we never push unsolicited
      // messages, so decline the way the spec allows instead of handing it JSON.
      if (String(req.headers.accept || "").includes("text/event-stream")) {
        res.writeHead(405, { Allow: "POST, DELETE", "Content-Length": "0" });
        return res.end();
      }
      return json(res, 200, {
        ok: true,
        service: "nocturn-mcp",
        transport: "streamable-http",
        mcp: { post: "/", methods: ["initialize", "tools/list", "tools/call", "ping"], protocolVersions: MCP_VERSIONS },
        oauth: {
          scope: "nocturn:listener",
          protectedResource: `${oauth.publicBase()}/.well-known/oauth-protected-resource`,
          authorizationServer: `${oauth.publicBase()}/.well-known/oauth-authorization-server`,
        },
        rest: { tools: "/tools", call: "/tools/call", health: "/health" },
        note: "Agent MCP uses OAuth Bearer (nocturn:listener). Web /h5 anonymous listen is separate.",
      });
    }

    if (req.method === "GET" && url.pathname === "/health") {
      return json(res, 200, {
        ok: true,
        service: "nocturn-mcp",
        nnp: 1,
        relay: getRelay(),
        deck: getDeck() || null,
        tools: TOOLS.length,
        hasAgentSecret: !!SECRET,
        oauth: true,
        publicUrl: oauth.publicBase(),
      });
    }

    // MCP Streamable HTTP JSON-RPC (nginx /mcp/ → /)
    if (req.method === "POST" && (url.pathname === "/" || url.pathname === "")) {
      const body = await readBody(req);
      if (Array.isArray(body)) {
        // Batch not required; reject clearly.
        return json(res, 400, { error: "JSON-RPC batch not supported" });
      }
      return handleMcpRpc(req, res, body);
    }

    // Server-initiated streams are not implemented (every tool is a reply to a
    // call), so the listening GET is declined the way the spec allows.
    if (
      req.method === "GET"
      && (url.pathname === "/" || url.pathname === "")
      && String(req.headers.accept || "").includes("text/event-stream")
    ) {
      res.writeHead(405, { Allow: "POST, DELETE", "Content-Length": "0" });
      return res.end();
    }

    if (req.method === "DELETE" && (url.pathname === "/" || url.pathname === "")) {
      const sid = String(req.headers["mcp-session-id"] || "").trim();
      if (!sid) return json(res, 400, { error: "Mcp-Session-Id required" });
      const dropped = mcpSessions.delete(sid);
      return json(res, dropped ? 200 : 404, { ok: dropped });
    }

    if (
      req.method === "GET"
      && (url.pathname === "/.well-known/oauth-protected-resource"
        || url.pathname === "/.well-known/oauth-protected-resource/")
    ) {
      return json(res, 200, oauth.protectedResourceMetadata());
    }
    if (
      req.method === "GET"
      && (url.pathname === "/.well-known/oauth-authorization-server"
        || url.pathname === "/.well-known/openid-configuration")
    ) {
      return json(res, 200, oauth.authorizationServerMetadata());
    }

    if (req.method === "POST" && url.pathname === "/register") {
      if (!allowRegister(clientIp(req))) return json(res, 429, { error: "slow down" });
      const body = await readBody(req);
      const registered = oauth.registerClient(body);
      return json(res, 201, registered);
    }

    if (req.method === "GET" && url.pathname === "/authorize") {
      // Every consent page holds a pending request that becomes a listener.
      if (!allowAuthorize(clientIp(req))) {
        return html(res, 429, oauth.authorizePageHtml("", "请求太频繁，请稍后再试。"));
      }
      try {
        const rid = oauth.beginAuthorize(Object.fromEntries(url.searchParams));
        return html(res, 200, oauth.authorizePageHtml(rid));
      } catch (err) {
        return html(res, Number(err.status) || 400, oauth.authorizePageHtml("", String(err.message || err)));
      }
    }
    if (req.method === "POST" && url.pathname === "/authorize") {
      // Same bucket as /session/start: this is where a real listener is minted.
      if (!allowMint(clientIp(req))) {
        return html(res, 429, oauth.authorizePageHtml("", "请求太频繁，请稍后再试。"));
      }
      const body = await readBody(req);
      const done = await oauth.completeAuthorize(String(body.rid || ""));
      res.writeHead(302, { Location: done.redirect });
      return res.end();
    }

    if (req.method === "POST" && url.pathname === "/token") {
      const raw = await readRaw(req);
      const body = oauth.parseFormOrJson(raw, req.headers["content-type"] || "");
      const tokens = await oauth.exchangeToken(body);
      return json(res, 200, tokens);
    }

    if (req.method === "GET" && url.pathname === "/tools") {
      const token = bearerOf(req);
      if (isOps(token)) return json(res, 200, { nnp: 1, tools: TOOLS });
      const sid = sessionFromBearer(token);
      if (sid) {
        const allow = new Set(listenerToolNames());
        return json(res, 200, { nnp: 1, tools: TOOLS.filter((t) => allow.has(t.name)) });
      }
      return unauthorized(res);
    }

    // Legacy anonymous handshake for scripts / H5 helpers (not Cursor OAuth).
    if (req.method === "POST" && url.pathname === "/session/start") {
      if (!allowMint(clientIp(req))) return json(res, 429, { error: "slow down" });
      const challenge = randomBytes(16).toString("hex");
      challenges.set(challenge, Date.now() + CHALLENGE_TTL_MS);
      return json(res, 200, {
        ok: true,
        challenge,
        expiresIn: Math.floor(CHALLENGE_TTL_MS / 1000),
      });
    }
    if (req.method === "POST" && url.pathname === "/session") {
      const body = await readBody(req);
      const challenge = String(body.challenge || "").trim();
      if (!challenge || !takeChallenge(challenge)) {
        return json(res, 401, { error: "challenge required — POST /session/start first" });
      }
      const opened = await openChatSession();
      return json(res, 200, { ok: true, ...opened });
    }
    if (req.method === "GET" && url.pathname === "/session") {
      const token = bearerOf(req);
      const sid = sessionFromBearer(token);
      const view = sid ? chatSessionView(sid) : null;
      if (!view) return unauthorized(res);
      return json(res, 200, { ok: true, ...view });
    }
    if (req.method === "DELETE" && url.pathname === "/session") {
      const token = bearerOf(req);
      const sid = sessionFromBearer(token);
      if (!sid) return unauthorized(res);
      closeChatSession(sid);
      oauth.revokeAccessToken(token);
      return json(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/tools/call") {
      const token = bearerOf(req);
      const body = await readBody(req);
      const name = body.name || body.tool;
      const args = body.arguments || body.args || {};
      if (!name) return json(res, 400, { error: "name required" });
      const sessionHeader = (req.headers["x-nocturn-session"] || "").toString().trim();
      let result;
      if (isOps(token) && sessionHeader) {
        result = await callToolAsSession(sessionHeader, name, args);
      } else if (isOps(token)) {
        result = await callTool(name, args);
      } else {
        const sid = sessionFromBearer(token);
        if (!sid) return unauthorized(res);
        result = await callToolAsSession(sid, name, args);
      }
      return json(res, 200, { ok: true, result });
    }

    json(res, 404, { error: "not found" });
  } catch (err) {
    const status = Number(err.status) || 500;
    if (status === 401) {
      return json(res, 401, { error: err.message || "unauthorized" }, {
        "WWW-Authenticate": oauth.wwwAuthenticate(),
      });
    }
    json(res, status, { error: err.message || String(err) });
  }
});

server.listen(PORT, HOST, () => {
  process.stderr.write(
    `nocturn-mcp gateway on http://${HOST}:${PORT} · relay ${getRelay()} · ops ${SECRET ? "set" : "MISSING"} · oauth ${oauth.publicBase()}\n`,
  );
});
