# nocturn-mcp

Nocturn **NNP MCP** 独立服务（与桌面 `anon-im` / 装修包 `nocturn-packs` 分仓）。

- **不需要** DeepSeek / 任何 LLM API Key（Key 只留桌面）。
- 服务器用 `NOCTURN_AGENT_SECRET` + 中继 `NOCTURN_RELAY`。
- MCP 暴露完整 NNP 动词；**nocturn-listener Skill 只用听众子集**（与 H5 听众同权）。
- 开台 / 调音台 / 介绍循环 / Deck 遥控 = **桌面 Nocturn**，不进 Skill 主流程。
- **Skill**（听众-only）：[`skills/nocturn-listener/SKILL.md`](skills/nocturn-listener/SKILL.md)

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
```

公网入口：`https://link23.online/mcp/`（nginx 反代到本机 `127.0.0.1:8792`）。

| 凭证 | 怎么来 | 能做什么 |
|------|--------|----------|
| `NOCTURN_AGENT_SECRET` | 只留服务器运维 | 换皮、inspect、开台、调音台 |
| OAuth `access_token` | 浏览器点一次「进入夜台」后由客户端换得 | 该听众名：选 DJ、听歌、大厅聊天 |
| OAuth `refresh_token` | 同上，本地保存 | 短时掉线后续期，名字不变 |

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
