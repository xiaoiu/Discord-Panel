#!/usr/bin/env bash
# Safe updater for the Discord-Panel-1.3.2 source-update package.
#
# Usage:
#   Extract the release first and run from its root directory:
#   sudo bash upgrade.sh --source . --dry-run
#   sudo bash upgrade.sh --source .
#   sudo bash upgrade.sh --source . --update-bot
#
# By default, only the panel is updated. The independently deployed Bot is kept
# intact because this source package does not contain the receipt-language fix.
# --update-bot is an explicit opt-in and replaces the Bot with this package's
# Bot sources (including its required lib/ helpers); review the language change
# before using it. Existing service units, environment files, Nginx config and
# runtime state are never rewritten. Actual upgrades create a preupgrade-* snapshot.
set -Eeuo pipefail
umask 077

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ ! -f "$HERE/tools/panel-cli.sh" || -L "$HERE/tools/panel-cli.sh" || -L "$HERE/tools" ]]; then
  printf '%s\n' '====================================================' \
    '  WARNING  The updater is missing its CLI helper.' \
    '  Extract the complete release, including tools/.' \
    '====================================================' >&2
  exit 1
fi
source "$HERE/tools/panel-cli.sh"
cli_intro 'Upgrade'
VERIFY_ONLY=0

APP_ROOT="${APP_ROOT:-/opt/discord-panel}"
BOT_ROOT="${BOT_ROOT:-/opt/discord-bot/app}"
STATE_DIR="${STATE_DIR:-/var/lib/discord-panel}"
BACKUP_ROOT="${BACKUP_ROOT:-/var/backups/discord-panel}"
PANEL_UNIT="${PANEL_UNIT:-discord-panel.service}"
BOT_UNIT="${BOT_UNIT:-discord-bot.service}"
PANEL_PORT_OVERRIDE="${PANEL_PORT:-}"
BOT_ENV_FILE="${BOT_ENV_FILE:-/etc/discord-bot.env}"
SOURCE_ARG="${SOURCE_DIR:-}"
YES=0
DRY_RUN=0
UPDATE_BOT=0
TEMP_ROOT=""
BACKUP_DIR=""
BACKUP_READY=0
SERVICES_STOPPED=0
MUTATION_STARTED=0
NODE_BIN="${NODE_BIN:-}"
BOT_NODE_BIN="${BOT_NODE_BIN:-}"
PANEL_USER=""
PANEL_GROUP=""
BOT_USER=""
BOT_GROUP=""
PANEL_PORT=""

usage() {
  cat <<'EOF'
Usage: sudo bash upgrade.sh --source . [options]
       bash upgrade.sh --source . --verify-only

Options:
  --source PATH       Extracted 1.3.2 directory or legacy ZIP with application/
  --update-bot        Also replace the Bot with the package's Bot sources
  --dry-run           Show intended actions without stopping or changing services
  --verify-only       Check extracted files and exit. No root or systemd needed
  --yes, -y           Skip only the final plan confirmation
  -h, --help          Show this help

Environment overrides:
  APP_ROOT, BOT_ROOT, STATE_DIR, BACKUP_ROOT, PANEL_UNIT, BOT_UNIT,
  NODE_BIN, BOT_NODE_BIN, PANEL_PORT, BOT_ENV_FILE

The default keeps the standalone Bot code. Both services stop for backup.
Unverified packages require an interactive Yes, even with --yes or --dry-run.
EOF
}
log()  { cli_step "$*"; }
warn() { cli_warn "$*"; }
die()  { cli_fail "$*"; }
run() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '%s  Plan' "$cli_bar"
    printf ' %q' "$@"
    printf '\n'
  else
    "$@"
  fi
}

