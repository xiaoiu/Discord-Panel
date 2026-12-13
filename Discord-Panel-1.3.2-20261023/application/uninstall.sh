#!/usr/bin/env bash
# Uninstall Discord Volunteer Panel + Bot installed by deploy.sh.
#
#   sudo bash uninstall.sh              # remove services/app, KEEP /var/lib/discord-panel data
#   sudo bash uninstall.sh --purge      # also delete state dir, users, nginx site, bot env
#   sudo bash uninstall.sh --yes        # skip confirmation (still respects --purge)
set -euo pipefail

APP_ROOT="${APP_ROOT:-/opt/discord-panel}"
BOT_ROOT="${BOT_ROOT:-/opt/discord-bot/app}"
STATE_DIR="${STATE_DIR:-/var/lib/discord-panel}"
NGINX_SITE=/etc/nginx/sites-available/discord-panel
NGINX_ENABLED=/etc/nginx/sites-enabled/discord-panel

# SEC-22: refuse to rm -rf anything that is not a dedicated, absolute, non-system directory
assert_safe_dir() {
  local label="$1" dir="$2" normalized
  if [[ "$dir" != /* || "$dir" == "/" || "$dir" == *..* ]]; then
    echo "Refusing unsafe $label: '$dir'" >&2; exit 1
  fi
  normalized="$(realpath -m -- "$dir")" || { echo "Refusing unresolvable $label: '$dir'" >&2; exit 1; }
  if [[ "$normalized" != "$dir" ]]; then
    echo "Refusing non-canonical $label: '$dir' (resolves to '$normalized')" >&2; exit 1
  fi
  case "$dir" in
    /var|/var/*)
      case "$dir" in
        /var/lib/discord-panel|/var/lib/discord-panel/*) ;;
        *) echo "Refusing system directory for $label: '$dir'" >&2; exit 1 ;;
      esac ;;
    /bin|/bin/*|/boot|/boot/*|/dev|/dev/*|/etc|/etc/*|/home|/home/*|/lib|/lib/*|/lib64|/lib64/*|/media|/media/*|/mnt|/mnt/*|/opt|/opt/discord-bot|/proc|/proc/*|/root|/root/*|/run|/run/*|/sbin|/sbin/*|/srv|/sys|/sys/*|/tmp|/tmp/*|/usr|/usr/*)
      echo "Refusing system directory for $label: '$dir'" >&2; exit 1 ;;
  esac
  if [[ "$(awk -F/ '{print NF-1}' <<<"$dir")" -lt 2 ]]; then
    echo "Refusing too-shallow path for $label: '$dir'" >&2; exit 1
  fi
}
assert_disjoint_dirs() {
  local left_label="$1" left="$2" right_label="$3" right="$4"
  if [[ "$left" == "$right" || "$left" == "$right/"* || "$right" == "$left/"* ]]; then
    echo "Refusing overlapping $left_label and $right_label: '$left' / '$right'" >&2
    exit 1
  fi
}
assert_safe_dir APP_ROOT "$APP_ROOT"
assert_safe_dir BOT_ROOT "$BOT_ROOT"
assert_safe_dir STATE_DIR "$STATE_DIR"
assert_disjoint_dirs APP_ROOT "$APP_ROOT" BOT_ROOT "$BOT_ROOT"
assert_disjoint_dirs APP_ROOT "$APP_ROOT" STATE_DIR "$STATE_DIR"
assert_disjoint_dirs BOT_ROOT "$BOT_ROOT" STATE_DIR "$STATE_DIR"

PURGE=0
ASSUME_YES=0
for arg in "$@"; do
  case "$arg" in
    --purge) PURGE=1 ;;
    --yes|-y) ASSUME_YES=1 ;;
    -h|--help)
      cat <<'HELP'
Usage: sudo bash uninstall.sh [--purge] [--yes]

  (default)   Stop/disable services, remove units, app dirs, nginx site.
              Keeps /var/lib/discord-panel (users, config, message history).
  --purge     Also delete STATE_DIR, /etc/discord-bot.env, bot node_modules.
  --yes, -y   Do not prompt for confirmation.
HELP
      exit 0
      ;;
    *)
      echo "Unknown option: $arg (see --help)" >&2
      exit 1
      ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  echo "Please run as root: sudo bash uninstall.sh" >&2
  exit 1
fi

echo "This will remove:"
echo "  - systemd units: discord-panel, discord-bot"
echo "  - app trees:     $APP_ROOT, $BOT_ROOT"
echo "  - nginx site:    $NGINX_ENABLED / $NGINX_SITE"
if [[ $PURGE -eq 1 ]]; then
  echo "  - state dir:     $STATE_DIR  (USERS / CONFIG / MESSAGE HISTORY)"
  echo "  - bot env:       /etc/discord-bot.env"
  echo "  - system users:  discordpanel, discordbot (if empty shells allow)"
else
  echo "  KEEP state dir:  $STATE_DIR"
  echo "  KEEP bot env:    /etc/discord-bot.env"
fi

if [[ $ASSUME_YES -ne 1 ]]; then
  echo
  read -r -p "Type 'yes' to continue: " REPLY
  if [[ "$REPLY" != "yes" ]]; then
    echo "Aborted."
    exit 1
  fi
fi

echo "==> Stopping services"
systemctl disable --now discord-panel.service 2>/dev/null || true
systemctl disable --now discord-bot.service 2>/dev/null || true

echo "==> Removing systemd units"
rm -f /etc/systemd/system/discord-panel.service \
      /etc/systemd/system/discord-bot.service
rm -rf /etc/systemd/system/discord-panel.service.d /etc/systemd/system/discord-bot.service.d 2>/dev/null || true
systemctl daemon-reload
systemctl reset-failed 2>/dev/null || true

echo "==> Removing Nginx site"
rm -f "$NGINX_ENABLED" "$NGINX_SITE"
if command -v nginx >/dev/null 2>&1; then
  nginx -t 2>/dev/null && systemctl reload nginx 2>/dev/null || true
fi

echo "==> Removing application trees"
rm -rf "$APP_ROOT" "$BOT_ROOT"

if [[ $PURGE -eq 1 ]]; then
  echo "==> Purging state and secrets"
  rm -rf "$STATE_DIR"
  rm -f /etc/discord-bot.env
  # best-effort: drop service accounts if present
  if getent passwd discordbot >/dev/null 2>&1; then
    userdel discordbot 2>/dev/null || true
  fi
  if getent passwd discordpanel >/dev/null 2>&1; then
    userdel discordpanel 2>/dev/null || true
  fi
  getent group discordconfig >/dev/null 2>&1 && groupdel discordconfig 2>/dev/null || true
else
  echo "==> State kept at $STATE_DIR"
fi

# nginx package itself is left installed; only our site is removed
echo "==> Done"
if [[ $PURGE -eq 1 ]]; then
  echo "Uninstall + purge complete."
else
  echo "Uninstall complete. State retained; re-run with --purge to wipe data."
fi
