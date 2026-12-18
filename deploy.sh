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

source "$APP_SRC/tools/panel-cli.sh"
cli_intro 'Server deployment'
ASSUME_YES=0
for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    --help|-h)
      cli_note 'Usage: sudo bash deploy.sh [--yes]'
      cli_note 'Install the panel, Bot, systemd units and Nginx site on Ubuntu.'
      cli_note 'Use upgrade.sh for an existing installation.'
      cli_note 'Use --yes to confirm the deployment plan in advance.'
      exit 0 ;;
    *) cli_fail "Unknown option: $arg (see --help)" ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  cli_fail 'Run as root: sudo bash deploy.sh'
fi

if [[ -z "$NODE_BIN" ]]; then
  if command -v node >/dev/null 2>&1; then
    NODE_BIN="$(command -v node)"
  elif [[ -x /opt/nodejs/24.21.0/bin/node ]]; then
    NODE_BIN=/opt/nodejs/24.21.0/bin/node
  else
    cli_fail 'Install Node.js 24 and npm before deploying.'
  fi
fi
cli_step 'Review the installation'
cli_field 'Node' "$NODE_BIN ($("$NODE_BIN" -v))"
cli_field 'Panel' "$APP_ROOT"
cli_field 'Bot' "$BOT_ROOT"
cli_field 'State' "$STATE_DIR"
cli_field 'Nginx' "Port $PUBLIC_PORT to 127.0.0.1:$PANEL_PORT"
cli_note 'This replaces application files and service settings, then restarts both services.'
cli_note 'An active UFW firewall will allow OpenSSH and the public port.'
if (( ! ASSUME_YES )); then
  cli_confirm 'Deploy the panel and Bot?' || cli_fail 'Deployment cancelled.'
fi

cli_step "Ensuring packages (rsync, nginx)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -y >/dev/null
apt-get install -y rsync nginx >/dev/null

cli_step "Creating users/groups"
getent group discordconfig >/dev/null || groupadd --system discordconfig
id -u discordpanel >/dev/null 2>&1 \
  || useradd --system --gid discordconfig --home /var/lib/discord-panel --shell /usr/sbin/nologin discordpanel
id -u discordbot >/dev/null 2>&1 \
  || useradd --system --home /opt/discord-bot --shell /usr/sbin/nologin discordbot
usermod -aG discordconfig discordbot

cli_step "Creating directories"
mkdir -p "$APP_ROOT" "$BOT_ROOT" "$STATE_DIR/private" "$STATE_DIR/shared"
chown -R discordpanel:discordconfig "$STATE_DIR"
# SEC-15: shared/ is group-writable + setgid so panel and bot can both use the SQLite WAL files
chmod 750 "$STATE_DIR" "$STATE_DIR/private"
chmod 2770 "$STATE_DIR/shared"
find "$STATE_DIR/shared" -type d -exec chmod 2770 {} +
find "$STATE_DIR/shared" -type f -links 1 -exec chmod 0660 {} +

cli_step "Copying panel application"
rsync -a --delete \
  --exclude node_modules \
  --exclude '.git' \
  --exclude '.venv' \
  --exclude 'panel-state' \
  --exclude 'private' \
  --exclude 'shared' \
  --exclude '*.sqlite' \
  --exclude '*.sqlite-shm' \
  --exclude '*.sqlite-wal' \
  --exclude '*.key' \
  --exclude '*.pem' \
  --exclude '.env' \
  --exclude '.env.*' \
  --exclude '.mimocode' \
  --exclude 'deploy.sh' \
  "$APP_SRC/" "$APP_ROOT/"
# keep deploy/uninstall scripts on the host for re-runs
cp "$APP_SRC/deploy.sh" "$APP_ROOT/deploy.sh" 2>/dev/null || true
cp "$APP_SRC/uninstall.sh" "$APP_ROOT/uninstall.sh" 2>/dev/null || true
chmod +x "$APP_ROOT/deploy.sh" "$APP_ROOT/uninstall.sh" 2>/dev/null || true
# SEC-21: code trees are root-owned and read-only for the service accounts
chown -R root:discordconfig "$APP_ROOT"
chmod -R o-rwx "$APP_ROOT"
chmod -R g-w "$APP_ROOT"

cli_step "Copying bot entry"
cp "$APP_SRC/bot-index.js" "$BOT_ROOT/index.js"
cp "$APP_SRC/package.json" "$BOT_ROOT/package.json"
cp "$APP_SRC/package-lock.json" "$BOT_ROOT/package-lock.json"
cp "$APP_SRC/history-schema.js" "$BOT_ROOT/history-schema.js"
rm -rf "$BOT_ROOT/bot" "$BOT_ROOT/lib"
cp -a "$APP_SRC/bot" "$BOT_ROOT/bot"
# Copy only the shared modules used by the standalone Bot.
mkdir -p "$BOT_ROOT/lib"
cp "$APP_SRC/lib/paths.js" "$APP_SRC/lib/idle-policy.js" "$APP_SRC/lib/routing-core.js" "$APP_SRC/lib/member-directory.js" "$BOT_ROOT/lib/"

run_npm_ci() {
  local dir="$1"
  (
    cd "$dir"
    if command -v npm >/dev/null 2>&1; then
      npm ci --omit=dev --ignore-scripts --no-audit --no-fund
    else
      "$NODE_BIN" /usr/lib/node_modules/npm/bin/npm-cli.js ci --omit=dev --ignore-scripts --no-audit --no-fund
    fi
  )
}

