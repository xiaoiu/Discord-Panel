#!/usr/bin/env bash
# Uninstall Discord Volunteer Panel + Bot installed by deploy.sh.
#
#   sudo bash uninstall.sh              # remove services/app, KEEP /var/lib/discord-panel data
#   sudo bash uninstall.sh --purge      # also delete state dir, users, nginx site, bot env
#   sudo bash uninstall.sh --yes        # skip the ordinary confirmation only
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$HERE/tools/panel-cli.sh"
cli_intro 'Uninstall'

APP_ROOT="${APP_ROOT:-/opt/discord-panel}"
BOT_ROOT="${BOT_ROOT:-/opt/discord-bot/app}"
STATE_DIR="${STATE_DIR:-/var/lib/discord-panel}"
NGINX_SITE=/etc/nginx/sites-available/discord-panel
NGINX_ENABLED=/etc/nginx/sites-enabled/discord-panel

# SEC-22: refuse to rm -rf anything that is not a dedicated, absolute, non-system directory
assert_safe_dir() {
  local label="$1" dir="$2" normalized
  if [[ "$dir" != /* || "$dir" == "/" || "$dir" == *..* ]]; then
    cli_fail "Refusing unsafe $label: '$dir'"
  fi
  normalized="$(realpath -m -- "$dir")" || { cli_fail "Refusing unresolvable $label: '$dir'"; }
  if [[ "$normalized" != "$dir" ]]; then
    cli_fail "Refusing non-canonical $label: '$dir' (resolves to '$normalized')"
  fi
  case "$dir" in
    /var|/var/*)
      case "$dir" in
        /var/lib/discord-panel|/var/lib/discord-panel/*) ;;
        *) cli_fail "Refusing system directory for $label: '$dir'" ;;
      esac ;;
    /bin|/bin/*|/boot|/boot/*|/dev|/dev/*|/etc|/etc/*|/home|/home/*|/lib|/lib/*|/lib64|/lib64/*|/media|/media/*|/mnt|/mnt/*|/opt|/opt/discord-bot|/proc|/proc/*|/root|/root/*|/run|/run/*|/sbin|/sbin/*|/srv|/sys|/sys/*|/tmp|/tmp/*|/usr|/usr/*)
      cli_fail "Refusing system directory for $label: '$dir'" ;;
  esac
  if [[ "$(awk -F/ '{print NF-1}' <<<"$dir")" -lt 2 ]]; then
    cli_fail "Refusing too-shallow path for $label: '$dir'"
  fi
}
assert_disjoint_dirs() {
  local left_label="$1" left="$2" right_label="$3" right="$4"
  if [[ "$left" == "$right" || "$left" == "$right/"* || "$right" == "$left/"* ]]; then
    cli_fail "Refusing overlapping $left_label and $right_label: '$left' / '$right'"
  fi
}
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
  --purge     Also remove STATE_DIR, /etc/discord-bot.env and service accounts.
  --yes, -y   Confirm ordinary removal. Purging data still requires a terminal Yes.
HELP
      exit 0
      ;;
    *)
      cli_fail "Unknown option: $arg (see --help)"
      ;;
  esac
done

if [[ $EUID -ne 0 ]]; then
  cli_fail 'Run as root: sudo bash uninstall.sh'
fi

assert_safe_dir APP_ROOT "$APP_ROOT"
assert_safe_dir BOT_ROOT "$BOT_ROOT"
assert_safe_dir STATE_DIR "$STATE_DIR"
assert_disjoint_dirs APP_ROOT "$APP_ROOT" BOT_ROOT "$BOT_ROOT"
assert_disjoint_dirs APP_ROOT "$APP_ROOT" STATE_DIR "$STATE_DIR"
assert_disjoint_dirs BOT_ROOT "$BOT_ROOT" STATE_DIR "$STATE_DIR"

cli_step 'Review removal'
cli_field 'Services' 'discord-panel, discord-bot'
cli_field 'Panel' "$APP_ROOT"
cli_field 'Bot' "$BOT_ROOT"
cli_field 'Nginx site' "$NGINX_SITE"
if (( PURGE )); then
  cli_warning 'Permanent data deletion' \
    "Delete all accounts, settings and message history in $STATE_DIR." \
    'Also remove /etc/discord-bot.env and the service accounts.'
  cli_confirm 'Permanently delete these files and uninstall?' || cli_fail 'Removal cancelled.'
else
  cli_field 'Keep data' "$STATE_DIR"
  cli_field 'Keep config' '/etc/discord-bot.env'
  if (( ! ASSUME_YES )); then
    cli_confirm 'Uninstall and keep the data?' || cli_fail 'Removal cancelled.'
  fi
fi

cli_step "Stopping services"
systemctl disable --now discord-panel.service 2>/dev/null || true
systemctl disable --now discord-bot.service 2>/dev/null || true

cli_step "Removing systemd units"
rm -f /etc/systemd/system/discord-panel.service \
      /etc/systemd/system/discord-bot.service
rm -rf /etc/systemd/system/discord-panel.service.d /etc/systemd/system/discord-bot.service.d 2>/dev/null || true
systemctl daemon-reload
systemctl reset-failed 2>/dev/null || true

cli_step "Removing Nginx site"
rm -f "$NGINX_ENABLED" "$NGINX_SITE"
if command -v nginx >/dev/null 2>&1; then
  nginx -t 2>/dev/null && systemctl reload nginx 2>/dev/null || true
fi

cli_step "Removing application trees"
rm -rf "$APP_ROOT" "$BOT_ROOT"

if [[ $PURGE -eq 1 ]]; then
  cli_step "Purging state and secrets"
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
  cli_step "State kept at $STATE_DIR"
fi

# nginx package itself is left installed; only our site is removed
if [[ $PURGE -eq 1 ]]; then
  cli_end 'Uninstalled. Application data was removed.'
else
  cli_end 'Uninstalled. Application data and Bot settings were retained.'
fi