on_exit() {
  local rc=$?
  trap - EXIT
  if (( rc != 0 )) && [[ "$DRY_RUN" -eq 0 && "$SERVICES_STOPPED" -eq 1 ]]; then
    set +e
    if [[ "$BACKUP_READY" -eq 1 && "$MUTATION_STARTED" -eq 1 ]]; then
      warn 'Upgrade failed after files changed; restoring the pre-upgrade panel, Bot and state snapshot.'
      local restore_dir
      restore_dir="$(mktemp -d /tmp/discord-panel-rollback.XXXXXX)"
      if tar -xzf "$BACKUP_DIR/app-panel.tar.gz" -C "$restore_dir" \
          && rsync -a --delete "$restore_dir/$(basename "$APP_ROOT")/" "$APP_ROOT/" \
          && tar -xzf "$BACKUP_DIR/app-bot.tar.gz" -C "$restore_dir" \
          && rsync -a --delete "$restore_dir/$(basename "$BOT_ROOT")/" "$BOT_ROOT/" \
          && tar -xzf "$BACKUP_DIR/state.tar.gz" -C "$restore_dir" \
          && rsync -a --delete "$restore_dir/$(basename "$STATE_DIR")/" "$STATE_DIR/"; then
        log 'Pre-upgrade files and state restored.'
      else
        warn "Automatic restore was incomplete. Snapshot retained at $BACKUP_DIR; do not delete it."
      fi
      rm -rf -- "$restore_dir"
    fi
    systemctl start "$PANEL_UNIT" || true
    systemctl start "$BOT_UNIT" || true
  fi
  if [[ -n "$TEMP_ROOT" && -d "$TEMP_ROOT" ]]; then
    rm -rf -- "$TEMP_ROOT"
  fi
  exit "$rc"
}
trap on_exit EXIT

while [[ $# -gt 0 ]]; do
  case "$1" in
    --source)
      [[ $# -ge 2 && -n "$2" ]] || die '--source needs a path'
      SOURCE_ARG="$2"
      shift 2
      ;;
    --source=) die '--source needs a path' ;;
    --source=*) SOURCE_ARG="${1#*=}"; shift ;;
    --update-bot) UPDATE_BOT=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --verify-only) VERIFY_ONLY=1; shift ;;
    --yes|-y) YES=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "Unknown option: $1" ;;
  esac
done

if (( VERIFY_ONLY && (DRY_RUN || UPDATE_BOT || YES) )); then
  die 'Use --verify-only with --source only.'
fi
if (( ! VERIFY_ONLY && EUID != 0 )); then
  die 'Run as root: sudo bash upgrade.sh --source <extracted-directory>'
fi
command -v python3 >/dev/null 2>&1 || die 'Python 3 is required for SHA256 verification.'

if [[ -z "$SOURCE_ARG" ]]; then
  if [[ -f "$HERE/application/VERSION" ]]; then
    SOURCE_ARG="$HERE"
  elif [[ -f "$HERE/SHA256SUMS.txt" || -f "$HERE/VERSION" ]]; then
    SOURCE_ARG="$HERE"
  else
    die 'Provide --source with the extracted release directory or a legacy ZIP.'
  fi
fi

if [[ -f "$SOURCE_ARG" ]]; then
  case "$SOURCE_ARG" in
    *.zip|*.ZIP) ;;
    *) die "Source file must be a .zip archive: $SOURCE_ARG" ;;
  esac
  [[ -r "$SOURCE_ARG" ]] || die "Cannot read source archive: $SOURCE_ARG"
  TEMP_ROOT="$(mktemp -d /tmp/discord-panel-1.3.2.XXXXXX)"
  python3 -I - "$SOURCE_ARG" "$TEMP_ROOT" <<'PY'
