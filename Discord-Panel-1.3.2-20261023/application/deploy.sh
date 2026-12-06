#!/usr/bin/env bash
# Deploy Discord Volunteer Panel + Bot on a headless Ubuntu host.
# Default: panel on 127.0.0.1:3000, Nginx reverse-proxies public :80.
#
#   sudo bash deploy.sh
#   sudo DISCORD_TOKEN=... DISCORD_GUILD_ID=... DISCORD_TEST_CHANNEL_ID=... bash deploy.sh
set -euo pipefail

APP_SRC="$(cd "$(dirname "$0")" && pwd)"
APP_ROOT="${APP_ROOT:-/opt/discord-panel}"
BOT_ROOT="${BOT_ROOT:-/opt/discord-bot/app}"
STATE_DIR="${STATE_DIR:-/var/lib/discord-panel}"
NODE_BIN="${NODE_BIN:-}"
PUBLIC_PORT="${PUBLIC_PORT:-80}"
PANEL_PORT="${PANEL_PORT:-3000}"

if [[ $EUID -ne 0 ]]; then
  echo "Please run as root: sudo bash deploy.sh" >&2
  exit 1
fi

if [[ -z "$NODE_BIN" ]]; then
  if command -v node >/dev/null 2>&1; then
    NODE_BIN="$(command -v node)"
  elif [[ -x /opt/nodejs/24.21.0/bin/node ]]; then
    NODE_BIN=/opt/nodejs/24.21.0/bin/node
  else
    echo "Node.js not found. Install Node 22+ first, e.g.:" >&2
    echo "  curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash - && sudo apt-get install -y nodejs" >&2
    exit 1
  fi
fi
echo "Using node: $NODE_BIN ($($NODE_BIN -v))"

echo "==> Ensuring packages (rsync, nginx)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y >/dev/null
apt-get install -y rsync nginx >/dev/null

echo "==> Creating users/groups"
getent group discordconfig >/dev/null || groupadd --system discordconfig
id -u discordpanel >/dev/null 2>&1 \
  || useradd --system --gid discordconfig --home /var/lib/discord-panel --shell /usr/sbin/nologin discordpanel
id -u discordbot >/dev/null 2>&1 \
  || useradd --system --home /opt/discord-bot --shell /usr/sbin/nologin discordbot
usermod -aG discordconfig discordbot

echo "==> Creating directories"
mkdir -p "$APP_ROOT" "$BOT_ROOT" "$STATE_DIR/private" "$STATE_DIR/shared"
chown -R discordpanel:discordconfig "$STATE_DIR"
chmod 750 "$STATE_DIR" "$STATE_DIR/private" "$STATE_DIR/shared"

echo "==> Copying panel application"
rsync -a --delete \
  --exclude node_modules \
  --exclude '.git' \
  --exclude '.mimocode' \
  --exclude 'deploy.sh' \
  "$APP_SRC/" "$APP_ROOT/"
# keep deploy/uninstall scripts on the host for re-runs
cp "$APP_SRC/deploy.sh" "$APP_ROOT/deploy.sh" 2>/dev/null || true
cp "$APP_SRC/uninstall.sh" "$APP_ROOT/uninstall.sh" 2>/dev/null || true
chmod +x "$APP_ROOT/deploy.sh" "$APP_ROOT/uninstall.sh" 2>/dev/null || true
chown -R discordpanel:discordconfig "$APP_ROOT"
chmod -R o-rwx "$APP_ROOT"

echo "==> Copying bot entry"
cp "$APP_SRC/bot-index.js" "$BOT_ROOT/index.js"
cp "$APP_SRC/package.json" "$BOT_ROOT/package.json"
cp "$APP_SRC/history-schema.js" "$BOT_ROOT/history-schema.js"
rm -rf "$BOT_ROOT/bot"
cp -a "$APP_SRC/bot" "$BOT_ROOT/bot"
chown -R discordbot:discordbot "$BOT_ROOT"

