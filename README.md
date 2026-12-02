# nocturn-mcp

Nocturn **NNP MCP** 独立服务（与桌面 `anon-im` / 装修包 `nocturn-packs` 分仓）。

- **不需要** DeepSeek / 任何 LLM API Key（Key 只留桌面）。
- 服务器用 `NOCTURN_AGENT_SECRET` + 中继 `NOCTURN_RELAY`。
- 工具 = NNP 动词：听歌选 DJ、换门面风格、Deck 遥控等。

## 两个入口

| 入口 | 命令 | 用途 |
|------|------|------|
| stdio MCP | `npm run stdio` / `node server.mjs` | Cursor / 本地 Agent |
| HTTP gateway | `npm start` / `node gateway.mjs` | 服务器常驻（默认 `127.0.0.1:8792`） |

```bash
# 健康检查
curl -s http://127.0.0.1:8792/health

# 调工具（需 agent secret）
curl -s -X POST http://127.0.0.1:8792/tools/call \
  -H "Authorization: Bearer $NOCTURN_AGENT_SECRET" \
  -H "Content-Type: application/json" \
  -d '{"name":"agent_inspect","arguments":{}}'
```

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

```bash
./deploy/deploy.sh
# 默认 → root@194.41.59.145:58888  /mydata/nocturn-mcp
```

监听 `127.0.0.1:8792`。中继同机：`http://127.0.0.1:8787`。

## 与桌面分工

| 放哪 | 内容 |
|------|------|
| 本仓库 / 服务器 | MCP、agent secret、换壳 / 听歌工具 |
| 桌面 Nocturn | DeepSeek Key、放歌、语音、工坊助手理解自然语言 |
