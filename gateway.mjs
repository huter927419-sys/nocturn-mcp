#!/usr/bin/env node
/**
 * Nocturn NNP MCP HTTP gateway — long-running server process.
 * Bind loopback only. Auth: Bearer NOCTURN_AGENT_SECRET.
 * Does NOT hold DeepSeek / LLM keys.
 *
 *   GET  /health
 *   GET  /tools
 *   POST /tools/call   { "name": "presence_set_style", "arguments": { ... } }
 */
import http from "node:http";
import { TOOLS, callTool, getRelay } from "./tools.mjs";

const HOST = process.env.MCP_LISTEN_HOST || "127.0.0.1";
const PORT = Number(process.env.MCP_LISTEN_PORT || 8792);
const SECRET = (process.env.NOCTURN_AGENT_SECRET || "").trim();

function json(res, status, body) {
  const raw = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(raw),
  });
  res.end(raw);
}

function readBody(req) {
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
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function authed(req) {
  if (!SECRET) return false;
  const h = req.headers.authorization || "";
  const bearer = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  const alt = (req.headers["x-nocturn-agent-secret"] || "").toString().trim();
  return bearer === SECRET || alt === SECRET;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}:${PORT}`);
  try {
    if (req.method === "GET" && url.pathname === "/health") {
      return json(res, 200, {
        ok: true,
        service: "nocturn-mcp",
        nnp: 1,
        relay: getRelay(),
        tools: TOOLS.length,
        hasAgentSecret: !!SECRET,
      });
    }
    if (req.method === "GET" && url.pathname === "/tools") {
      if (!authed(req)) return json(res, 401, { error: "unauthorized" });
      return json(res, 200, { nnp: 1, tools: TOOLS });
    }
    if (req.method === "POST" && url.pathname === "/tools/call") {
      if (!authed(req)) return json(res, 401, { error: "unauthorized" });
      const body = await readBody(req);
      const name = body.name || body.tool;
      const args = body.arguments || body.args || {};
      if (!name) return json(res, 400, { error: "name required" });
      const result = await callTool(name, args);
      return json(res, 200, { ok: true, result });
    }
    json(res, 404, { error: "not found" });
  } catch (err) {
    json(res, 500, { error: err.message || String(err) });
  }
});

server.listen(PORT, HOST, () => {
  process.stderr.write(
    `nocturn-mcp gateway on http://${HOST}:${PORT} · relay ${getRelay()} · secret ${SECRET ? "set" : "MISSING"}\n`,
  );
});
