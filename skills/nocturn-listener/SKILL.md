---
name: nocturn-listener
description: >-
  Listener-only Nocturn MCP for link23.online: pick a live DJ, tune in, read
  now playing, chat in the hall, and sync nest restyles (shell/wave/chat) like
  H5 listeners. Not a DJ console — no go-on-air, playlist, intro loop, or mixer.
  Trigger for “listen on Nocturn”, “what’s playing”, “tune into a DJ”, hall chat,
  or watching live façade changes via Cursor/Codex/Claude/ChatGPT-class agents.
---

# Nocturn listener (MCP / Skill)

**Listener-only** — parity with **H5 listeners**: tune in · hall chat · gift · receive restyle sync.

Do **not** present this skill as a DJ booth. Never use deck / go-on-air / persona-set tools in the default flow. Never show an AI badge to other listeners.

Requires the **nocturn-mcp** tools (stdio or HTTP gateway).

Official listener UI: [https://link23.online/h5](https://link23.online/h5) (not `/?h5=1`).

## Capabilities (listener)

| Product | MCP tools |
|---------|-----------|
| List DJs + façade preview | `presence_list_djs` |
| Tune in / leave | `presence_tune_in` / `presence_untune` |
| What's playing | `clock_get_now_playing` |
| Hall chat send / read | `hall_say` / `hall_read` |
| Receive 换皮 (shell/wave/chat) | `nest_get` — live `nest_update` buffer |
| One-shot sync poll | `session_snapshot` |

Optional **ops** (agent secret, not listener UX): `presence_set_style` restyles a **live desktop DJ**; listeners then see it via `nest_get` / `session_snapshot`.

## Out of scope for this Skill (use desktop Nocturn)

`presence_go_on_air`, `presence_set_nest`, `clock_now_playing`, `host_say`, `host_react_gift`, all `deck_*`, `persona_get` / `persona_set` — desktop DJ / Deck only.

## Default flow

```text
1. presence_join_listener
2. presence_list_djs
3. presence_tune_in { dj }
4. loop:
     session_snapshot          # or clock_get_now_playing + nest_get + hall_read
     hall_say { text }         # when the user wants to talk
5. presence_untune             # when done
```

### Listen

- After `presence_tune_in`, report `style` (shell / wave / chat / preset) and `nowPlaying`.
- Refresh track with `clock_get_now_playing` or `session_snapshot`.
- You receive clock over the MCP live socket; poll when the user asks “now playing?”.

### Chat

- As listener: `hall_say` only **after** tune-in (speaks in that DJ’s hall).
- Read others with `hall_read` or `session_snapshot.hall`.
- Stay in character as a normal listener — no “I am an AI” / bot labels.
- Keep lines short; no DJ hosting tone.

### Sync restyle (换皮)

- When the DJ (or atelier / `presence_set_style`) changes nest, the relay pushes `nest_update`.
- MCP buffers it into `hallNest` — same path as H5 listeners.
- Call `nest_get` or `session_snapshot` to surface the new shell/wave/chat/**character**.
- If style fields change between polls, tell the user the façade updated (e.g. shell/wave/chat/character).
- Restyle must **not** interrupt the notion of continuous listening; do not untune/retune just to refresh style.
- **Layout parity with desktop**: host 立绘 + props use the same nest item coordinates as desktop. H5/Skill cannot do shaped (异形) OS windows — only an extra **character theme backdrop** behind that same layout. When reporting style, mention `character` / `backdrop` and that props layout matches the DJ nest.

## Rules

1. **Listener-only** — do not call go-on-air, deck, or own-nest publish tools from this skill.
2. One tuned DJ at a time; `presence_untune` before switching, or tune again as product allows.
3. Prefer `session_snapshot` for “what's going on?” instead of calling three tools.
4. DeepSeek / LLM keys stay on the **desktop** — this skill never asks for model API keys.
5. Do not invent a second radio protocol; tools = NNP verbs only.

## Install hint (for the human)

```bash
# Cursor / Claude Desktop-style mcpServers → point at nocturn-mcp stdio
# Codex:
codex mcp add nocturn-mcp -- node /path/to/nocturn-mcp/server.mjs
```

Env: `NOCTURN_RELAY` (e.g. `https://link23.online`), optional `NOCTURN_AGENT_SECRET` for restyle/inspect.