from pathlib import Path, PurePosixPath
from zipfile import ZipFile
import stat, sys
archive, target = sys.argv[1:]
with ZipFile(archive) as z:
    candidates = [n for n in z.namelist() if n.endswith('/application/VERSION')]
    if len(candidates) != 1:
        raise SystemExit('For current releases, extract the archive first and use --source with the extracted directory. Legacy ZIPs require exactly one application/VERSION.')
    package_prefix = candidates[0][:-len('application/VERSION')]
    package_prefix = package_prefix.rsplit('application/', 1)[0]
    for info in z.infolist():
        if not info.filename.startswith(package_prefix):
            continue
        rel = info.filename[len(package_prefix):]
        if not rel or rel.startswith('__MACOSX/') or rel == '.DS_Store':
            continue
        p = PurePosixPath(rel)
        if p.is_absolute() or '..' in p.parts:
            raise SystemExit(f'Unsafe archive path: {info.filename}')
        if rel.startswith('application/node_modules/') or '/node_modules/' in rel:
            continue
        mode = (info.external_attr >> 16) & 0xffff
        if stat.S_ISLNK(mode):
            raise SystemExit(f'Symlink in source archive is not accepted: {info.filename}')
        out = Path(target) / p
        if info.is_dir():
            out.mkdir(parents=True, exist_ok=True)
        else:
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(z.read(info))
PY
  PACKAGE_ROOT="$TEMP_ROOT"
  SRC_DIR="$TEMP_ROOT/application"
elif [[ -d "$SOURCE_ARG" ]]; then
  SOURCE_ABS="$(cd "$SOURCE_ARG" && pwd)"
  if [[ -f "$SOURCE_ABS/application/VERSION" ]]; then
    PACKAGE_ROOT="$SOURCE_ABS"
    SRC_DIR="$SOURCE_ABS/application"
  elif [[ -f "$SOURCE_ABS/SHA256SUMS.txt" || -f "$SOURCE_ABS/VERSION" || -f "$SOURCE_ABS/server.js" ]]; then
    SRC_DIR="$SOURCE_ABS"
    PACKAGE_ROOT="$(dirname "$SOURCE_ABS")"
  else
    die "Directory is not a 1.3.2 package or application directory: $SOURCE_ARG"
  fi
else
  die "Source does not exist: $SOURCE_ARG"
fi

SRC_DIR="$(cd "$SRC_DIR" && pwd)"
# Verify the files actually selected for installation. The separate download
# checksums in the parent directory cover archives, not this extracted tree.
verify_source() {
  python3 -I - "$SRC_DIR" "$PACKAGE_ROOT" <<'PY'
from pathlib import Path
import hashlib, os, re, sys

root, package = map(Path, sys.argv[1:])
manifest = root / 'SHA256SUMS.txt'
legacy = root == package / 'application' and not manifest.exists()
if legacy:
    manifest = package / 'SHA256SUMS.txt'

def reject(message):
    print(message)
    raise SystemExit(1)

def digest(file):
    h = hashlib.sha256()
    with file.open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()

def unreadable(error):
    reject('Cannot read all source files.')

try:
    if manifest.is_symlink() or not manifest.is_file():
        reject('No regular SHA256SUMS.txt found in this package.')
    expected = {}
    with manifest.open(encoding='utf-8') as lines:
        for line in lines:
            match = re.fullmatch(r'([0-9a-fA-F]{64}) [ *](.+)', line.rstrip('\n'))
            if not match:
                reject('Invalid entry in SHA256SUMS.txt.')
            checksum, name = match.groups()
            if name.startswith('./'):
                name = name[2:]
            if any(p in ('', '.', '..') for p in name.split('/')) or '\\' in name:
                reject('Invalid path in SHA256SUMS.txt.')
            if legacy and name.startswith('application/'):
                name = name[len('application/'):]
            if name in expected or name == 'SHA256SUMS.txt':
                reject('Duplicate or self-referencing entry in SHA256SUMS.txt.')
            expected[name] = checksum.lower()
    if not expected:
        reject('SHA256SUMS.txt has no file checksums.')

    # Walk only local files. Never open a filename supplied by a manifest.
    files = {}
    for directory, folders, names in os.walk(root, onerror=unreadable):
        for folder in folders:
            if (Path(directory) / folder).is_symlink():
                reject('Unexpected symbolic link in the source directory.')
        for name in names:
            file = Path(directory) / name
            if file == manifest:
                continue
            if file.is_symlink() or not file.is_file():
                reject('Unexpected link or special file in the source directory.')
            files[file.relative_to(root).as_posix()] = file
    missing = expected.keys() - files.keys()
    extra = files.keys() - expected.keys()
    changed = {name for name in expected.keys() & files.keys()
               if digest(files[name]) != expected[name]}
    if missing or extra or changed:
        print(f'Changed {len(changed)}   Missing {len(missing)}   Unlisted {len(extra)}')
        for label, group in [('Changed', changed), ('Missing', missing), ('Unlisted', extra)]:
            for name in sorted(group)[:3]:
                print(f'  {label}  {ascii(name)[:120]}')
        raise SystemExit(1)
    print(f'{len(files)} files match SHA256SUMS.txt')
except (OSError, UnicodeError):
    reject('Cannot read the package or its SHA256SUMS.txt.')
PY
}

