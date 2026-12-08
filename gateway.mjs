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
  getRelay,
  listenerToolNames,
  openChatSession,
} from "./tools.mjs";
import * as oauth from "./oauth.mjs";

const HOST = process.env.MCP_LISTEN_HOST || "127.0.0.1";
const PORT = Number(process.env.MCP_LISTEN_PORT || 8792);
const SECRET = (process.env.NOCTURN_AGENT_SECRET || "").trim();
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const MINT_PER_MINUTE = 12;
/** @type {Map<string, number>} */
const challenges = new Map();
/** @type {Map<string, number[]>} */
const mintHits = new Map();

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

function rpcResult(res, id, result) {
  return json(res, 200, { jsonrpc: "2.0", id: id ?? null, result });
}

function rpcError(res, id, code, message, httpStatus = 200) {
  return json(res, httpStatus, {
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
    return rpcError(res, msg?.id, -32600, "invalid JSON-RPC request");
  }
  const { id, method, params } = msg;
  const token = bearerOf(req);

  // OAuth-protected MCP resource: bare POSTs advertise Bearer (not 404).
  // Web /h5 anonymous listen stays on the relay; Agent path requires nocturn:listener.
  if (!token) return unauthorized(res);

  if (method === "initialize") {
    return rpcResult(res, id, {
      protocolVersion: "2024-11-05",
      serverInfo: { name: "nocturn-nnp-mcp", version: "0.3.0" },
      capabilities: { tools: {} },
      instructions:
        "Nocturn listener MCP. Scope nocturn:listener. Use presence_join_listener → presence_list_djs → presence_tune_in. Web /h5 stays anonymous; this Agent path uses OAuth Bearer.",
    });
  }
  if (method === "notifications/initialized") {
    res.writeHead(202, { "Content-Length": "0" });
    return res.end();
  }
  if (method === "ping") {
    return rpcResult(res, id, {});
  }
  if (method === "tools/list") {
    const tools = toolsForAuth(token);
    if (!tools) return unauthorized(res);
    return rpcResult(res, id, { tools });
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};
    if (!name) return rpcError(res, id, -32602, "name required");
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
      return rpcResult(res, id, {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
      });
    } catch (err) {
      return rpcError(res, id, -32000, err.message || String(err));
    }
  }
  if (id !== undefined) return rpcError(res, id, -32601, `method not found: ${method}`);
  res.writeHead(204);
  return res.end();
}

function clientIp(req) {
  const xf = req.headers["x-forwarded-for"];
  if (typeof xf === "string" && xf.trim()) return xf.split(",")[0].trim();
  return req.socket?.remoteAddress || "local";
}

function allowMint(ip) {
  const now = Date.now();
  const recent = (mintHits.get(ip) || []).filter((t) => now - t < 60_000);
  if (recent.length >= MINT_PER_MINUTE) {
    mintHits.set(ip, recent);
    return false;
  }
  recent.push(now);
  mintHits.set(ip, recent);
  return true;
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
}, 30_000).unref?.();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  try {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "")) {
      return json(res, 200, {
        ok: true,
        service: "nocturn-mcp",
        transport: "streamable-http",
        mcp: { post: "/", methods: ["initialize", "tools/list", "tools/call", "ping"] },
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
      const body = await readBody(req);
      const registered = oauth.registerClient(body);
      return json(res, 201, registered);
    }

    if (req.method === "GET" && url.pathname === "/authorize") {
      try {
        const rid = oauth.beginAuthorize(Object.fromEntries(url.searchParams));
        return html(res, 200, oauth.authorizePageHtml(rid));
      } catch (err) {
        return html(res, Number(err.status) || 400, oauth.authorizePageHtml("", String(err.message || err)));
      }
    }
    if (req.method === "POST" && url.pathname === "/authorize") {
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
