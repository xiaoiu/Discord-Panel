#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$ROOT_DIR/Discord-Panel-1.3.2-20261023/application"
VENV_DIR="$ROOT_DIR/.venv"

if [[ "${1:-}" == "--lan" ]]; then
  export PANEL_HOST="::"
else
  export PANEL_HOST="${PANEL_HOST:-127.0.0.1}"
fi
export PANEL_PORT="${PANEL_PORT:-3000}"
export PANEL_STATE_DIR="${PANEL_STATE_DIR:-$VENV_DIR/panel-state}"
export PANEL_ROOT_BOOTSTRAP_FILE="${PANEL_ROOT_BOOTSTRAP_FILE:-$VENV_DIR/panel-state/root-admin-bootstrap.txt}"
export PATH="$APP_DIR/node_modules/.bin:$VENV_DIR/bin:$PATH"

mkdir -p "$PANEL_STATE_DIR/private" "$PANEL_STATE_DIR/shared"

echo "[env] Node: $(node -v)"
echo "[env] State Dir: $PANEL_STATE_DIR"
echo "[env] Listening: http://$PANEL_HOST:$PANEL_PORT"

cd "$APP_DIR"
exec node server.js