cli_step 'Check source integrity'
cli_field 'Source' "$SRC_DIR"
if CHECKSUM_NOTE="$(verify_source)"; then
  cli_field 'SHA256' "$CHECKSUM_NOTE"
  if (( VERIFY_ONLY )); then
    cli_end 'File check passed. No services were changed.'
    exit 0
  fi
else
  cli_warning 'Source integrity could not be verified' \
    "${CHECKSUM_NOTE:-SHA256 verification failed.}" \
    'The package may be incomplete or modified.' \
    'Check the original download against the release checksums.'
  if (( VERIFY_ONLY )); then cli_fail 'File check failed.'; fi
  cli_note 'Continuing can run code from this source as root.' >&2
  if ! cli_confirm 'Continue with unverified files?'; then
    cli_fail 'Upgrade cancelled before any service changes.'
  fi
  cli_warn 'You chose to continue with unverified files.'
fi

[[ -f "$SRC_DIR/server.js" && -f "$SRC_DIR/package.json" && -f "$SRC_DIR/package-lock.json" ]] \
  || die 'Source is missing server.js, package.json, or package-lock.json.'
[[ "$(sed -n 's/^VERSION=//p' "$SRC_DIR/VERSION" | head -1)" == '1.3.2' ]] \
  || die 'This updater only accepts VERSION=1.3.2.'
if [[ "$UPDATE_BOT" -eq 1 ]]; then
  BOT_HELPERS=("$SRC_DIR/lib/paths.js" "$SRC_DIR/lib/routing-core.js")
  # Legacy 1.3.2 packages predate member sync and the idle policy.
  if [[ -f "$SRC_DIR/bot/member-sync.js" ]]; then
    BOT_HELPERS+=("$SRC_DIR/lib/member-directory.js")
  fi
  if grep -q 'idle-policy' "$SRC_DIR/lib/paths.js"; then
    BOT_HELPERS+=("$SRC_DIR/lib/idle-policy.js")
  fi
  for f in "$SRC_DIR/bot-index.js" "$SRC_DIR/history-schema.js" "$SRC_DIR/bot/config.js" "$SRC_DIR/bot/history-store.js" "${BOT_HELPERS[@]}"; do
    [[ -f "$f" ]] || die "Bot update source is incomplete; missing $f"
  done
fi

cli_step 'Check server requirements'
for command_name in tar rsync curl systemctl npm node realpath; do
  command -v "$command_name" >/dev/null 2>&1 || die "Required command not found: $command_name"
done

