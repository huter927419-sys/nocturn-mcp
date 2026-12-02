#!/usr/bin/env node
/**
 * Smoke: MCP listener parity — join → list → tune → snapshot → nest_get → hall → untune
 * Usage (on server or via ssh):
 *   NOCTURN_AGENT_SECRET=… MCP_URL=http://127.0.0.1:8792 node scripts/accept-listener.mjs
 */
const MCP = (process.env.MCP_URL || "http://127.0.0.1:8792").replace(/\/$/, "");
const SECRET = (process.env.NOCTURN_AGENT_SECRET || "").trim();
if (!SECRET) {
  console.error("NOCTURN_AGENT_SECRET required");
  process.exit(2);
}

async function call(name, args = {}) {
  const res = await fetch(`${MCP}/tools/call`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SECRET}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ name, arguments: args }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${name}: ${data.error || res.status}`);
  return data.result ?? data;
}

function ok(label, cond, detail = "") {
  if (!cond) throw new Error(`FAIL ${label}${detail ? ": " + detail : ""}`);
  console.log(`OK  ${label}${detail ? " — " + detail : ""}`);
}

const steps = [];
try {
  const health = await (await fetch(`${MCP}/health`)).json();
  ok("health", health.ok && health.tools >= 22, `tools=${health.tools}`);

  const tools = await (await fetch(`${MCP}/tools`, {
    headers: { Authorization: `Bearer ${SECRET}` },
  })).json();
  const names = (tools.tools || []).map((t) => t.name);
  for (const n of ["presence_join_listener", "presence_list_djs", "presence_tune_in", "nest_get", "session_snapshot", "hall_say", "hall_read", "clock_get_now_playing"]) {
    ok(`tool:${n}`, names.includes(n));
  }

  const joined = await call("presence_join_listener");
  ok("join_listener", joined.role === "listener" || joined.verb === "presence.join", joined.name);
  steps.push("join");

  const dir = await call("presence_list_djs");
  ok("list_djs", Array.isArray(dir.djs), `count=${dir.djs?.length ?? 0}`);
  steps.push("list");

  let tunedDj = null;
  if (dir.djs?.length) {
    tunedDj = dir.djs[0].name;
    const tuned = await call("presence_tune_in", { dj: tunedDj });
    ok("tune_in", tuned.listeningTo === tunedDj, tunedDj);
    steps.push("tune");

    const snap = await call("session_snapshot", { limit: 5 });
    ok("session_snapshot", snap.listeningTo === tunedDj, snap.nowPlaying?.title || "no track yet");
    steps.push("snapshot");

    const nest = await call("nest_get");
    ok("nest_get", nest.verb === "nest.get", nest.style ? JSON.stringify(nest.style) : "empty nest ok");
    steps.push("nest");

    const clock = await call("clock_get_now_playing");
    ok("clock_get", !!clock.verb, clock.nowPlaying?.title || "idle");
    steps.push("clock");

    const said = await call("hall_say", { text: "验收：MCP 听众在厅" });
    ok("hall_say", said.text?.includes("验收"), said.text);
    steps.push("say");

    const read = await call("hall_read", { limit: 8 });
    ok("hall_read", Array.isArray(read.items) && read.items.length >= 1, `items=${read.items.length}`);
    steps.push("read");

    await call("presence_untune");
    ok("untune", true);
    steps.push("untune");
  } else {
    console.log("SKIP tune/chat — no live DJ (join+list still OK)");
  }

  console.log("\nPASS listener smoke:", steps.join(" → ") || "join/list only");
} catch (err) {
  console.error("\nFAIL", err.message || err);
  process.exit(1);
}
