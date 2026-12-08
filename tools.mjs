/**
 * Nocturn NNP MCP tool core — shared by stdio server and HTTP gateway.
 * No DeepSeek / LLM API key. Server uses NOCTURN_AGENT_SECRET + NOCTURN_RELAY only.
 */
import { webcrypto, randomBytes } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";

const RELAY = (process.env.NOCTURN_RELAY || "http://127.0.0.1:8787").replace(/\/$/, "");
// Deck control is the desktop app's local mixer. It is deliberately unset by
// default: the default port used to be 8791, which in production belongs to the
// pack store, so a misconfigured box sent the ops secret to the wrong service.
const DECK = (process.env.NOCTURN_DECK_URL || "").trim().replace(/\/$/, "");
const AGENT_SECRET = process.env.NOCTURN_AGENT_SECRET || "";

function blankState(extra = {}) {
  return {
    token: "",
    name: "",
    role: "",
    listeningTo: "",
    live: null,
    hallLog: [],
    nowPlaying: null, // last station_now_playing for listeningTo / own hall
    hallNest: null,
    /** Chat sessions are plain listeners — not the shared ops AI identity. */
    plainListener: false,
    ...extra,
  };
}

const opsState = blankState({
  token: process.env.NOCTURN_TOKEN || "",
  name: process.env.NOCTURN_NAME || "",
});

const sessionStore = new AsyncLocalStorage();

/** Active store: a chat session while one is bound, otherwise the ops identity. */
const state = new Proxy(opsState, {
  get(_target, prop) {
    const current = sessionStore.getStore() || opsState;
    return current[prop];
  },
  set(_target, prop, value) {
    const current = sessionStore.getStore() || opsState;
    current[prop] = value;
    return true;
  },
});

const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
/** @type {Map<string, { state: ReturnType<typeof blankState>, expires: number }>} */
const chatSessions = new Map();

/** Tools a dynamic chat session may call. Ops secret keeps the rest. */
const LISTENER_TOOLS = new Set([
  "presence_join_listener",
  "presence_list_djs",
  "presence_tune_in",
  "presence_untune",
  "nest_get",
  "session_snapshot",
  "hall_say",
  "hall_read",
  "clock_get_now_playing",
]);

function sweepSessions() {
  const now = Date.now();
  for (const [id, row] of chatSessions) {
    if (row.expires > now) continue;
    try { row.state.live?.close?.(); } catch { /* ignore */ }
    chatSessions.delete(id);
  }
}
setInterval(sweepSessions, 60_000).unref?.();

function nestStyleBrief(nest) {
  if (!nest || typeof nest !== "object") return null;
  return {
    preset: nest.preset || "",
    character: nest.character || "",
    avatar: nest.avatar || "",
    shell: nest.shell || "",
    wave: nest.wave || "",
    chat: nest.chat || "",
    signText: nest.signText || "",
    slogan: nest.slogan || "",
    tvSize: nest.tvSize || "",
    stageSize: nest.stageSize || "",
    // H5/Skill can't shaped-window: same prop layout as desktop; theme backdrop matches character.
    backdrop: nest.character || nest.preset || "",
    props: Array.isArray(nest.props) ? nest.props : undefined,
  };
}

function djCardBrief(card) {
  const nest = card?.nest || {};
  return {
    name: card?.name,
    listeningCount: card?.listeningCount || 0,
    caps: card?.caps || [],
    style: nestStyleBrief(nest),
    nest,
  };
}