for path_value in "$APP_ROOT" "$BOT_ROOT" "$STATE_DIR" "$BACKUP_ROOT"; do
  [[ "$path_value" == /* && "$path_value" != '/' ]] || die "Unsafe or non-absolute target path: $path_value"
done
APP_ROOT="$(realpath -m "$APP_ROOT")"
BOT_ROOT="$(realpath -m "$BOT_ROOT")"
STATE_DIR="$(realpath -m "$STATE_DIR")"
BACKUP_ROOT="$(realpath -m "$BACKUP_ROOT")"
[[ -d "$APP_ROOT" ]] || die "Panel directory not found: $APP_ROOT"
[[ -d "$BOT_ROOT" ]] || die "Bot directory not found: $BOT_ROOT"
[[ -d "$STATE_DIR" ]] || die "State directory not found: $STATE_DIR"
[[ -d "$STATE_DIR/private" && -d "$STATE_DIR/shared" ]] || die "Expected private/ and shared/ under $STATE_DIR"
TARGET_PATHS=("$APP_ROOT" "$BOT_ROOT" "$STATE_DIR" "$BACKUP_ROOT")
for ((i=0; i<${#TARGET_PATHS[@]}; i++)); do
  for ((j=i+1; j<${#TARGET_PATHS[@]}; j++)); do
    left="${TARGET_PATHS[$i]}"; right="${TARGET_PATHS[$j]}"
    [[ "$left" != "$right" && "$left" != "$right/"* && "$right" != "$left/"* ]] \
      || die "Upgrade targets must be separate, non-overlapping directories: $left / $right"
  done
done
for target_path in "${TARGET_PATHS[@]}"; do
  [[ "$SRC_DIR" != "$target_path" && "$SRC_DIR" != "$target_path/"* && "$target_path" != "$SRC_DIR/"* ]] \
    || die "Source and target directories must not overlap: $SRC_DIR / $target_path"
done

systemctl cat "$PANEL_UNIT" >/dev/null 2>&1 || die "Panel systemd unit not found: $PANEL_UNIT"
systemctl cat "$BOT_UNIT" >/dev/null 2>&1 || die "Bot systemd unit not found: $BOT_UNIT"
unit_property() {
  local property="$1" unit="$2"
  systemctl show --property="$property" --value "$unit" 2>/dev/null || true
}
unit_node() {
  local unit="$1" raw path
  raw="$(unit_property ExecStart "$unit")"
  path="$(printf '%s\n' "$raw" | sed -n 's/.*path=\([^ ;]*\).*/\1/p' | head -1)"
  if [[ -n "$path" && -x "$path" ]]; then
    printf '%s\n' "$path"
  else
    command -v node
  fi
}

if [[ -z "$NODE_BIN" ]]; then NODE_BIN="$(unit_node "$PANEL_UNIT")"; fi
if [[ -z "$BOT_NODE_BIN" ]]; then BOT_NODE_BIN="$(unit_node "$BOT_UNIT")"; fi
[[ -x "$NODE_BIN" ]] || die "Panel Node.js executable not found: $NODE_BIN"
[[ -x "$BOT_NODE_BIN" ]] || die "Bot Node.js executable not found: $BOT_NODE_BIN"
check_node_version() {
  local executable="$1" label="$2" version major minor
  version="$("$executable" -v)"
  [[ "$version" =~ ^v([0-9]+)\.([0-9]+)\. ]] || die "Cannot parse $label Node version: $version"
  major="${BASH_REMATCH[1]}"; minor="${BASH_REMATCH[2]}"
  if (( major < 22 || (major == 22 && minor < 5) )); then
    die "$label Node.js is $version; 1.3.2 requires Node.js >= 22.5."
  fi
  cli_field "$label Node" "$version  $executable"
}
check_node_version "$NODE_BIN" Panel
if [[ "$UPDATE_BOT" -eq 1 && "$BOT_NODE_BIN" != "$NODE_BIN" ]]; then
  check_node_version "$BOT_NODE_BIN" Bot
fi
log 'Checking JavaScript and deployment-script syntax before stopping services'
(
  cd "$SRC_DIR"
  env PATH="$(dirname "$NODE_BIN"):$PATH" npm run check --if-present
)

PANEL_USER="$(unit_property User "$PANEL_UNIT")"
PANEL_GROUP="$(unit_property Group "$PANEL_UNIT")"
BOT_USER="$(unit_property User "$BOT_UNIT")"
BOT_GROUP="$(unit_property Group "$BOT_UNIT")"
[[ -n "$PANEL_USER" ]] || PANEL_USER=root
[[ -n "$PANEL_GROUP" ]] || PANEL_GROUP="$(id -gn "$PANEL_USER" 2>/dev/null || echo root)"
[[ -n "$BOT_USER" ]] || BOT_USER=root
[[ -n "$BOT_GROUP" ]] || BOT_GROUP="$(id -gn "$BOT_USER" 2>/dev/null || echo root)"
getent passwd "$PANEL_USER" >/dev/null || die "Panel service user does not exist: $PANEL_USER"
getent group "$PANEL_GROUP" >/dev/null || die "Panel service group does not exist: $PANEL_GROUP"
getent passwd "$BOT_USER" >/dev/null || die "Bot service user does not exist: $BOT_USER"
getent group "$BOT_GROUP" >/dev/null || die "Bot service group does not exist: $BOT_GROUP"

PANEL_ENV="$(unit_property Environment "$PANEL_UNIT")"
if [[ -n "$PANEL_PORT_OVERRIDE" ]]; then
  PANEL_PORT="$PANEL_PORT_OVERRIDE"
else
  for entry in $PANEL_ENV; do
    entry="${entry%\"}"; entry="${entry#\"}"
    case "$entry" in PANEL_PORT=*) PANEL_PORT="${entry#PANEL_PORT=}" ;; esac
  done
