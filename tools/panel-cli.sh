#!/usr/bin/env bash
# Terminal output shared by the server tools and the source-only launcher.
# These functions never change a caller's traps, shell flags or terminal modes.

panel_cli_init() {
  local dimensions=''
  cli_accent='' cli_red='' cli_bold='' cli_reset=''
  cli_start='+' cli_bar='|' cli_item='*' cli_corner='+'
  cli_columns=80
  if [[ -t 2 ]]; then
    # In a command substitution, tput can report 80 even for a narrow PTY.
    dimensions="$(stty size <&2 2>/dev/null || :)"
    cli_columns="${dimensions##* }"
    if [[ ! "$cli_columns" =~ ^[1-9][0-9]{0,3}$ ]]; then
      cli_columns="$(tput cols 2>/dev/null || printf 80)"
    fi
    [[ "$cli_columns" =~ ^[1-9][0-9]{0,3}$ ]] || cli_columns=80
  fi
  if [[ -t 2 && "${TERM:-dumb}" != dumb ]]; then
    case "${LC_ALL:-${LC_CTYPE:-${LANG:-}}}" in
      *UTF-8*|*utf8*|*utf-8*) cli_start='┌' cli_bar='│' cli_item='◇' cli_corner='└' ;;
    esac
    if [[ -z "${NO_COLOR+x}" ]]; then
      cli_accent=$'\033[1;36m' cli_red=$'\033[1;31m' cli_bold=$'\033[1m' cli_reset=$'\033[0m'
    fi
  fi
  # Output redirected to a file or pipe should stay readable.
  if [[ ! -t 1 ]]; then
    cli_accent='' cli_red='' cli_bold='' cli_reset=''
    cli_start='+' cli_bar='|' cli_item='*' cli_corner='+'
  fi
}

cli_intro() { printf '\n%s%s  Discord Panel%s  %s\n' "$cli_accent" "$cli_start" "$cli_reset" "$1"; }
cli_step()  { printf '%s\n%s%s  %s%s\n' "$cli_bar" "$cli_accent" "$cli_item" "$*" "$cli_reset"; }
cli_field() { printf '%s  %-12s  %s\n' "$cli_bar" "$1" "$2"; }
cli_note()  { printf '%s  %s\n' "$cli_bar" "$*"; }
cli_end()   { printf '%s\n%s%s  %s%s\n\n' "$cli_bar" "$cli_bold" "$cli_corner" "$*" "$cli_reset"; }
cli_warn()  { printf '%s%s  Warning%s  %s\n' "$cli_red" "$cli_bar" "$cli_reset" "$*" >&2; }
cli_fail()  { printf '%s%s  Stopped%s  %s\n' "$cli_red" "$cli_corner" "$cli_reset" "$*" >&2; exit 1; }

cli_warning() {
  {
    printf '\n%s' "$cli_red"
    if (( cli_columns >= 54 )); then
      cat <<'BANNER'
====================================================
 W   W   A   RRRR  N   N III N   N  GGG
 W   W  A A  R   R NN  N  I  NN  N G
 W W W AAAAA RRRR  N N N  I  N N N G  GG
 WW WW A   A R  R  N  NN  I  N  NN G   G
 W   W A   A R   R N   N III N   N  GGG
====================================================
BANNER
    else
      printf '%s\n' '===============' '    WARNING' '==============='
    fi
    printf 'WARNING  %s%s\n' "$1" "$cli_reset"
    shift
    printf '  %s\n' "$@"
    printf '\n'
  } >&2
}

# No is always the initial selection. Only a deliberate Yes followed by Enter
# can pass. Never consume piped input, or treat EOF or an escape as consent.
cli_confirm() {
  local question="$1" key='' seq='' choice=No typed=''
  printf '%s%s  %s%s\n' "$cli_accent" "$cli_item" "$question" "$cli_reset" >&2
  if [[ ! -t 0 || ! -t 2 ]]; then
    printf '   An interactive terminal is required. Nothing was confirmed.\n' >&2
    return 1
  fi
  if [[ "${TERM:-dumb}" == dumb ]] || (( cli_columns < 32 )); then
    printf '  Type Yes [No]  ' >&2
    IFS= read -r typed || return 1
    [[ "$typed" == [Yy][Ee][Ss] ]]
    return
  fi
  printf '%s  Use arrow keys or type Yes, then press Enter.\n' "$cli_bar" >&2
  while :; do
    printf '\r\033[2K%s  ' "$cli_bar" >&2
    if [[ -n "$typed" ]]; then
      printf '%s' "$typed" >&2
    elif [[ "$choice" == Yes ]]; then
      printf '  No     %s[ Yes ]%s' "$cli_bold" "$cli_reset" >&2
    else
      printf '%s[ No ]%s     Yes' "$cli_accent" "$cli_reset" >&2
    fi
    if ! IFS= read -rsn1 key; then printf '\n' >&2; return 1; fi
    case "$key" in
      ''|$'\r')
        if [[ "$typed" == [Yy][Ee][Ss] ]]; then choice=Yes; fi
        break ;;
      $'\033')
        if ! IFS= read -rsn2 -t 1 seq; then choice=No; break; fi
        typed=''
        case "$seq" in
          '[C'|'[B'|'OC'|'OB') choice=Yes ;;
          '[D'|'[A'|'OD'|'OA') choice=No ;;
          *) choice=No; break ;;
        esac ;;
      $'\177'|$'\b') typed="${typed%?}"; choice=No ;;
      [YyEeSsNnOo]) typed+="$key"; choice=No; if (( ${#typed} > 3 )); then break; fi ;;
      *) choice=No; break ;;
    esac
  done
  printf '\r\033[2K%s  %s\n' "$cli_bar" "$choice" >&2
  [[ "$choice" == Yes ]]
}

panel_cli_init