export const TOOLS = [
  { name: "presence_go_on_air", description: "[desktop DJ only] NNP presence.go_on_air — not nocturn-listener Skill", inputSchema: { type: "object", properties: { caps: { type: "array", items: { type: "string" } } } } },
  { name: "presence_join_listener", description: "Join Nocturn as a listener (not DJ). Call first before listing DJs, tuning in, reading now playing, or hall chat. Product: https://link23.online", inputSchema: { type: "object", properties: {} } },
  { name: "presence_list_djs", description: "List on-air Nocturn DJs with façade style summary (shell/wave/chat/preset). Use before presence_tune_in.", inputSchema: { type: "object", properties: {} } },
  { name: "presence_tune_in", description: "Tune into a live Nocturn DJ station. Returns façade style + nowPlaying. Requires presence_join_listener first.", inputSchema: { type: "object", properties: { dj: { type: "string", description: "DJ display name from presence_list_djs" } }, required: ["dj"] } },
  { name: "presence_untune", description: "Stop listening / leave the tuned Nocturn DJ station.", inputSchema: { type: "object", properties: {} } },
  { name: "presence_set_nest", description: "[desktop DJ only] Publish own nest façade from the desk app — not for listener Skill.", inputSchema: { type: "object", properties: { nest: { type: "object" } }, required: ["nest"] } },
  { name: "presence_set_style", description: "Restyle a live desktop DJ nest (shell/wave/chat/preset) without stopping mic or stream. Requires NOCTURN_AGENT_SECRET. Listeners sync via nest_update.", inputSchema: { type: "object", properties: { dj: { type: "string", description: "Live DJ name" }, shell: { type: "string" }, wave: { type: "string" }, chat: { type: "string" }, preset: { type: "string", description: "Named pack preset e.g. bunny, xmas" }, nest: { type: "object" } }, required: ["dj"] } },
  { name: "nest_get", description: "Read the tuned DJ's current nest façade (shell/wave/chat/character). Live updates arrive as nest_update — same path as H5 listeners.", inputSchema: { type: "object", properties: { dj: { type: "string", description: "optional; default = currently tuned DJ" } } } },
  { name: "session_snapshot", description: "One-shot listener poll: nowPlaying track + nest façade + recent hall chat. Prefer this for “what's going on?”", inputSchema: { type: "object", properties: { limit: { type: "number", description: "hall lines to include, default 12" } } } },
  { name: "hall_say", description: "Send a chat line in the tuned DJ hall (as listener) or own station hall (as DJ).", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "hall_read", description: "Read recent hall lines (chat/gift/sys) from the live buffer.", inputSchema: { type: "object", properties: { limit: { type: "number" } } } },
  { name: "host_say", description: "Host line in own station hall (DJ). Prefer hall_say for listeners.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "host_react_gift", description: "Thank a tipper in the hall (DJ hosting). You write the line — pass the actual words in `text`; there is no preset template (REQ-AI-003).", inputSchema: { type: "object", properties: { text: { type: "string", description: "The thank-you line, written for this gift" }, from: { type: "string", description: "optional context: tipper name" }, label: { type: "string", description: "optional context: gift label" } }, required: ["text"] } },
  { name: "clock_now_playing", description: "[desktop DJ only] Announce own track clock from the desk — not listener Skill.", inputSchema: { type: "object", properties: { trackId: { type: "string" }, title: { type: "string" }, t: { type: "number" }, playing: { type: "boolean" }, hasLyrics: { type: "boolean" } }, required: ["trackId", "title"] } },
  { name: "clock_get_now_playing", description: "Read what the tuned Nocturn DJ is playing now (title/progress). Tune in first, or pass dj.", inputSchema: { type: "object", properties: { dj: { type: "string", description: "optional; default = currently tuned DJ" } } } },
  { name: "deck_play_intro_loop", description: "[desktop DJ only] NNP deck.play_intro_loop — not nocturn-listener Skill", inputSchema: { type: "object", properties: { introZh: { type: "string" }, introEn: { type: "string" }, main: { type: "string" }, crossfadeSec: { type: "number" }, leadSec: { type: "number" }, underbed: { type: "number", description: "main level under VO, default 0.2" } } } },
  { name: "deck_stop_intro_loop", description: "[desktop DJ only] NNP deck.stop_intro_loop", inputSchema: { type: "object", properties: {} } },
  { name: "deck_intro_loop_status", description: "[desktop DJ only] NNP deck.intro_loop_status", inputSchema: { type: "object", properties: {} } },
  { name: "deck_set_underbed", description: "[desktop DJ only] NNP deck.set_underbed", inputSchema: { type: "object", properties: { underbed: { type: "number" } }, required: ["underbed"] } },
  { name: "deck_set_noise", description: "[desktop DJ only] NNP deck.set_noise", inputSchema: { type: "object", properties: { hpf: { type: "number", description: "0=20Hz bypass … 1=180Hz" }, hiss: { type: "number", description: "0=0dB … 1=-12dB highshelf" } } } },
  { name: "persona_get", description: "[desktop DJ only] NNP persona.get — own Deck persona", inputSchema: { type: "object", properties: {} } },
  { name: "persona_set", description: "[desktop DJ only] NNP persona.set", inputSchema: { type: "object", properties: { persona: { type: "object" } }, required: ["persona"] } },
  { name: "agent_inspect", description: "Ops: list DJ agentKind (secret)", inputSchema: { type: "object", properties: {} } },
];

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "0.0.0.0"]);