fi
PANEL_HOST=""
for entry in $PANEL_ENV; do
  entry="${entry%\"}"; entry="${entry#\"}"
  case "$entry" in PANEL_HOST=*) PANEL_HOST="${entry#PANEL_HOST=}" ;; esac
done
[[ "$PANEL_HOST" == '127.0.0.1' ]] || die "Panel unit must explicitly set PANEL_HOST=127.0.0.1 (found '${PANEL_HOST:-unset}'); refusing an exposed/default bind."
[[ "$PANEL_PORT" =~ ^[0-9]+$ ]] && (( PANEL_PORT >= 1 && PANEL_PORT <= 65535 )) \
  || die 'Could not determine a valid PANEL_PORT from the systemd unit; set PANEL_PORT= explicitly.'

if [[ "$UPDATE_BOT" -eq 1 ]]; then
  if [[ -f "$BOT_ENV_FILE" ]]; then
    for key in DISCORD_TOKEN DISCORD_GUILD_ID DISCORD_TEST_CHANNEL_ID; do
      grep -Eq "^[[:space:]]*${key}=[^[:space:]]+" "$BOT_ENV_FILE" \
        || die "$BOT_ENV_FILE is missing a non-empty $key (value is not displayed)."
      grep -Eiq "^[[:space:]]*${key}=(replace-me|changeme|your[_-].*|<.*>)$" "$BOT_ENV_FILE" \
        && die "$BOT_ENV_FILE still contains a placeholder for $key (value is not displayed)."
    done
  else
    die "Bot update requested but $BOT_ENV_FILE is missing."
  fi
fi

TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_DIR="$BACKUP_ROOT/preupgrade-1.3.2-$TIMESTAMP"
cli_step 'Review the upgrade plan'
cli_field 'Panel' "$APP_ROOT"
cli_field 'Bot' "$BOT_ROOT"
cli_field 'State' "$STATE_DIR"
cli_field 'Snapshot' "$BACKUP_DIR"
cli_field 'Health URL' "http://127.0.0.1:$PANEL_PORT/api/setup/status"
cli_note 'Both services stop for backup. Unit files, environment and Nginx settings stay in place.'
if (( UPDATE_BOT )); then
  cli_warn 'The package will replace the standalone Bot and any local patches.'
else
  cli_note 'Keep the standalone Bot. New Bot features will remain inactive.'
fi
if (( DRY_RUN )); then
  cli_step 'Dry run only'
elif (( ! YES )); then
  cli_confirm 'Stop both services and apply this upgrade?' || die 'Upgrade cancelled.'
fi