echo "==> Installing dependencies (bot)"
cd "$BOT_ROOT"
if command -v npm >/dev/null 2>&1; then
  npm install --omit=dev
else
  "$NODE_BIN" /usr/lib/node_modules/npm/bin/npm-cli.js install --omit=dev
fi

echo "==> Writing systemd units"
cat > /etc/systemd/system/discord-panel.service <<EOF
[Unit]
Description=Discord Volunteer Control Panel
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=discordpanel
Group=discordconfig
WorkingDirectory=$APP_ROOT
Environment=PANEL_STATE_DIR=$STATE_DIR
Environment=PANEL_HOST=127.0.0.1
Environment=PANEL_PORT=$PANEL_PORT
ExecStart=$NODE_BIN $APP_ROOT/server.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$STATE_DIR
UMask=0027

[Install]
WantedBy=multi-user.target
EOF

cat > /etc/systemd/system/discord-bot.service <<EOF
[Unit]
Description=Discord Volunteer Task Bot
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=discordbot
Group=discordbot
WorkingDirectory=$BOT_ROOT
EnvironmentFile=-/etc/discord-bot.env
Environment=DISCORD_PANEL_SHARED_DIR=$STATE_DIR/shared
Environment=DISCORD_PANEL_PRIVATE_DIR=$STATE_DIR/private
ExecStart=$NODE_BIN $BOT_ROOT/index.js
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$STATE_DIR $BOT_ROOT

[Install]
WantedBy=multi-user.target
EOF

if [[ ! -f /etc/discord-bot.env ]]; then
  cat > /etc/discord-bot.env <<EOF
DISCORD_TOKEN=${DISCORD_TOKEN:-replace-me}
DISCORD_GUILD_ID=${DISCORD_GUILD_ID:-replace-me}
DISCORD_TEST_CHANNEL_ID=${DISCORD_TEST_CHANNEL_ID:-replace-me}
DRY_RUN=true
EOF
  chmod 600 /etc/discord-bot.env
  echo "    wrote /etc/discord-bot.env — fill Discord token / IDs, then: sudo systemctl restart discord-bot"
fi

echo "==> Writing Nginx reverse proxy :$PUBLIC_PORT -> 127.0.0.1:$PANEL_PORT"
cat > /etc/nginx/sites-available/discord-panel <<EOF
server {
    listen $PUBLIC_PORT default_server;
    listen [::]:$PUBLIC_PORT default_server;
    server_name _;

    client_max_body_size 1m;

    access_log /var/log/nginx/discord-panel.access.log;
    error_log /var/log/nginx/discord-panel.error.log warn;

    location / {
        proxy_pass http://127.0.0.1:$PANEL_PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_connect_timeout 5s;
        proxy_send_timeout 30s;
        proxy_read_timeout 30s;
    }
}
EOF

# disable conflicting default site if it still exists
if [[ -L /etc/nginx/sites-enabled/default ]]; then
  rm -f /etc/nginx/sites-enabled/default
fi
ln -sfn /etc/nginx/sites-available/discord-panel /etc/nginx/sites-enabled/discord-panel

nginx -t

systemctl daemon-reload
systemctl enable nginx discord-panel.service discord-bot.service
systemctl restart discord-panel.service
systemctl restart discord-bot.service || true
systemctl restart nginx

echo "==> Opening firewall (only if ufw is active)"
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q '^Status: active'; then
  ufw allow OpenSSH >/dev/null 2>&1 || true
  ufw allow "$PUBLIC_PORT"/tcp
  echo "    ufw: allowed OpenSSH + $PUBLIC_PORT/tcp (panel $PANEL_PORT stays local-only)"
fi

PUBLIC_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo "==> Done"
echo "Panel (public):  http://${PUBLIC_IP:-SERVER_IP}/"
echo "Panel (local):   http://127.0.0.1:$PANEL_PORT/   (not published)"
echo "First visit opens the setup wizard."
echo "Bot env:         /etc/discord-bot.env"
echo "State:           $STATE_DIR"
echo "Re-run later:    sudo bash $APP_ROOT/deploy.sh"
