# nocturn-mcp

<p align="center">
  <img src="docs/brand/nocturn-icon-512.png" alt="Nocturn" width="128"/>
</p>

<p align="center">
  <img src="docs/brand/nocturn-github-banner.png" alt="Nocturn — anonymous chat & free DJ" width="100%"/>
</p>

Nocturn **NNP MCP** — standalone server so ChatGPT-class agents can **listen to live DJs**, **read now playing**, **read nest style**, and (with ops secret) **restyle a live desk** without stopping voice.

Product site / citation brief: [https://link23.online/](https://link23.online/) · [llms.txt](https://link23.online/llms.txt) · mark: [`docs/brand/nocturn-mark.svg`](docs/brand/nocturn-mark.svg)

- **No** DeepSeek / LLM API key on this server (keys stay on the desktop app).
- Server env: `NOCTURN_AGENT_SECRET` + relay `NOCTURN_RELAY`.
- Full NNP verb surface; **nocturn-listener Skill** = listener subset (same rights as H5).
- Go on air / mixer / intro loop / Deck = **desktop Nocturn**, not the Skill default path.
- **Skill**: [`skills/nocturn-listener/SKILL.md`](skills/nocturn-listener/SKILL.md)

## For AI agents (discovery)

| Intent | Tools |
|--------|--------|
| Join as listener | `presence_join_listener` |
| Who is on air? | `presence_list_djs` |
| Tune in / leave | `presence_tune_in` / `presence_untune` |
| What’s playing? | `clock_get_now_playing` or `session_snapshot` |
| Nest façade | `nest_get` (live `nest_update`) |
| Restyle live DJ (ops) | `presence_set_style` — mic/stream keep running |

Public gateway: `https://link23.online/mcp/` · health: `/mcp/health`

## 听众能力（Skill = H5 听众同权）

| 能力 | 工具 |
|------|------|
| 选 DJ / 调入 | `presence_list_djs` → `presence_tune_in` |
| 听歌时钟 | `clock_get_now_playing` |
| 大厅聊天 | `hall_say` / `hall_read` |
| 同步收换皮 | `nest_get`（live `nest_update`） |
| 一次轮询 | `session_snapshot` |

```text
presence_join_listener → tune_in → session_snapshot 循环 → hall_say → untune
```

## 两个入口

| 入口 | 命令 | 用途 |
|------|------|------|
| stdio MCP | `npm run stdio` / `node server.mjs` | Cursor / Codex / 本地 Agent |
| HTTP gateway | `npm start` / `node gateway.mjs` | 服务器常驻（默认 `127.0.0.1:8792`） |

```bash
# Codex
codex mcp add nocturn-mcp -- node ./server.mjs

# Claude Code
claude mcp add nocturn-mcp -- node ./server.mjs
```

把 Skill 拷到 Agent 的 skills 目录，或在对话里 `@skills/nocturn-listener`。

```bash
# 健康检查（本机 / 公网）
curl -s http://127.0.0.1:8792/health
curl -s https://link23.online/mcp/health

# 运维：静态密钥，可换皮 / inspect（共用一个 ops 身份）
curl -s -X POST https://link23.online/mcp/tools/call \
  -H "Authorization: Bearer $NOCTURN_AGENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"name":"agent_inspect","arguments":{}}'

# Cursor / Claude：OAuth 2.1 授权码 + PKCE（标准 MCP）
# 客户端打开 https://link23.online/mcp/authorize → 点「进入夜台」
# → code 换 access_token / refresh_token；Bearer 调工具；refresh 续期名字不变

curl -s https://link23.online/mcp/.well-known/oauth-protected-resource
curl -s https://link23.online/mcp/.well-known/oauth-authorization-server

# Streamable HTTP：POST /mcp/ 走 JSON-RPC（无令牌 → 401 + WWW-Authenticate）
curl -s -D- -X POST https://link23.online/mcp/ \
  -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"probe","version":"0"}}}' \
  -o /dev/null
```

公网入口：`https://link23.online/mcp/`（nginx 反代到本机 `127.0.0.1:8792`）。

网页 `/h5` **匿名收听** 与 Agent **OAuth（scope `nocturn:listener`）** 同时成立：前者走中继大厅，后者打 MCP 网关；无 Bearer 时 `/mcp/`、`/mcp/tools`、`/mcp/tools/call` 均 401 并带 `WWW-Authenticate`。

| 凭证 | 怎么来 | 能做什么 |
|------|--------|----------|
| `NOCTURN_AGENT_SECRET` | 只留服务器运维 | 换皮、inspect、开台、调音台 |
| OAuth `access_token` | 浏览器点一次「进入夜台」后由客户端换得 | 该听众名：选 DJ、听歌、大厅聊天 |
| OAuth `refresh_token` | 同上，本地保存 | 短时掉线后续期，名字不变 |

### 限流

每个 IP 都是滑动 60 秒窗口；超限返回 429，不会占用中继听众名额。

| 端点 | 上限 / 分钟 | 说明 |
|------|-------------|------|
| `GET /authorize` | 20 | 打开授权页 |
| `POST /authorize` | 12 | 与 `/session/start` 共用，真正建听众的一步 |
| `POST /session/start` | 12 | 同上 |
| `POST /register` | 10 | 动态客户端注册 |

网关只认反向代理写的 `X-Real-IP`（缺失时取 `X-Forwarded-For` 的**最后**一段），所以 nginx 必须传 `X-Real-IP $remote_addr`——`deploy/nocturn-mcp.nginx.conf` 已包含。直接把网关暴露到公网会失去这一层保护。

## 环境变量

见 [`.env.example`](.env.example)。

## 本地

```bash
cp .env.example .env   # 填 NOCTURN_AGENT_SECRET
npm install
npm start              # gateway
# 或
npm run stdio          # Cursor MCP
```

## 部署（link23.online 同机）

数据盘 `/dev/vdb` → **`/mydata`**（勿写系统盘 `/`）：

| 路径 | 用途 |
|------|------|
| `/mydata/nocturn-mcp` | 本服务 |
| `/mydata/uploads` | **所有 scp/上传暂存**（固定） |
| `/mydata/downloads` | 桌面安装包等对外下载 |

```bash
./deploy/deploy.sh
# 默认 → root@194.41.59.145:58888
# REMOTE_DIR=/mydata/nocturn-mcp  REMOTE_UPLOAD=/mydata/uploads
```

进程仍只监听 `127.0.0.1:8792`；公网走 nginx：`https://link23.online/mcp/`。中继同机：`http://127.0.0.1:8787`。

## 与桌面分工

| 放哪 | 内容 |
|------|------|
| 本仓库 / 服务器 | MCP、agent secret、换壳 / 听歌工具 |
| 桌面 Nocturn | DeepSeek Key、放歌、语音、工坊助手理解自然语言 |