cli_step "Installing dependencies (panel + bot)"
run_npm_ci "$APP_ROOT"
run_npm_ci "$BOT_ROOT"
chown -R root:discordbot "$BOT_ROOT"
chmod -R g-w,o-rwx "$BOT_ROOT"

cli_step "Writing systemd units"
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
EnvironmentFile=-/etc/discord-bot.env
Environment=PANEL_STATE_DIR=$STATE_DIR
Environment=PANEL_HOST=127.0.0.1
Environment=PANEL_PORT=$PANEL_PORT
Environment=PANEL_TRUST_PROXY=true
ExecStart=$NODE_BIN $APP_ROOT/server.js
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$STATE_DIR
UMask=0007
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictNamespaces=true
RestrictSUIDSGID=true
CapabilityBoundingSet=
LockPersonality=true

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
Group=discordconfig
SupplementaryGroups=discordconfig
WorkingDirectory=$BOT_ROOT
EnvironmentFile=-/etc/discord-bot.env
Environment=PANEL_STATE_DIR=$STATE_DIR
Environment=DISCORD_PANEL_SHARED_DIR=$STATE_DIR/shared
Environment=DISCORD_PANEL_PRIVATE_DIR=$STATE_DIR/private
Environment=PANEL_ROUTING_KEY_FILE=$STATE_DIR/private/volunteer-routing.key
ExecStart=$NODE_BIN $BOT_ROOT/index.js
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$STATE_DIR/shared
UMask=0007
ProtectKernelTunables=true
ProtectControlGroups=true
RestrictNamespaces=true
RestrictSUIDSGID=true
CapabilityBoundingSet=
LockPersonality=true

[Install]
WantedBy=multi-user.target
EOF

reject_newlines() {
  case "$2" in *$'\n'*|*$'\r'*) echo "$1 must not contain line breaks" >&2; exit 1 ;; esac
}
reject_newlines DISCORD_TOKEN "${DISCORD_TOKEN:-}"
reject_newlines DISCORD_GUILD_ID "${DISCORD_GUILD_ID:-}"
reject_newlines DISCORD_TEST_CHANNEL_ID "${DISCORD_TEST_CHANNEL_ID:-}"

BOT_ENV_FILE=/etc/discord-bot.env
if [[ -L "$BOT_ENV_FILE" || ( -e "$BOT_ENV_FILE" && ! -f "$BOT_ENV_FILE" ) ]]; then
  echo "Refusing non-regular bot environment file: $BOT_ENV_FILE" >&2
  exit 1
fi
if [[ ! -e "$BOT_ENV_FILE" ]]; then
  # SEC-21: create with umask 077 so the secret is never world-readable, even briefly
  (
    umask 077
    set -o noclobber
    cat > "$BOT_ENV_FILE" <<EOF
DISCORD_TOKEN=${DISCORD_TOKEN:-replace-me}
DISCORD_GUILD_ID=${DISCORD_GUILD_ID:-replace-me}
DISCORD_TEST_CHANNEL_ID=${DISCORD_TEST_CHANNEL_ID:-replace-me}
DRY_RUN=true
EOF
  )
  cli_note 'Set the token and IDs in /etc/discord-bot.env, then restart discord-bot.'
fi
chown root:discordbot "$BOT_ENV_FILE"
chmod 640 "$BOT_ENV_FILE"

cli_step "Writing Nginx reverse proxy :$PUBLIC_PORT -> 127.0.0.1:$PANEL_PORT"
cat > /etc/nginx/sites-available/discord-panel <<EOF
server {
    listen $PUBLIC_PORT default_server;
    listen [::]:$PUBLIC_PORT default_server;
    server_name _;

    server_tokens off;
    client_max_body_size 1m;

    access_log /var/log/nginx/discord-panel.access.log;
    error_log /var/log/nginx/discord-panel.error.log warn;

    # SEC-13: .xlsx import is sent as base64 JSON (up to 8 MB file -> ~11 MB body)
    location = /api/routing/import {
        client_max_body_size 12m;
        proxy_pass http://127.0.0.1:$PANEL_PORT;
        proxy_http_version 1.1;
        proxy_set_header Host 127.0.0.1;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 60s;
    }

    location / {
        proxy_pass http://127.0.0.1:$PANEL_PORT;
        proxy_http_version 1.1;
        proxy_set_header Host 127.0.0.1;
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
systemctl restart discord-bot.service || cli_warn 'Bot restart failed. Check discord-bot.service and /etc/discord-bot.env.'
systemctl restart nginx

cli_step "Opening firewall (only if ufw is active)"
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q '^Status: active'; then
  ufw allow OpenSSH >/dev/null 2>&1 || true
  ufw allow "$PUBLIC_PORT"/tcp
  cli_note "UFW allowed OpenSSH + $PUBLIC_PORT/tcp (panel $PANEL_PORT stays local-only)"
fi

PUBLIC_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"
cli_step 'Connection details'
public_host="${PUBLIC_IP:-SERVER_IP}"
if [[ "$PUBLIC_PORT" != 80 ]]; then public_host="$public_host:$PUBLIC_PORT"; fi
cli_field 'Nginx' "http://$public_host/"
cli_field 'Loopback' "http://127.0.0.1:$PANEL_PORT/"
cli_field 'Bot settings' '/etc/discord-bot.env'
cli_field 'State' "$STATE_DIR"
cli_note 'Configure HTTPS before signing in over a public network.'
cli_end 'Deployment finished. Check both services before setup.'