/**
 * The Deck endpoint, verified local. The ops secret is attached to deck calls,
 * and the deck only ever runs on the desktop machine, so a non-loopback
 * NOCTURN_DECK_URL is refused outright rather than leaking the secret to it.
 */
function deckTarget() {
  if (!DECK) {
    throw new Error(
      "deck control not configured — set NOCTURN_DECK_URL (e.g. http://127.0.0.1:8791 on the machine running the desktop app)",
    );
  }
  let host;
  try {
    host = new URL(DECK).hostname;
  } catch {
    throw new Error(`NOCTURN_DECK_URL is not a URL: ${DECK}`);
  }
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `refusing deck call: NOCTURN_DECK_URL must be loopback (got ${host}) — the ops secret only goes to this machine`,
    );
  }
  return DECK;
}

async function deckApi(path, { method = "GET", body, headers: extraHeaders } = {}) {
  const base = deckTarget();
  const headers = { "Content-Type": "application/json", ...(extraHeaders || {}) };
  if (AGENT_SECRET) headers.Authorization = `Bearer ${AGENT_SECRET}`;
  let res;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new Error(`deck control unreachable at ${base} — start relay (deck :8791) and open desktop DJ (${err.message})`);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${path}`);
  return data;
}

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
}
function fail(id, code, message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }) + "\n");
}

async function spkiPublicKeyB64() {
  const pair = await webcrypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const raw = await webcrypto.subtle.exportKey("spki", pair.publicKey);
  return Buffer.from(raw).toString("base64");
}

async function api(path, { method = "GET", body, token } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${RELAY}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `${res.status} ${path}`);
  return data;
}

function liveSend(msg) {
  if (!state.live || state.live.readyState !== 1) {
    throw new Error("live socket not open — call presence_go_on_air or presence_join_listener first");
  }
  state.live.send(JSON.stringify(msg));
}

function ingestLive(msg) {
  if (!msg || typeof msg !== "object") return;
  if (msg.type === "station_chat" || msg.type === "station_gift" || msg.type === "station_sys") {
    state.hallLog.push(msg);
    if (state.hallLog.length > 80) state.hallLog.shift();
  }
  if (msg.type === "station_now_playing") {
    const dj = msg.dj || state.listeningTo || state.name;
    if (!state.listeningTo || dj === state.listeningTo || dj === state.name) {
      state.nowPlaying = {
        dj,
        trackId: msg.trackId,
        title: msg.title,
        video: !!msg.video,
        hasLyrics: !!msg.hasLyrics,
        playing: msg.playing !== false,
        t: Number(msg.t) || 0,
        ts: msg.ts || Date.now(),
      };
    }
  }
  if (msg.type === "nest_update" && msg.nest) {
    if (!state.listeningTo || msg.dj === state.listeningTo) {
      state.hallNest = msg.nest;
    }
  }
  if (msg.type === "room_state") {
    if (msg.nest) state.hallNest = msg.nest;
    if (msg.nowPlaying) {
      const np = msg.nowPlaying;
      state.nowPlaying = {
        dj: msg.dj || state.listeningTo,
        trackId: np.trackId || np.TrackID,
        title: np.title || np.Title,
        video: !!(np.video ?? np.Video),
        hasLyrics: !!(np.hasLyrics ?? np.HasLyrics),
        playing: (np.playing ?? np.Playing) !== false,
        t: Number(np.t ?? np.T) || 0,
        ts: np.ts || np.UpdatedAt || Date.now(),
      };
    }
  }
}

async function openLive(token) {
  if (state.live && state.live.readyState === 1) {
    try { state.live.close?.(); } catch { /* ignore */ }
    state.live = null;
  }
  const wsUrl = RELAY.replace(/^http/, "ws") + "/ws/live";
  const { default: WebSocket } = await import("ws").catch(() => ({ default: null }));
  if (!WebSocket) {
    if (typeof globalThis.WebSocket !== "function") {
      throw new Error("Install ws: cd mcp && npm i ws");
    }
  }
  const WS = WebSocket || globalThis.WebSocket;
  await new Promise((resolve, reject) => {
    const ws = new WS(wsUrl);
    const t = setTimeout(() => reject(new Error("live connect timeout")), 8000);
    ws.addEventListener?.("open", onOpen);
    ws.on?.("open", onOpen);
    function onOpen() {
      clearTimeout(t);
      ws.send(JSON.stringify({ token }));
      state.live = ws;
      const onMsg = (ev) => {
        let raw = ev?.data ?? ev;
        if (typeof raw !== "string" && raw?.toString) raw = raw.toString();
        try {
          ingestLive(JSON.parse(raw));
        } catch { /* ignore */ }
      };
      ws.addEventListener?.("message", onMsg);
      ws.on?.("message", onMsg);
      resolve();
    }
    ws.addEventListener?.("error", (e) => reject(e.error || e));
    ws.on?.("error", reject);
  });
}

async function ensureSession() {
  if (!state.token) throw new Error("not joined — call presence_join_listener or presence_go_on_air first");
  if (!state.live || state.live.readyState !== 1) {
    await openLive(state.token);
  }
}

export async function callTool(name, args = {}) {
  switch (name) {
    case "presence_go_on_air": {
      if (!AGENT_SECRET) throw new Error("NOCTURN_AGENT_SECRET required");
      const publicKey = await spkiPublicKeyB64();
      const hello = await api("/api/hello", {
        method: "POST",
        body: {
          publicKey,
          role: "dj",
          nnp: 1,
          agentKind: "ai",
          agentSecret: AGENT_SECRET,
          caps: args.caps || ["mix", "lyrics", "mic", "gift", "nest"],
        },
      });
      state.token = hello.token;
      state.name = hello.name;
      state.role = "dj";
      state.listeningTo = "";
      await openLive(hello.token);
      return { nnp: 1, verb: "presence.go_on_air", name: hello.name, token: hello.token, role: hello.role };
    }
    case "presence_join_listener": {
      const publicKey = await spkiPublicKeyB64();
      const body = {
        publicKey,
        role: "listener",
        nnp: 1,
      };
      // Ops identity may join as audited AI. Chat sessions stay plain listeners
      // so each caller gets their own hall name.
      if (AGENT_SECRET && !state.plainListener) {
        body.agentKind = "ai";
        body.agentSecret = AGENT_SECRET;
      }
      const hello = await api("/api/hello", { method: "POST", body });
      state.token = hello.token;
      state.name = hello.name;
      state.role = "listener";
      state.listeningTo = "";
      state.nowPlaying = null;
      state.hallNest = null;
      await openLive(hello.token);
      return { nnp: 1, verb: "presence.join", name: hello.name, token: hello.token, role: "listener" };
    }
    case "presence_list_djs": {
      await ensureSession();
      const view = await api("/api/people", { token: state.token });
      const djs = (view.djs || []).map(djCardBrief);
      return {
        nnp: 1,
        verb: "presence.directory",
        self: { name: state.name, role: state.role || view.role, listeningTo: view.listeningTo || "" },
        djs,
      };
    }
    case "presence_tune_in": {
      await ensureSession();
      const dj = String(args.dj || "").trim();
      if (!dj) throw new Error("dj name required");
      const tuned = await api("/api/tune", {
        method: "POST",
        token: state.token,
        body: { name: dj },
      });
      state.listeningTo = tuned.listeningTo || dj;
      state.hallNest = tuned.hallNest || null;
      if (tuned.nowPlaying) {
        state.nowPlaying = { ...tuned.nowPlaying, dj: state.listeningTo };
      }
      // Brief wait for live snapshot push (track clock / nest).
      await new Promise((r) => setTimeout(r, 120));
      return {
        nnp: 1,
        verb: "presence.tune_in",
        listeningTo: state.listeningTo,
        listeningCount: tuned.listeningCount || 0,
        style: nestStyleBrief(state.hallNest),
        hallNest: state.hallNest,
        nowPlaying: state.nowPlaying,
        roomMembers: tuned.roomMembers || [],
      };
    }
    case "presence_untune": {
      await ensureSession();
      await api("/api/untune", { method: "POST", token: state.token, body: {} });
      state.listeningTo = "";
      state.nowPlaying = null;
      state.hallNest = null;
      return { nnp: 1, verb: "presence.untune", ok: true };
    }
    case "presence_set_nest": {
      if (!state.token) throw new Error("not on air");
      const nest = await api("/api/nest", { method: "POST", token: state.token, body: args.nest });
      return { nnp: 1, verb: "presence.set_nest", nest };
    }
    case "presence_set_style": {
      // Server-deployed MCP: restyle desktop DJ via relay (agent secret). No DeepSeek key here.
      if (!AGENT_SECRET) throw new Error("NOCTURN_AGENT_SECRET required for presence_set_style");
      const dj = String(args.dj || "").trim();
      if (!dj) throw new Error("dj name required");
      const nest = {
        ...(args.nest && typeof args.nest === "object" ? args.nest : {}),
      };
      if (args.preset) nest.preset = args.preset;
      if (args.shell) nest.shell = args.shell;
      if (args.wave) nest.wave = args.wave;
      if (args.chat) nest.chat = args.chat;
      const res = await fetch(`${RELAY}/api/agent/nest`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${AGENT_SECRET}`,
        },
        body: JSON.stringify({ dj, nest }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `agent nest ${res.status}`);
      return {
        nnp: 1,
        verb: "presence.set_style",
        dj,
        style: nestStyleBrief(data.nest),
        nest: data.nest,
        note: "desktop + listeners sync via nest_update; DeepSeek remains local on desktop",
      };
    }
    case "clock_get_now_playing": {
      await ensureSession();
      const want = String(args.dj || state.listeningTo || state.name || "").trim();
      if (!want) throw new Error("not listening — presence_tune_in first, or pass dj");
      // The live buffer only carries the hall we are tuned to, so a cached clock
      // for a DIFFERENT dj must not be reported as theirs.
      const cached = state.nowPlaying;
      const nowPlaying = cached && (!cached.dj || cached.dj === want) ? cached : null;
      if (!nowPlaying) {
        const view = await api("/api/people", { token: state.token });
        if (view.listeningTo === want && view.hallNest) state.hallNest = view.hallNest;
      }
      return {
        nnp: 1,
        verb: "clock.get_now_playing",
        dj: want,
        listeningTo: state.listeningTo || null,
        style: nestStyleBrief(state.hallNest),
        nowPlaying,
        ...(nowPlaying ? {} : { note: `no live clock for ${want} — presence_tune_in first` }),
      };
    }
    case "nest_get": {
      await ensureSession();
      const want = String(args.dj || state.listeningTo || state.name || "").trim();
      if (!want) throw new Error("not listening — presence_tune_in first, or pass dj");
      // Live nest_update already fills hallNest; refresh people snapshot if empty.
      if (!state.hallNest) {
        try {
          const view = await api("/api/people", { token: state.token });
          if (view.hallNest) state.hallNest = view.hallNest;
        } catch { /* keep buffer */ }
      }
      return {
        nnp: 1,
        verb: "nest.get",
        listeningTo: state.listeningTo || null,
        dj: want,
        style: nestStyleBrief(state.hallNest),
        hallNest: state.hallNest,
        note: "updates arrive via nest_update on the live socket — same as H5/desktop listeners",
      };
    }
    case "session_snapshot": {
      await ensureSession();
      if (!state.listeningTo && state.role !== "dj") {
        throw new Error("not tuned — presence_tune_in first");
      }
      const limit = Math.min(40, Math.max(1, Number(args.limit) || 12));
      return {
        nnp: 1,
        verb: "session.snapshot",
        self: { name: state.name, role: state.role },
        listeningTo: state.listeningTo || state.name || null,
        style: nestStyleBrief(state.hallNest),
        hallNest: state.hallNest,
        nowPlaying: state.nowPlaying,
        hall: state.hallLog.slice(-limit),
      };
    }
    case "hall_say":
    case "host_say": {
      await ensureSession();
      if (name === "hall_say" && state.role === "listener" && !state.listeningTo) {
        throw new Error("tune in first — presence_tune_in before hall_say as listener");
      }
      const text = String(args.text || "").slice(0, 500);
      liveSend({ type: "station_chat", text, nnp: 1, verb: name === "host_say" ? "host.say" : "hall.chat" });
      state.hallLog.push({ type: "station_chat", from: state.name, text, ts: Date.now() });
      return {
        nnp: 1,
        verb: name === "host_say" ? "host.say" : "hall.chat",
        from: state.name,
        text,
        listeningTo: state.listeningTo || null,
      };
    }
    case "hall_read": {
      await ensureSession();
      const limit = Math.min(40, Math.max(1, Number(args.limit) || 12));
      return {
        nnp: 1,
        verb: "hall.read",
        listeningTo: state.listeningTo || null,
        items: state.hallLog.slice(-limit),
      };
    }
    case "host_react_gift": {
      // REQ-AI-002/003: a host line must be written for the moment, never a
      // preset. The caller supplies the words; this tool only puts them on air.
      const text = String(args.text || "").trim().slice(0, 500);
      if (!text) {
        throw new Error(
          "text required — write the thank-you line yourself for this gift (no preset templates, REQ-AI-003)",
        );
      }
      await ensureSession();
      liveSend({ type: "station_chat", text, nnp: 1, verb: "host.react_gift" });
      state.hallLog.push({ type: "station_chat", from: state.name, text, ts: Date.now() });
      return { nnp: 1, verb: "host.react_gift", from: state.name, text };
    }
    case "clock_now_playing": {
      liveSend({
        type: "station_now_playing",
        nnp: 1,
        verb: "clock.now_playing",
        trackId: args.trackId,
        title: args.title,
        t: Number(args.t) || 0,
        playing: args.playing !== false,
        hasLyrics: !!args.hasLyrics,
        video: false,
      });
      return { nnp: 1, verb: "clock.now_playing", title: args.title };
    }
    case "deck_play_intro_loop": {
      const cmd = await deckApi("/deck/intro-loop/start", {
        method: "POST",
        body: {
          introZh: args.introZh || "media/intro-zh.mp3",
          introEn: args.introEn || "media/intro-en.mp3",
          main: args.main || "media/众生之间.m4a",
          crossfadeSec: args.crossfadeSec,
          leadSec: args.leadSec,
          underbed: args.underbed,
        },
      });
      try {
        if (state.live) {
          liveSend({
            type: "station_now_playing",
            nnp: 1,
            verb: "clock.now_playing",
            trackId: "intro-loop:intro_zh",
            title: "介绍 · 中文",
            t: 0,
            playing: true,
            hasLyrics: false,
            video: false,
          });
        }
      } catch { /* clock optional if not on air */ }
      return { nnp: 1, verb: "deck.play_intro_loop", cmd, deck: DECK || null };
    }
    case "deck_stop_intro_loop": {
      const cmd = await deckApi("/deck/intro-loop/stop", { method: "POST", body: {} });
      return { nnp: 1, verb: "deck.stop_intro_loop", cmd };
    }
    case "deck_intro_loop_status": {
      const status = await deckApi("/deck/intro-loop/status");
      return { nnp: 1, verb: "deck.intro_loop_status", status, deck: DECK || null };
    }
    case "deck_set_underbed": {
      const underbed = Number(args.underbed);
      if (!Number.isFinite(underbed)) throw new Error("underbed number required (0.05–0.45)");
      const cmd = await deckApi("/deck/underbed", {
        method: "POST",
        body: { underbed },
      });
      return { nnp: 1, verb: "deck.set_underbed", underbed, cmd, deck: DECK || null };
    }
    case "deck_set_noise": {
      const body = {};
      if (args.hpf != null) {
        const hpf = Number(args.hpf);
        if (!Number.isFinite(hpf)) throw new Error("hpf must be a number 0–1");
        body.hpf = Math.max(0, Math.min(1, hpf));
      }
      if (args.hiss != null) {
        const hiss = Number(args.hiss);
        if (!Number.isFinite(hiss)) throw new Error("hiss must be a number 0–1");
        body.hiss = Math.max(0, Math.min(1, hiss));
      }
      if (body.hpf == null && body.hiss == null) throw new Error("hpf or hiss required (0–1)");
      const cmd = await deckApi("/deck/noise", { method: "POST", body });
      return { nnp: 1, verb: "deck.set_noise", ...body, cmd, deck: DECK || null };
    }
    case "persona_get": {
      const data = await deckApi("/deck/persona");
      return { nnp: 1, verb: "persona.get", ...data, deck: DECK || null };
    }
    case "persona_set": {
      const pack = args.persona;
      if (!pack || typeof pack !== "object") throw new Error("persona object required");
      const data = await deckApi("/deck/persona", {
        method: "POST",
        body: pack,
        headers: { "X-Nocturn-Persona-Source": "mcp" },
      });
      return { nnp: 1, verb: "persona.set", ...data, deck: DECK || null };
    }
    case "agent_inspect": {
      if (!AGENT_SECRET) throw new Error("NOCTURN_AGENT_SECRET required");
      const res = await fetch(`${RELAY}/api/agent/inspect`, {
        headers: { Authorization: `Bearer ${AGENT_SECRET}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "inspect failed");
      return data;
    }
    default:
      throw new Error(`unknown tool ${name}`);
  }
}

export function getRelay() {
  return RELAY;
}

/** Configured Deck endpoint, or "" when deck tools are off (the default). */
export function getDeck() {
  return DECK;
}

export function listenerToolNames() {
  return [...LISTENER_TOOLS];
}

function publicJoin(joined) {
  return {
    nnp: joined.nnp,
    verb: joined.verb,
    name: joined.name,
    role: joined.role || "listener",
  };
}

/**
 * Mint one anonymous listener. No account: the relay assigns a fresh hall name,
 * and the session token is the only handle for later chat from that name.
 */
export async function openChatSession() {
  sweepSessions();
  if (chatSessions.size >= 400) {
    const err = new Error("too many listeners");
    err.status = 429;
    throw err;
  }
  const id = randomBytes(24).toString("hex");
  const row = { state: blankState({ plainListener: true }), expires: Date.now() + SESSION_TTL_MS };
  chatSessions.set(id, row);
  try {
    const joined = await sessionStore.run(row.state, () => callTool("presence_join_listener", {}));
    return {
      session: id,
      ...publicJoin(joined),
      expiresIn: Math.floor(SESSION_TTL_MS / 1000),
    };
  } catch (err) {
    chatSessions.delete(id);
    throw err;
  }
}

export function closeChatSession(id) {
  const row = chatSessions.get(id);
  if (!row) return false;
  try { row.state.live?.close?.(); } catch { /* ignore */ }
  chatSessions.delete(id);
  return true;
}

export function chatSessionView(id) {
  const row = chatSessions.get(id);
  if (!row || row.expires <= Date.now()) return null;
  return {
    name: row.state.name,
    role: row.state.role || "listener",
    listeningTo: row.state.listeningTo || "",
    expiresIn: Math.max(0, Math.floor((row.expires - Date.now()) / 1000)),
  };
}

export async function callToolAsSession(id, name, args = {}) {
  sweepSessions();
  const row = chatSessions.get(id);
  if (!row || row.expires <= Date.now()) {
    if (row) closeChatSession(id);
    const err = new Error("session expired — POST /session again");
    err.status = 401;
    throw err;
  }
  if (!LISTENER_TOOLS.has(name)) {
    const err = new Error("this tool needs the ops agent secret, not a chat session");
    err.status = 403;
    throw err;
  }
  row.expires = Date.now() + SESSION_TTL_MS;
  const result = await sessionStore.run(row.state, () => callTool(name, args));
  if (result && typeof result === "object" && "token" in result) {
    const { token: _drop, ...rest } = result;
    return rest;
  }
  return result;
}