backup_file() {
  local file="$1" dest="$2"
  if [[ -f "$file" ]]; then
    mkdir -p "$(dirname "$dest")"
    cp -a "$file" "$dest"
  fi
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  run systemctl stop "$BOT_UNIT" "$PANEL_UNIT"
  run mkdir -m 700 -p "$BACKUP_DIR"
  run tar -czf "$BACKUP_DIR/app-panel.tar.gz" -C "$(dirname "$APP_ROOT")" "$(basename "$APP_ROOT")"
  run tar -czf "$BACKUP_DIR/app-bot.tar.gz" -C "$(dirname "$BOT_ROOT")" "$(basename "$BOT_ROOT")"
  run tar -czf "$BACKUP_DIR/state.tar.gz" -C "$(dirname "$STATE_DIR")" "$(basename "$STATE_DIR")"
  run rsync -a --delete --exclude=node_modules --exclude=.git --exclude=.mimocode \
    --exclude=deploy.sh --exclude=uninstall.sh --exclude=upgrade-snapshot.sh \
    --exclude=rollback-snapshot.sh --exclude=root-admin-bootstrap.txt \
    --exclude='*.migrated-*' --exclude='.env' --exclude='.env.*' \
    "$SRC_DIR/" "$APP_ROOT/"
  run env PATH="$(dirname "$NODE_BIN"):$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund
  if [[ "$UPDATE_BOT" -eq 1 ]]; then
    run rm -rf -- "$BOT_ROOT/bot" "$BOT_ROOT/lib"
    run cp -a "$SRC_DIR/bot" "$BOT_ROOT/bot"
    run mkdir -p "$BOT_ROOT/lib"
    run cp -a "${BOT_HELPERS[@]}" "$BOT_ROOT/lib/"
    run env PATH="$(dirname "$BOT_NODE_BIN"):$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund
  fi
  run systemctl start "$PANEL_UNIT"
  run curl -fsS "http://127.0.0.1:$PANEL_PORT/api/setup/status"
  run systemctl start "$BOT_UNIT"
  cli_end 'Dry run complete. No services were changed.'
  exit 0
fi

mkdir -m 700 -p "$BACKUP_DIR"
log 'Stopping Panel and Bot so the state snapshot is consistent'
SERVICES_STOPPED=1
systemctl stop "$BOT_UNIT" "$PANEL_UNIT"
log "Backing up panel, Bot, state and relevant configuration to $BACKUP_DIR"
tar -czf "$BACKUP_DIR/app-panel.tar.gz" -C "$(dirname "$APP_ROOT")" "$(basename "$APP_ROOT")"
tar -czf "$BACKUP_DIR/app-bot.tar.gz" -C "$(dirname "$BOT_ROOT")" "$(basename "$BOT_ROOT")"
tar -czf "$BACKUP_DIR/state.tar.gz" -C "$(dirname "$STATE_DIR")" "$(basename "$STATE_DIR")"
backup_file "/etc/systemd/system/$PANEL_UNIT" "$BACKUP_DIR/etc/systemd/system/$PANEL_UNIT"
backup_file "/etc/systemd/system/$BOT_UNIT" "$BACKUP_DIR/etc/systemd/system/$BOT_UNIT"
backup_file "/etc/systemd/system/${BOT_UNIT%.service}.service.d/panel.conf" "$BACKUP_DIR/etc/systemd/system/${BOT_UNIT%.service}.service.d/panel.conf"
backup_file "$BOT_ENV_FILE" "$BACKUP_DIR/etc/discord-bot.env"
backup_file /etc/nginx/sites-available/discord-panel "$BACKUP_DIR/etc/nginx/sites-available/discord-panel"
cat > "$BACKUP_DIR/ROLLBACK_INFO.txt" <<INFO
Created        : $(date '+%Y-%m-%d %H:%M:%S')
Package        : Discord Panel 1.3.2 source update
Bot replaced   : $([[ "$UPDATE_BOT" -eq 1 ]] && echo yes || echo no)
Rollback data  : app-panel.tar.gz, app-bot.tar.gz, state.tar.gz
The generic rollback-snapshot.sh can restore this preupgrade-* snapshot if available.
Service units, environment files, and Nginx configuration were not modified by this updater.
INFO
BACKUP_READY=1
MUTATION_STARTED=1

log 'Replacing panel source (preserving runtime state and local operational files)'
rsync -a --delete \
  --exclude=node_modules \
  --exclude=.git \
  --exclude=.mimocode \
  --exclude=deploy.sh \
  --exclude=uninstall.sh \
  --exclude=upgrade-snapshot.sh \
  --exclude=rollback-snapshot.sh \
  --exclude=root-admin-bootstrap.txt \
  --exclude='*.migrated-*' \
  --exclude='.env' \
  --exclude='.env.*' \
  "$SRC_DIR/" "$APP_ROOT/"
chown -R "root:$PANEL_GROUP" "$APP_ROOT"
chmod -R g+rX,g-w,o-rwx "$APP_ROOT"
log 'Installing the panel package dependencies'
(
  cd "$APP_ROOT"
  env PATH="$(dirname "$NODE_BIN"):$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund
)
chown -R "root:$PANEL_GROUP" "$APP_ROOT/node_modules"
chmod -R g+rX,g-w,o-rwx "$APP_ROOT/node_modules"

if [[ "$UPDATE_BOT" -eq 1 ]]; then
  log 'Replacing Bot source and its 1.3.2 runtime helpers'
  install -m 0644 "$SRC_DIR/bot-index.js" "$BOT_ROOT/index.js"
  install -m 0644 "$SRC_DIR/history-schema.js" "$BOT_ROOT/history-schema.js"
  install -m 0644 "$SRC_DIR/package.json" "$BOT_ROOT/package.json"
  install -m 0644 "$SRC_DIR/package-lock.json" "$BOT_ROOT/package-lock.json"
  rm -rf -- "$BOT_ROOT/bot" "$BOT_ROOT/lib"
  cp -a "$SRC_DIR/bot" "$BOT_ROOT/bot"
  mkdir -p "$BOT_ROOT/lib"
  cp -a "${BOT_HELPERS[@]}" "$BOT_ROOT/lib/"
  chown -R "root:$BOT_GROUP" "$BOT_ROOT"
  chmod -R g+rX,g-w,o-rwx "$BOT_ROOT"
  (
    cd "$BOT_ROOT"
    env PATH="$(dirname "$BOT_NODE_BIN"):$PATH" npm ci --omit=dev --ignore-scripts --no-audit --no-fund
  )
  chown -R "root:$BOT_GROUP" "$BOT_ROOT/node_modules"
  chmod -R g+rX,g-w,o-rwx "$BOT_ROOT/node_modules"
fi

log 'Starting panel and checking its local setup-status endpoint'
systemctl start "$PANEL_UNIT"
sleep 2
systemctl is-active --quiet "$PANEL_UNIT" || {
  journalctl -u "$PANEL_UNIT" -n 40 --no-pager || true
  die 'Panel did not become active.'
}
HTTP_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 8 "http://127.0.0.1:$PANEL_PORT/api/setup/status" || true)"
[[ "$HTTP_CODE" == '200' ]] || {
  warn "Panel setup-status endpoint returned HTTP ${HTTP_CODE:-no response}."
  journalctl -u "$PANEL_UNIT" -n 40 --no-pager || true
  die 'Panel health check failed.'
}
log 'Panel is active and health check returned HTTP 200'

log 'Starting the Bot service'
BOT_STATUS=active
if systemctl start "$BOT_UNIT" && systemctl is-active --quiet "$BOT_UNIT"; then
  log 'Bot service is active'
elif [[ "$UPDATE_BOT" -eq 1 ]]; then
  journalctl -u "$BOT_UNIT" -n 40 --no-pager || true
  die 'Updated Bot did not become active; the pre-upgrade snapshot will be restored.'
else
  BOT_STATUS=inactive
  warn 'The preserved Bot is not active; check its existing service log and configuration.'
fi

SERVICES_STOPPED=0
MUTATION_STARTED=0
trap - EXIT
cli_step 'Upgrade summary'
cli_field 'Panel' "1.3.2  HTTP 200"
cli_field 'Bot' "$BOT_STATUS"
cli_field 'State' "$STATE_DIR"
cli_field 'Recovery' "$BACKUP_DIR/ROLLBACK_INFO.txt"
if [[ "$BOT_STATUS" == active ]]; then
  cli_end 'Upgrade complete'
else
  cli_end 'Panel updated. The standalone Bot needs attention.'
fi
