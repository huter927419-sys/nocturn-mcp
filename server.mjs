#!/usr/bin/env node
/**
 * Nocturn NNP MCP — stdio JSON-RPC entry (Cursor / local agents).
 * Server daemon uses gateway.mjs instead.
 *
 * Env: NOCTURN_RELAY, NOCTURN_AGENT_SECRET
 * No DeepSeek API key on this process.
 */
import { createInterface } from "node:readline";
import { TOOLS, callTool, getRelay } from "./tools.mjs";

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
function fail(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
}

const MCP_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MCP_LATEST = MCP_VERSIONS[0];

async function handleMessage(msg) {
  if (!msg || msg.jsonrpc !== "2.0") return;
  const { id, method, params } = msg;
  try {
    if (method === "initialize") {
      const asked = String(params?.protocolVersion || "").trim();
      reply(id, {
        protocolVersion: MCP_VERSIONS.includes(asked) ? asked : MCP_LATEST,
        serverInfo: { name: "nocturn-nnp-mcp", version: "0.4.0" },
        capabilities: { tools: {} },
        instructions:
          "Nocturn listener MCP. Use presence_join_listener → presence_list_djs → presence_tune_in.",
      });
      return;
    }
    if (method === "notifications/initialized") return;
    if (method === "tools/list") {
      reply(id, { tools: TOOLS });
      return;
    }
    if (method === "tools/call") {
      const name = params?.name;
      const args = params?.arguments || {};
      const result = await callTool(name, args);
      reply(id, { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] });
      return;
    }
    if (method === "ping") {
      reply(id, {});
      return;
    }
    if (id !== undefined) fail(id, -32601, `method not found: ${method}`);
  } catch (err) {
    if (id !== undefined) fail(id, -32000, err.message || String(err));
  }
}

let chain = Promise.resolve();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  chain = chain.then(async () => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    await handleMessage(msg);
  }).catch((err) => {
    process.stderr.write(`mcp handler: ${err.message || err}\n`);
  });
});

process.stderr.write(`nocturn-nnp-mcp stdio ready · relay ${getRelay()}\n`);
