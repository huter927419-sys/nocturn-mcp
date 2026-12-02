#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST="${DEPLOY_HOST:-root@194.41.59.145}"
PORT="${DEPLOY_PORT:-58888}"
KEY="${DEPLOY_KEY:-$HOME/.ssh/id_ed25519}"
REMOTE_DIR="${REMOTE_DIR:-/mydata/nocturn-mcp}"
SSH=(ssh -p "$PORT" -i "$KEY" -o BatchMode=yes -o ConnectTimeout=20)
SCP=(scp -P "$PORT" -i "$KEY" -o BatchMode=yes -o ConnectTimeout=20)

echo "==> pack"
cd "$ROOT"
rm -rf /tmp/nocturn-mcp-dist
mkdir -p /tmp/nocturn-mcp-dist
cp package.json server.mjs tools.mjs gateway.mjs README.md .env.example /tmp/nocturn-mcp-dist/
cp -R deploy /tmp/nocturn-mcp-dist/
( cd /tmp/nocturn-mcp-dist && npm install --omit=dev )
tar -C /tmp -czf /tmp/nocturn-mcp.tgz nocturn-mcp-dist

echo "==> upload to $HOST:$REMOTE_DIR"
"${SSH[@]}" "$HOST" "mkdir -p '$REMOTE_DIR'"
"${SCP[@]}" /tmp/nocturn-mcp.tgz "$HOST:/tmp/nocturn-mcp.tgz"
"${SCP[@]}" "$ROOT/deploy/nocturn-mcp.service" "$HOST:/tmp/nocturn-mcp.service"

SECRET_LINE=$("${SSH[@]}" "$HOST" "grep -E '^NOCTURN_AGENT_SECRET=' '$REMOTE_DIR/.env' 2>/dev/null || true" || true)
NEW_SECRET=""
if [[ -z "${SECRET_LINE:-}" ]]; then
  NEW_SECRET="$(openssl rand -hex 24)"
  echo "==> will create $REMOTE_DIR/.env with new agent secret"
fi

"${SSH[@]}" "$HOST" bash -s <<EOF
set -euo pipefail
REMOTE_DIR='$REMOTE_DIR'
NEW_SECRET='$NEW_SECRET'

if ! command -v node >/dev/null 2>&1; then
  apt-get update -qq
  apt-get install -y nodejs npm
fi
node -v
npm -v

rm -rf "\$REMOTE_DIR/dist-tmp"
mkdir -p "\$REMOTE_DIR/dist-tmp"
tar -xzf /tmp/nocturn-mcp.tgz -C "\$REMOTE_DIR/dist-tmp"
rsync -a --delete --exclude '.env' "\$REMOTE_DIR/dist-tmp/nocturn-mcp-dist/" "\$REMOTE_DIR/"
rm -rf "\$REMOTE_DIR/dist-tmp" /tmp/nocturn-mcp.tgz

if [[ -n "\$NEW_SECRET" ]]; then
  cat > "\$REMOTE_DIR/.env" <<ENV
NOCTURN_RELAY=http://127.0.0.1:8787
NOCTURN_AGENT_SECRET=\$NEW_SECRET
MCP_LISTEN_HOST=127.0.0.1
MCP_LISTEN_PORT=8792
ENV
  chmod 600 "\$REMOTE_DIR/.env"
fi

test -f "\$REMOTE_DIR/.env"
grep -q '^NOCTURN_RELAY=' "\$REMOTE_DIR/.env" || echo 'NOCTURN_RELAY=http://127.0.0.1:8787' >> "\$REMOTE_DIR/.env"
grep -q '^MCP_LISTEN_PORT=' "\$REMOTE_DIR/.env" || echo 'MCP_LISTEN_PORT=8792' >> "\$REMOTE_DIR/.env"

chown -R anonim:anonim "\$REMOTE_DIR"
mv /tmp/nocturn-mcp.service /etc/systemd/system/nocturn-mcp.service
systemctl daemon-reload
systemctl enable --now nocturn-mcp
systemctl restart nocturn-mcp
sleep 1
systemctl --no-pager --full status nocturn-mcp | head -25
curl -fsS http://127.0.0.1:8792/health
echo
EOF

echo "==> done"
