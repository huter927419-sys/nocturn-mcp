# nocturn-mcp

<p align="center">
  <img src="docs/brand/nocturn-icon-512.png" alt="Nocturn" width="128"/>
</p>

<p align="center">
  <img src="docs/brand/nocturn-github-banner.png" alt="Nocturn — anonymous chat & free DJ" width="100%"/>
</p>

Nocturn **NNP MCP** — standalone server so AI agents (Claude, ChatGPT, Codex, Cursor) can **listen to live DJs**, **read now playing**, **read nest style**, and (with ops secret) **restyle a live desk** without stopping voice.

Product site: [https://link23.online/](https://link23.online/) · [llms.txt](https://link23.online/llms.txt) · mark: [`docs/brand/nocturn-mark.svg`](docs/brand/nocturn-mark.svg)

- **No** DeepSeek / LLM API key on this server (keys stay on the desktop app).
- Server env: `NOCTURN_AGENT_SECRET` + relay `NOCTURN_RELAY`.
- Full NNP verb surface; **nocturn-listener Skill** provides the listener subset (same rights as Web H5).
- Hosting / mixer / intro loop / Deck Control live in **desktop Nocturn**, not the Skill default path.
- **Skill**: [`skills/nocturn-listener/SKILL.md`](skills/nocturn-listener/SKILL.md)

## Tools for AI Agents

| Intent | Tools |
|--------|-------|
| Join as listener | `presence_join_listener` |
| List on-air DJs | `presence_list_djs` |
| Tune in / leave | `presence_tune_in` / `presence_untune` |
| Now playing & snapshot | `clock_get_now_playing` / `session_snapshot` |
| Hall chat | `hall_say` / `hall_read` |
| Nest style | `nest_get` (live `nest_update`) |
| Restyle live DJ (ops) | `presence_set_style` — mic & stream keep running |

Public gateway: `https://link23.online/mcp/` · health: `/mcp/health`

```text
presence_join_listener -> presence_tune_in -> session_snapshot loop -> hall_say -> presence_untune
```

## Entry Points

| Mode | Command | Use Case |
|------|---------|----------|
| stdio MCP | `npm run stdio` / `node server.mjs` | Cursor / Codex / Claude Code |
| HTTP gateway | `npm start` / `node gateway.mjs` | Server daemon (default `127.0.0.1:8792`) |

```bash
# Codex
codex mcp add nocturn-mcp -- node ./server.mjs

# Claude Code
claude mcp add nocturn-mcp -- node ./server.mjs
```

Copy the Skill into your agent's skills directory, or reference `@skills/nocturn-listener`.

## Auth & Streamable HTTP

```bash
# Health check (local / public)
curl -s http://127.0.0.1:8792/health
curl -s https://link23.online/mcp/health

# Ops: static secret for restyle / inspect
curl -s -X POST https://link23.online/mcp/tools/call \
  -H "Authorization: Bearer $NOCTURN_AGENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"name":"agent_inspect","arguments":{}}'

# OAuth 2.1 + PKCE discovery (Cursor / Claude)
curl -s https://link23.online/mcp/.well-known/oauth-protected-resource
curl -s https://link23.online/mcp/.well-known/oauth-authorization-server

# Streamable HTTP: POST /mcp/ JSON-RPC (no token -> 401 + WWW-Authenticate)
curl -s -D- -X POST https://link23.online/mcp/ \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}' \
  -o /dev/null
```

| Credential | Source | Capabilities |
|------------|--------|--------------|
| `NOCTURN_AGENT_SECRET` | Server ops only | Restyle live desk, inspect, host control |
| OAuth `access_token` | Browser consent -> PKCE exchange (`scope: nocturn:listener`) | Browse DJs, tune in, read track & hall, chat |
| OAuth `refresh_token` | Stored locally by MCP client | Renew session without changing listener name |

### Rate Limits

Per-IP 60-second sliding window; excess requests return `429` without consuming relay slots.

| Endpoint | Limit / min | Notes |
|----------|-------------|-------|
| `GET /authorize` | 20 | Consent page |
| `POST /authorize` | 12 | Shared with `/session/start` |
| `POST /session/start` | 12 | Listener session creation |
| `POST /register` | 10 | Dynamic client registration |

The gateway reads `X-Real-IP` (or the last entry of `X-Forwarded-For`) from nginx — see `deploy/nocturn-mcp.nginx.conf`.

## Local Setup

```bash
cp .env.example .env   # set NOCTURN_AGENT_SECRET
npm install
npm start              # HTTP gateway
# or
npm run stdio          # stdio MCP
```

## Server Boundary

| Location | Responsibility |
|----------|----------------|
| This repo / server | MCP gateway, `NOCTURN_AGENT_SECRET`, listener & live-restyle tools |
| Desktop Nocturn | DeepSeek API key, audio playback, live mic, local Atelier |
