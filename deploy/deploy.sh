#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST="${DEPLOY_HOST:-root@194.41.59.145}"
PORT="${DEPLOY_PORT:-58888}"
KEY="${DEPLOY_KEY:-$HOME/.ssh/id_ed25519}"
# App + all upload staging live on the data disk (/dev/vdb → /mydata), never system /.
REMOTE_DIR="${REMOTE_DIR:-/mydata/nocturn-mcp}"
REMOTE_UPLOAD="${REMOTE_UPLOAD:-/mydata/uploads}"
SSH=(ssh -p "$PORT" -i "$KEY" -o BatchMode=yes -o ConnectTimeout=20)
SCP=(scp -P "$PORT" -i "$KEY" -o BatchMode=yes -o ConnectTimeout=20)

echo "==> pack"
cd "$ROOT"
rm -rf /tmp/nocturn-mcp-dist
mkdir -p /tmp/nocturn-mcp-dist
# Avoid AppleDouble / xattr noise that breaks Linux rsync (code 24).
export COPYFILE_DISABLE=1
rsync -a --exclude '._*' --exclude '.DS_Store' \
  package.json server.mjs tools.mjs gateway.mjs README.md .env.example \
  /tmp/nocturn-mcp-dist/
rsync -a --exclude '._*' --exclude '.DS_Store' deploy/ /tmp/nocturn-mcp-dist/deploy/
if [[ -d skills ]]; then
  rsync -a --exclude '._*' --exclude '.DS_Store' skills/ /tmp/nocturn-mcp-dist/skills/
fi
if [[ -d scripts ]]; then
  rsync -a --exclude '._*' --exclude '.DS_Store' scripts/ /tmp/nocturn-mcp-dist/scripts/
fi
( cd /tmp/nocturn-mcp-dist && npm install --omit=dev )
COPYFILE_DISABLE=1 tar -C /tmp -czf /tmp/nocturn-mcp.tgz nocturn-mcp-dist

echo "==> upload to $HOST:$REMOTE_DIR (staging $REMOTE_UPLOAD)"
"${SSH[@]}" "$HOST" "mkdir -p '$REMOTE_DIR' '$REMOTE_UPLOAD' /mydata/downloads"
"${SCP[@]}" /tmp/nocturn-mcp.tgz "$HOST:$REMOTE_UPLOAD/nocturn-mcp.tgz"
"${SCP[@]}" "$ROOT/deploy/nocturn-mcp.service" "$HOST:$REMOTE_UPLOAD/nocturn-mcp.service"

SECRET_LINE=$("${SSH[@]}" "$HOST" "grep -E '^NOCTURN_AGENT_SECRET=' '$REMOTE_DIR/.env' 2>/dev/null || true" || true)
NEW_SECRET=""
if [[ -z "${SECRET_LINE:-}" ]]; then
  NEW_SECRET="$(openssl rand -hex 24)"
  echo "==> will create $REMOTE_DIR/.env with new agent secret"
fi

"${SSH[@]}" "$HOST" bash -s <<EOF
set -euo pipefail
REMOTE_DIR='$REMOTE_DIR'
REMOTE_UPLOAD='$REMOTE_UPLOAD'
NEW_SECRET='$NEW_SECRET'

mkdir -p "\$REMOTE_UPLOAD" /mydata/downloads

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  # Official binary — avoid apt nodejs/npm meta packages (pulls build-essential).
  NODE_VER=v22.12.0
  curl -fsSL "https://nodejs.org/dist/\${NODE_VER}/node-\${NODE_VER}-linux-x64.tar.xz" -o "\$REMOTE_UPLOAD/node.tar.xz"
  tar -xJf "\$REMOTE_UPLOAD/node.tar.xz" -C "\$REMOTE_UPLOAD"
  rsync -a "\$REMOTE_UPLOAD/node-\${NODE_VER}-linux-x64/" /usr/local/
  rm -rf "\$REMOTE_UPLOAD/node.tar.xz" "\$REMOTE_UPLOAD/node-\${NODE_VER}-linux-x64"
  hash -r
fi
node -v
npm -v

rm -rf "\$REMOTE_DIR/dist-tmp"
mkdir -p "\$REMOTE_DIR/dist-tmp"
tar -xzf "\$REMOTE_UPLOAD/nocturn-mcp.tgz" -C "\$REMOTE_DIR/dist-tmp"
find "\$REMOTE_DIR/dist-tmp" -name '._*' -delete
rsync -a --delete --exclude '.env' "\$REMOTE_DIR/dist-tmp/nocturn-mcp-dist/" "\$REMOTE_DIR/"
rm -rf "\$REMOTE_DIR/dist-tmp" "\$REMOTE_UPLOAD/nocturn-mcp.tgz"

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
install -m 644 "\$REMOTE_UPLOAD/nocturn-mcp.service" /etc/systemd/system/nocturn-mcp.service
rm -f "\$REMOTE_UPLOAD/nocturn-mcp.service"
systemctl daemon-reload
systemctl enable --now nocturn-mcp
systemctl restart nocturn-mcp
sleep 1
systemctl --no-pager --full status nocturn-mcp | head -25
curl -fsS http://127.0.0.1:8792/health
echo
EOF

echo "==> done"
