#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$ROOT_DIR/tools/panel-cli.sh"
cli_intro 'Local server'
case "${1:-}" in
  -h|--help)
    cli_note 'Usage: bash start-panel.sh [--lan]'
    cli_note 'Use --lan only on a trusted network. The default listens on loopback.'
    cli_note 'Override PANEL_HOST, PANEL_PORT or PANEL_STATE_DIR as needed.'
    exit 0 ;;
  --lan|'') ;;
  *) cli_fail "Unknown option: $1 (see --help)" ;;
esac
(( $# <= 1 )) || cli_fail 'Too many arguments. See --help.'
APP_DIR="$ROOT_DIR"
VENV_DIR="$ROOT_DIR/.venv"

if [[ "${1:-}" == "--lan" ]]; then
  export PANEL_HOST="::"
  cli_warn 'LAN mode allows connections from other devices.'
else
  export PANEL_HOST="${PANEL_HOST:-127.0.0.1}"
fi
export PANEL_PORT="${PANEL_PORT:-3000}"
export PANEL_STATE_DIR="${PANEL_STATE_DIR:-$VENV_DIR/panel-state}"
export PANEL_ROOT_BOOTSTRAP_FILE="${PANEL_ROOT_BOOTSTRAP_FILE:-$VENV_DIR/panel-state/root-admin-bootstrap.txt}"
export PATH="$APP_DIR/node_modules/.bin:$VENV_DIR/bin:$PATH"

command -v node >/dev/null || cli_fail 'Node.js is required. Install Node.js 24 and run npm ci.'
mkdir -p "$PANEL_STATE_DIR/private" "$PANEL_STATE_DIR/shared"
display_host="$PANEL_HOST"
if [[ "$display_host" == *:* ]]; then display_host="[$display_host]"; fi
cli_step 'Server settings'
cli_field 'Node' "$(node -v)"
cli_field 'State' "$PANEL_STATE_DIR"
cli_field 'Bind' "$display_host:$PANEL_PORT"
if [[ "$PANEL_HOST" == :: || "$PANEL_HOST" == 0.0.0.0 ]]; then display_host=127.0.0.1; fi
cli_field 'Open' "http://$display_host:$PANEL_PORT/"
cli_end 'Starting the panel. Press Ctrl+C to stop.'
cd "$APP_DIR"
exec node server.js
