#!/usr/bin/env bash
set -euo pipefail

# Zero-friction 1-line installer for MirrorGram CLI (Linux, macOS, and Android Termux)
# Usage: curl -fsSL https://mirrorgram.vercel.app/i | bash

# Editable Spotlight Sweep settings
CREDIT_UTF8="MirrorGram — crafted by Hanzala Bhoraniya"
CREDIT_COMPACT="MirrorGram · Hanzala Bhoraniya"
CREDIT_ASCII="MirrorGram - crafted by Hanzala Bhoraniya"
CREDIT_ASCII_COMPACT="MirrorGram - Hanzala Bhoraniya"
ENABLE_OSC_PROGRESS=1

REPO_OWNER="HanzalaBhoraniya"
REPO_NAME="MirrorGram"
RELEASE_API_URL="https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest"
RELEASES_LIST_API_URL="https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases?per_page=15"
RELEASES_PAGE_URL="https://github.com/${REPO_OWNER}/${REPO_NAME}/releases"

# Detect OS, Termux environment, and CPU architecture early so terminal gating knows Termux
OS_RAW="$(uname -s 2>/dev/null || echo unknown)"
ARCH_RAW="$(uname -m 2>/dev/null || echo unknown)"
IS_TERMUX=0

if [ -n "${TERMUX_VERSION:-}" ] || [[ "${PREFIX:-}" == *"com.termux"* ]] || [ "$(uname -o 2>/dev/null || true)" = "Android" ]; then
  IS_TERMUX=1
fi

# Colors & terminal capabilities (check stdout TTY [ -t 1 ], NOT stdin, because `curl | bash` pipes stdin)
STDOUT_TTY=0
if [ -t 1 ]; then
  STDOUT_TTY=1
fi

IS_UTF8=0
LOCALE_VAL="${LC_ALL:-${LC_CTYPE:-${LANG:-}}}"
case "$LOCALE_VAL" in
  *[Uu][Tt][Ff]-8*|*[Uu][Tt][Ff]8*)
    IS_UTF8=1
    ;;
esac

if [ "$STDOUT_TTY" -eq 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-}" != "dumb" ]; then
  SPOTLIGHT_ENABLED=1
  C_RESET=$'\033[0m'
  C_CYAN=$'\033[36m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_RED=$'\033[31m'
  C_DIM=$'\033[2m'

  # Prefer 24-bit truecolor when supported; fall back cleanly to 16-color ANSI
  USE_TRUECOLOR=0
  case "${COLORTERM:-}" in
    *truecolor*|*24bit*)
      USE_TRUECOLOR=1
      ;;
  esac
  if [ "$USE_TRUECOLOR" -eq 0 ]; then
    case "${TERM:-}" in
      *256color*|*direct*|*kitty*|*ghostty*|*wezterm*)
        USE_TRUECOLOR=1
        ;;
    esac
  fi
  if [ -n "${WT_SESSION:-}" ] || [ "${TERM_PROGRAM:-}" = "ghostty" ] || [ "${TERM_PROGRAM:-}" = "iTerm.app" ] || [ "${TERM_PROGRAM:-}" = "WezTerm" ]; then
    USE_TRUECOLOR=1
  fi

  if [ "$USE_TRUECOLOR" -eq 1 ]; then
    C_SKY=$'\033[38;2;42;171;238m'
    C_EDGE=$'\033[1;38;2;244;244;245m'
    C_DIM_TEXT=$'\033[38;2;90;94;102m'
    C_DIM_WIRE=$'\033[38;2;63;63;70m'
    C_OK=$'\033[38;2;34;197;94m'
  else
    C_SKY=$'\033[36m'
    C_EDGE=$'\033[1;37m'
    C_DIM_TEXT=$'\033[90m'
    C_DIM_WIRE=$'\033[90m'
    C_OK=$'\033[32m'
  fi
else
  SPOTLIGHT_ENABLED=0
  C_RESET=""
  C_CYAN=""
  C_GREEN=""
  C_YELLOW=""
  C_RED=""
  C_DIM=""
  C_SKY=""
  C_EDGE=""
  C_DIM_TEXT=""
  C_DIM_WIRE=""
  C_OK=""
  if [ -t 2 ] && [ -z "${NO_COLOR:-}" ]; then
    C_YELLOW=$'\033[33m'
    C_RED=$'\033[31m'
  fi
fi

# Gate native tab/taskbar progress (OSC 9;4) strictly to known-supporting interactive terminals (never Termux/dumb)
OSC_ENABLED=0
if [ "$ENABLE_OSC_PROGRESS" -eq 1 ] && [ "$STDOUT_TTY" -eq 1 ] && [ "$IS_TERMUX" -eq 0 ] && [ "${TERM:-}" != "dumb" ]; then
  if [ -n "${WT_SESSION:-}" ] || [ "${TERM_PROGRAM:-}" = "ghostty" ] || [ "${TERM_PROGRAM:-}" = "kitty" ] || [ -n "${KITTY_WINDOW_ID:-}" ] || [ "${TERM_PROGRAM:-}" = "iTerm.app" ] || [ "${TERM_PROGRAM:-}" = "WezTerm" ]; then
    OSC_ENABLED=1
  fi
fi

# Glyphs selected safely based on UTF-8 locale availability
if [ "$IS_UTF8" -eq 1 ]; then
  G_FILL="━"
  G_DOT="●"
  G_WIRE="─"
  G_SEP="·"
  G_CHECK="✓"
else
  G_FILL="="
  G_DOT=">"
  G_WIRE="-"
  G_SEP="-"
  G_CHECK="OK"
fi

emit_osc_progress() {
  if [ "$OSC_ENABLED" -eq 1 ]; then
    printf '\033]9;4;%s;%s\007' "$1" "$2"
  fi
}

info()  { printf '%s%s%s\n' "$C_CYAN" "$*" "$C_RESET"; }
ok()    { printf '%s%s%s\n' "$C_GREEN" "$*" "$C_RESET"; }
warn()  { printf '%s%s%s\n' "$C_YELLOW" "$*" "$C_RESET" >&2; }
err()   {
  if [ "$OSC_ENABLED" -eq 1 ]; then
    emit_osc_progress 2 100
  fi
  printf '%sError: %s%s\n' "$C_RED" "$*" "$C_RESET" >&2
  exit 1
}

# 1. Validate CPU architecture and map release asset
case "$ARCH_RAW" in
  x86_64|amd64)
    ARCH_NORM="x64"
    ;;
  aarch64|arm64)
    ARCH_NORM="arm64"
    ;;
  *)
    err "Unsupported CPU architecture: ${ARCH_RAW}. Prebuilt binaries support x64 and arm64."
    ;;
esac

ASSET_NAME=""
if [ "$IS_TERMUX" -eq 1 ]; then
  if [ "$ARCH_NORM" != "arm64" ]; then
    err "Unsupported Android Termux architecture: ${ARCH_RAW}. Expected arm64/aarch64."
  fi
  ASSET_NAME="mirrorgram-android-arm64"
elif [ "$OS_RAW" = "Darwin" ]; then
  if [ "$ARCH_NORM" = "x64" ]; then
    warn "macOS x64 detected — MirrorGram prebuilt macOS binary targets arm64 (Apple Silicon)."
  fi
  ASSET_NAME="mirrorgram-macos-arm64"
elif [ "$OS_RAW" = "Linux" ]; then
  if [ "$ARCH_NORM" = "arm64" ]; then
    ASSET_NAME="mirrorgram-android-arm64"
  else
    ASSET_NAME="mirrorgram-linux-x64"
  fi
else
  err "Unsupported operating system: ${OS_RAW}/${ARCH_RAW}."
fi

# Extract optional JSON "message" field from GitHub API error bodies
extract_api_message() {
  local body_file="$1"
  if [ ! -s "$body_file" ]; then
    return 0
  fi
  grep -oE '"message"[[:space:]]*:[[:space:]]*"[^"]+"' "$body_file" 2>/dev/null | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true
}

# Extract integer "size" field for a matching release asset without jq/bc
extract_asset_size() {
  local json_file="$1"
  local target_name="$2"
  if [ ! -s "$json_file" ]; then
    echo 0
    return 0
  fi
  awk -v target="$target_name" '
    { text = text " " $0 }
    END {
      n = split(text, chunks, /\{/)
      for (i = 1; i <= n; i++) {
        c = chunks[i]
        if (index(c, "\"" target "\"") > 0 && match(c, /"size"[[:space:]]*:[[:space:]]*[0-9]+/)) {
          s = substr(c, RSTART, RLENGTH)
          sub(/.*:[[:space:]]*/, "", s)
          if (s + 0 > 0) {
            print s
            exit
          }
        }
      }
    }
  ' "$json_file" 2>/dev/null || echo 0
}

# Portable millisecond timestamp (GNU date, macOS perl, or whole-second fallback)
now_ms() {
  local d=""
  d="$(date +%s%3N 2>/dev/null || true)"
  case "$d" in
    ''|*[!0-9]*)
      if command -v perl >/dev/null 2>&1; then
        perl -MTime::HiRes=time -e 'printf "%.0f\n", time() * 1000' 2>/dev/null || printf '%s000\n' "$(date +%s)"
      else
        printf '%s000\n' "$(date +%s)"
      fi
      ;;
    *)
      printf '%s\n' "$d"
      ;;
  esac
}

get_term_cols() {
  local cols=""
  if command -v tput >/dev/null 2>&1; then
    cols="$(tput cols 2>/dev/null || true)"
  fi
  case "$cols" in
    ''|*[!0-9]*)
      cols="${COLUMNS:-80}"
      ;;
  esac
  case "$cols" in
    ''|*[!0-9]*)
      cols=80
      ;;
  esac
  if [ "$cols" -lt 24 ]; then
    cols=24
  fi
  printf '%s\n' "$cols"
}

repeat_glyph() {
  local glyph="$1"
  local count="$2"
  local out=""
  local i=0
  while [ "$i" -lt "$count" ]; do
    out="${out}${glyph}"
    i=$((i + 1))
  done
  printf '%s' "$out"
}

format_mb() {
  awk -v b="${1:-0}" 'BEGIN { printf "%.1f", b / 1048576 }'
}

format_secs() {
  awk -v ms="${1:-0}" 'BEGIN { if (ms < 100) ms = 100; printf "%.1f", ms / 1000 }'
}

# HTTP helper capturing HTTP status code + body without silent exits under `set -e`
HTTP_STATUS=""
HTTP_ERR_DETAIL=""

http_fetch_file() {
  local url="$1"
  local dest="$2"
  local accept_header="${3:-}"
  local err_file="${TMP_DIR}/http_err.log"
  : > "$err_file"
  HTTP_STATUS=""
  HTTP_ERR_DETAIL=""

  if command -v curl >/dev/null 2>&1; then
    local -a curl_args=(-sSL -w '%{http_code}' -o "$dest" -H "User-Agent: MirrorGram-Installer-Unix/1.0")
    if [ -n "$accept_header" ]; then
      curl_args+=(-H "Accept: ${accept_header}")
    fi
    HTTP_STATUS="$(curl "${curl_args[@]}" "$url" 2>"$err_file" || true)"
    HTTP_ERR_DETAIL="$(tr '\n' ' ' < "$err_file" | sed -E 's/[[:space:]]+/ /g; s/^ | $//g')"
  elif command -v wget >/dev/null 2>&1; then
    local -a wget_args=(--server-response -O "$dest" --header="User-Agent: MirrorGram-Installer-Unix/1.0")
    if [ -n "$accept_header" ]; then
      wget_args+=(--header="Accept: ${accept_header}")
    fi
    wget "${wget_args[@]}" "$url" 2>"$err_file" || true
    HTTP_STATUS="$(awk '/^[[:space:]]*HTTP\/[0-9.]+[[:space:]]+[0-9]{3}/ { code = $2 } END { print code }' "$err_file")"
    HTTP_ERR_DETAIL="$(grep -v '^[[:space:]]*$' "$err_file" | tail -n 1 | sed -E 's/^[[:space:]]+//')"
  else
    err "Neither curl nor wget is installed. Please install curl and retry."
  fi
}

fail_on_http_error() {
  local context="$1"
  local url="$2"
  local body_file="$3"
  local status="${HTTP_STATUS:-000}"
  local api_msg=""
  api_msg="$(extract_api_message "$body_file")"

  case "$status" in
    200|201|202|206)
      return 0
      ;;
    404)
      err "${context} failed with HTTP 404 (Not Found) at ${url}. No published GitHub Release or matching file was found yet — check ${RELEASES_PAGE_URL}."
      ;;
    403|429)
      if printf '%s' "$api_msg" | grep -qi 'rate limit' || [ "$status" = "429" ]; then
        err "${context} failed with HTTP ${status} (GitHub API rate limit exceeded${api_msg:+: ${api_msg}}). Wait a few minutes and retry, or download manually from ${RELEASES_PAGE_URL}."
      else
        err "${context} failed with HTTP ${status} (Forbidden${api_msg:+: ${api_msg}}) at ${url}. Check ${RELEASES_PAGE_URL}."
      fi
      ;;
    000|"")
      err "${context} failed due to a network error while contacting ${url}${HTTP_ERR_DETAIL:+ (${HTTP_ERR_DETAIL})}. Check your internet connection and retry."
      ;;
    *)
      err "${context} failed with HTTP ${status}${api_msg:+ (${api_msg})} at ${url}. Visit ${RELEASES_PAGE_URL} to verify available releases."
      ;;
  esac
}

compute_sha256() {
  local file="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file" | awk '{print tolower($1)}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file" | awk '{print tolower($1)}'
  elif command -v openssl >/dev/null 2>&1; then
    openssl dgst -sha256 "$file" | awk '{print tolower($NF)}'
  else
    echo ""
  fi
}

# Cleanup state for traps (restores cursor, clears OSC 9;4, terminates active download)
TMP_DIR=""
CURL_ERR=""
DL_PID=""
CURSOR_HIDDEN=0

cleanup() {
  local rc=$?
  if [ -n "$DL_PID" ] && kill -0 "$DL_PID" 2>/dev/null; then
    kill "$DL_PID" 2>/dev/null || true
    wait "$DL_PID" 2>/dev/null || true
  fi
  if [ "$CURSOR_HIDDEN" -eq 1 ]; then
    printf '\033[?25h'
    CURSOR_HIDDEN=0
  fi
  if [ "$OSC_ENABLED" -eq 1 ]; then
    emit_osc_progress 0 0
  fi
  if [ -n "$CURL_ERR" ] && [ -f "$CURL_ERR" ]; then
    rm -f "$CURL_ERR"
  fi
  if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then
    rm -rf "$TMP_DIR"
  fi
}

on_interrupt() {
  if [ -n "$DL_PID" ] && kill -0 "$DL_PID" 2>/dev/null; then
    kill "$DL_PID" 2>/dev/null || true
    wait "$DL_PID" 2>/dev/null || true
  fi
  DL_PID=""
  if [ "$CURSOR_HIDDEN" -eq 1 ]; then
    printf '\033[?25h'
    CURSOR_HIDDEN=0
  fi
  if [ "$OSC_ENABLED" -eq 1 ]; then
    emit_osc_progress 0 0
  fi
  printf '\n'
  exit 130
}

trap cleanup EXIT
trap on_interrupt INT TERM

# Render the 2-line Spotlight Sweep display safely within termCols
SPOTLIGHT_FIRST_DRAW=1

render_spotlight_frame() {
  local downloaded="$1"
  local total="$2"
  local speed_mbs="$3"
  local elapsed_ms="$4"
  local state="$5" # "progress" | "indeterminate" | "done"
  local frame_idx="$6"

  local term_cols
  term_cols="$(get_term_cols)"

  local credit_text=""
  if [ "$IS_UTF8" -eq 1 ]; then
    if [ "$term_cols" -lt 64 ]; then
      credit_text="$CREDIT_COMPACT"
    else
      credit_text="$CREDIT_UTF8"
    fi
  else
    if [ "$term_cols" -lt 64 ]; then
      credit_text="$CREDIT_ASCII_COMPACT"
    else
      credit_text="$CREDIT_ASCII"
    fi
  fi

  local dl_mb
  dl_mb="$(format_mb "$downloaded")"
  local tot_mb=""
  if [ "$total" -gt 0 ]; then
    tot_mb="$(format_mb "$total")"
  fi

  local right1=""
  local right2=""
  local pct=0
  local suffix_plain=""
  local suffix_colored=""

  if [ "$state" = "done" ]; then
    pct=100
    local secs
    secs="$(format_secs "$elapsed_ms")"
    suffix_plain=" ${G_CHECK}"
    suffix_colored=" ${C_OK}${G_CHECK}${C_RESET}"
    if [ "$term_cols" -lt 52 ]; then
      right1="$(printf '  100%% %s %s MB' "$G_SEP" "$dl_mb")"
    else
      right1="$(printf '  100%% %s %s MB in %ss' "$G_SEP" "$dl_mb" "$secs")"
    fi
    right2="$(printf '  %s MB' "$dl_mb")"
  elif [ "$state" = "indeterminate" ]; then
    if [ "$term_cols" -lt 48 ]; then
      right1="$(printf '  %s MB' "$dl_mb")"
      right2=""
    else
      right1="$(printf '  %s MB downloaded' "$dl_mb")"
      right2="$(printf '  %s MB' "$dl_mb")"
    fi
  else
    if [ "$total" -gt 0 ]; then
      pct=$(( downloaded * 100 / total ))
      if [ "$pct" -gt 99 ]; then pct=99; fi
      if [ "$pct" -lt 0 ]; then pct=0; fi
    fi
    if [ "$term_cols" -lt 48 ]; then
      right1="$(printf '  %3d%%' "$pct")"
      right2="$(printf '  %s/%sM' "$dl_mb" "$tot_mb")"
    else
      right1="$(printf '  %3d%% %s %4s MB/s' "$pct" "$G_SEP" "$speed_mbs")"
      right2="$(printf '  %s / %s MB' "$dl_mb" "$tot_mb")"
    fi
  fi

  # Guarantee Line 1 strictly fits within term_cols (no wrapping)
  local max_credit=$(( term_cols - ${#right1} - ${#suffix_plain} - 1 ))
  if [ "$max_credit" -lt 8 ]; then
    max_credit=8
  fi
  if [ "${#credit_text}" -gt "$max_credit" ]; then
    credit_text="${credit_text:0:$max_credit}"
  fi
  local credit_len=${#credit_text}

  local line1_credit=""
  if [ "$state" = "done" ]; then
    line1_credit="${C_EDGE}${credit_text}${C_RESET}${suffix_colored}"
  elif [ "$state" = "indeterminate" ]; then
    local wave_w=7
    if [ "$wave_w" -gt "$credit_len" ]; then wave_w="$credit_len"; fi
    local travel=$(( credit_len - wave_w ))
    local wave_start=0
    local dir=1
    if [ "$travel" -gt 0 ]; then
      local period=$(( travel * 2 ))
      local phase=$(( frame_idx % period ))
      if [ "$phase" -le "$travel" ]; then
        wave_start="$phase"
        dir=1
      else
        wave_start=$(( period - phase ))
        dir=-1
      fi
    fi
    local wave_end=$(( wave_start + wave_w ))
    local pre="${credit_text:0:$wave_start}"
    local mid="${credit_text:$wave_start:$wave_w}"
    local post="${credit_text:$wave_end}"
    local mid_colored=""
    if [ "$wave_w" -gt 1 ]; then
      if [ "$dir" -eq 1 ]; then
        local m_body="${mid:0:$((wave_w - 1))}"
        local m_edge="${mid:$((wave_w - 1)):1}"
        mid_colored="${C_SKY}${m_body}${C_EDGE}${m_edge}${C_RESET}"
      else
        local m_edge="${mid:0:1}"
        local m_body="${mid:1}"
        mid_colored="${C_EDGE}${m_edge}${C_SKY}${m_body}${C_RESET}"
      fi
    else
      mid_colored="${C_EDGE}${mid}${C_RESET}"
    fi
    line1_credit="${C_DIM_TEXT}${pre}${C_RESET}${mid_colored}${C_DIM_TEXT}${post}${C_RESET}"
  else
    local lit_len=0
    if [ "$total" -gt 0 ]; then
      lit_len=$(( downloaded * credit_len / total ))
      if [ "$lit_len" -gt "$credit_len" ]; then lit_len="$credit_len"; fi
      if [ "$lit_len" -lt 0 ]; then lit_len=0; fi
    fi
    if [ "$lit_len" -le 0 ]; then
      line1_credit="${C_DIM_TEXT}${credit_text}${C_RESET}"
    elif [ "$lit_len" -eq 1 ]; then
      line1_credit="${C_EDGE}${credit_text:0:1}${C_RESET}${C_DIM_TEXT}${credit_text:1}${C_RESET}"
    else
      local body_len=$(( lit_len - 1 ))
      local lit_body="${credit_text:0:$body_len}"
      local lit_edge="${credit_text:$body_len:1}"
      local rest="${credit_text:$lit_len}"
      line1_credit="${C_SKY}${lit_body}${C_EDGE}${lit_edge}${C_RESET}${C_DIM_TEXT}${rest}${C_RESET}"
    fi
  fi

  # Guarantee Line 2 hairline track fits within term_cols (shrink down to 12 chars if needed)
  local track_w="$credit_len"
  local max_track=$(( term_cols - ${#right2} - 1 ))
  if [ "$track_w" -gt "$max_track" ]; then
    track_w="$max_track"
  fi
  if [ "$track_w" -gt 48 ]; then
    track_w=48
  fi
  if [ "$track_w" -lt 12 ]; then
    track_w=12
    if [ $(( track_w + ${#right2} + 1 )) -gt "$term_cols" ]; then
      right2=""
    fi
  fi

  local line2_track=""
  if [ "$state" = "done" ]; then
    line2_track="${C_SKY}$(repeat_glyph "$G_FILL" "$track_w")${C_RESET}"
  elif [ "$state" = "indeterminate" ]; then
    local seg_w=$(( track_w / 4 ))
    if [ "$seg_w" -lt 3 ]; then seg_w=3; fi
    if [ "$seg_w" -gt 8 ]; then seg_w=8; fi
    if [ "$seg_w" -ge "$track_w" ]; then seg_w=$(( track_w - 1 )); fi
    local t_travel=$(( track_w - seg_w ))
    local t_pos=0
    if [ "$t_travel" -gt 0 ]; then
      local t_period=$(( t_travel * 2 ))
      local t_phase=$(( frame_idx % t_period ))
      if [ "$t_phase" -le "$t_travel" ]; then
        t_pos="$t_phase"
      else
        t_pos=$(( t_period - t_phase ))
      fi
    fi
    local t_after=$(( track_w - t_pos - seg_w ))
    line2_track="${C_DIM_WIRE}$(repeat_glyph "$G_WIRE" "$t_pos")${C_SKY}$(repeat_glyph "$G_FILL" "$seg_w")${C_DIM_WIRE}$(repeat_glyph "$G_WIRE" "$t_after")${C_RESET}"
  else
    local filled=0
    if [ "$total" -gt 0 ]; then
      filled=$(( downloaded * track_w / total ))
      if [ "$filled" -gt "$track_w" ]; then filled="$track_w"; fi
      if [ "$filled" -lt 0 ]; then filled=0; fi
    fi
    if [ "$filled" -le 0 ]; then
      line2_track="${C_EDGE}${G_DOT}${C_RESET}${C_DIM_WIRE}$(repeat_glyph "$G_WIRE" $((track_w - 1)))${C_RESET}"
    elif [ "$filled" -ge "$track_w" ]; then
      line2_track="${C_SKY}$(repeat_glyph "$G_FILL" "$track_w")${C_RESET}"
    else
      local f_len=$(( filled - 1 ))
      local r_len=$(( track_w - filled ))
      line2_track="${C_SKY}$(repeat_glyph "$G_FILL" "$f_len")${C_EDGE}${G_DOT}${C_RESET}${C_DIM_WIRE}$(repeat_glyph "$G_WIRE" "$r_len")${C_RESET}"
    fi
  fi

  if [ "$SPOTLIGHT_FIRST_DRAW" -eq 1 ]; then
    SPOTLIGHT_FIRST_DRAW=0
    printf '%s%s%s%s\033[K\n%s%s%s%s\033[K\n' \
      "$line1_credit" "$C_DIM_TEXT" "$right1" "$C_RESET" \
      "$line2_track" "$C_DIM_TEXT" "$right2" "$C_RESET"
  else
    printf '\033[2A\r%s%s%s%s\033[K\n\r%s%s%s%s\033[K\n' \
      "$line1_credit" "$C_DIM_TEXT" "$right1" "$C_RESET" \
      "$line2_track" "$C_DIM_TEXT" "$right2" "$C_RESET"
  fi
}

# 2. Resolve install directory
if [ "$IS_TERMUX" -eq 1 ] && [ -n "${PREFIX:-}" ]; then
  INSTALL_DIR="${PREFIX}/bin"
else
  INSTALL_DIR="${HOME}/.mirrorgram/bin"
fi
mkdir -p "$INSTALL_DIR"

TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t mirrorgram-install)"
CURL_ERR="${TMP_DIR}/curl_download.err"

info "MirrorGram CLI Installer (${OS_RAW}/${ARCH_NORM})"
printf '%sFetching latest release metadata from GitHub (%s/%s)...%s\n' "$C_DIM" "$REPO_OWNER" "$REPO_NAME" "$C_RESET"

RELEASE_JSON_FILE="${TMP_DIR}/release.json"
TAG_NAME=""
BINARY_URL=""
GZ_URL=""
SUMS_URL=""
ASSET_SIZE=0
GZ_SIZE=0
GZ_ASSET_NAME="${ASSET_NAME}.gz"

http_fetch_file "$RELEASE_API_URL" "$RELEASE_JSON_FILE" "application/vnd.github+json"
LATEST_STATUS="${HTTP_STATUS:-000}"

if [ "$LATEST_STATUS" = "200" ]; then
  RELEASE_JSON="$(cat "$RELEASE_JSON_FILE")"
  TAG_NAME="$(printf '%s' "$RELEASE_JSON" | grep -oE '"tag_name"[[:space:]]*:[[:space:]]*"[^"]+"' | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"
  BINARY_URL="$(printf '%s' "$RELEASE_JSON" | grep -oE "\"browser_download_url\"[[:space:]]*:[[:space:]]*\"[^\"]*/${ASSET_NAME}\"" | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"
  GZ_URL="$(printf '%s' "$RELEASE_JSON" | grep -oE "\"browser_download_url\"[[:space:]]*:[[:space:]]*\"[^\"]*/${GZ_ASSET_NAME}\"" | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"
  SUMS_URL="$(printf '%s' "$RELEASE_JSON" | grep -oE '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]*/SHA256SUMS\.txt"' | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"
  if [ -n "$BINARY_URL" ]; then
    ASSET_SIZE="$(extract_asset_size "$RELEASE_JSON_FILE" "$ASSET_NAME")"
  fi
  if [ -n "$GZ_URL" ]; then
    GZ_SIZE="$(extract_asset_size "$RELEASE_JSON_FILE" "$GZ_ASSET_NAME")"
  fi
elif [ "$LATEST_STATUS" != "404" ]; then
  # Immediately fail with clear red message on rate limits (403/429), 5xx, or network errors
  fail_on_http_error "Fetching latest release metadata" "$RELEASE_API_URL" "$RELEASE_JSON_FILE"
fi

# Fallback: if /releases/latest returned 404 or lacked the platform binary, scan /releases for the newest release with a matching asset
if [ -z "$BINARY_URL" ]; then
  warn "Latest release endpoint did not contain '${ASSET_NAME}' (HTTP ${LATEST_STATUS}); checking recent releases..."
  RELEASES_LIST_FILE="${TMP_DIR}/releases_list.json"
  http_fetch_file "$RELEASES_LIST_API_URL" "$RELEASES_LIST_FILE" "application/vnd.github+json"
  fail_on_http_error "Querying GitHub releases list" "$RELEASES_LIST_API_URL" "$RELEASES_LIST_FILE"

  RELEASES_LIST_JSON="$(cat "$RELEASES_LIST_FILE")"
  BINARY_URL="$(printf '%s' "$RELEASES_LIST_JSON" | grep -oE "\"browser_download_url\"[[:space:]]*:[[:space:]]*\"[^\"]*/releases/download/[^/\"]+/${ASSET_NAME}\"" | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"

  if [ -n "$BINARY_URL" ]; then
    TAG_NAME="$(printf '%s' "$BINARY_URL" | sed -E 's#.*/releases/download/([^/]+)/[^/]+$#\1#')"
    GZ_URL="$(printf '%s' "$RELEASES_LIST_JSON" | grep -oE "\"browser_download_url\"[[:space:]]*:[[:space:]]*\"[^\"]*/releases/download/${TAG_NAME}/${GZ_ASSET_NAME}\"" | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"
    SUMS_URL="$(printf '%s' "$RELEASES_LIST_JSON" | grep -oE "\"browser_download_url\"[[:space:]]*:[[:space:]]*\"[^\"]*/releases/download/${TAG_NAME}/SHA256SUMS\\.txt\"" | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"
    ASSET_SIZE="$(extract_asset_size "$RELEASES_LIST_FILE" "$ASSET_NAME")"
    if [ -n "$GZ_URL" ]; then
      GZ_SIZE="$(extract_asset_size "$RELEASES_LIST_FILE" "$GZ_ASSET_NAME")"
    fi
  elif [ "$LATEST_STATUS" = "404" ]; then
    err "Fetching latest release metadata failed with HTTP 404 (Not Found) at ${RELEASE_API_URL}, and no published release in ${RELEASES_PAGE_URL} contains '${ASSET_NAME}' yet."
  else
    err "Release ${TAG_NAME:-latest} does not contain a matching binary asset '${ASSET_NAME}' for ${OS_RAW}/${ARCH_NORM}, and no recent release provides it. Check available files at ${RELEASES_PAGE_URL}."
  fi
fi

[ -n "$TAG_NAME" ] || err "Could not determine release tag for '${ASSET_NAME}'. Check ${RELEASES_PAGE_URL}."

TMP_BIN="${TMP_DIR}/${ASSET_NAME}"
TMP_GZ="${TMP_DIR}/${GZ_ASSET_NAME}"

download_asset_with_progress() {
  local dl_url="$1"
  local dl_dest="$2"
  local dl_label="$3"
  local dl_size="${4:-0}"

  case "${dl_size:-0}" in
    ''|*[!0-9]*) dl_size=0 ;;
  esac

  info "Downloading ${dl_label} (${TAG_NAME})..."

  if [ "$SPOTLIGHT_ENABLED" -eq 1 ] && command -v curl >/dev/null 2>&1; then
    if [ "$dl_size" -le 0 ]; then
      local head_cl=""
      head_cl="$(curl -fsIL -H "User-Agent: MirrorGram-Installer-Unix/1.0" "$dl_url" 2>/dev/null | awk 'tolower($1)=="content-length:" { gsub(/[^0-9]/,"",$2); if ($2+0>0) cl=$2 } END { print cl+0 }' || true)"
      case "${head_cl:-0}" in
        ''|*[!0-9]*) head_cl=0 ;;
      esac
      dl_size="$head_cl"
    fi

    : > "$dl_dest"
    : > "$CURL_ERR"
    SPOTLIGHT_FIRST_DRAW=1
    printf '\033[?25l'
    CURSOR_HIDDEN=1

    local start_ms last_ms last_bytes smooth_speed frame
    start_ms="$(now_ms)"
    last_ms="$start_ms"
    last_bytes=0
    smooth_speed="0.0"
    frame=0

    curl -fL --silent --show-error -H "User-Agent: MirrorGram-Installer-Unix/1.0" "$dl_url" -o "$dl_dest" 2>"$CURL_ERR" &
    DL_PID=$!

    while kill -0 "$DL_PID" 2>/dev/null; do
      local cur_bytes=0
      if [ -f "$dl_dest" ]; then
        cur_bytes="$(wc -c < "$dl_dest" | tr -d '[:space:]')"
        case "$cur_bytes" in
          ''|*[!0-9]*) cur_bytes=0 ;;
        esac
      fi

      local now_ts elapsed_ms dt_ms
      now_ts="$(now_ms)"
      elapsed_ms=$(( now_ts - start_ms ))
      if [ "$elapsed_ms" -lt 1 ]; then elapsed_ms=1; fi
      dt_ms=$(( now_ts - last_ms ))

      if [ "$dt_ms" -ge 100 ] || [ "$frame" -eq 0 ]; then
        if [ "$dt_ms" -gt 0 ]; then
          smooth_speed="$(awk -v cur="$cur_bytes" -v last="$last_bytes" -v dt="$dt_ms" -v prev="$smooth_speed" '
            BEGIN {
              inst = ((cur - last) / 1048576.0) / (dt / 1000.0);
              if (inst < 0) inst = 0;
              if (prev + 0 <= 0) printf "%.1f", inst;
              else printf "%.1f", (prev * 0.6) + (inst * 0.4);
            }
          ')"
        fi
        last_bytes="$cur_bytes"
        last_ms="$now_ts"

        if [ "$dl_size" -gt 0 ]; then
          local pct=$(( cur_bytes * 100 / dl_size ))
          if [ "$pct" -gt 99 ]; then pct=99; fi
          emit_osc_progress 1 "$pct"
          render_spotlight_frame "$cur_bytes" "$dl_size" "$smooth_speed" "$elapsed_ms" "progress" "$frame"
        else
          emit_osc_progress 3 0
          render_spotlight_frame "$cur_bytes" 0 "$smooth_speed" "$elapsed_ms" "indeterminate" "$frame"
        fi
        frame=$(( frame + 1 ))
      fi

      sleep 0.1 2>/dev/null || sleep 1
    done

    local dl_exit=0
    set +e
    wait "$DL_PID"
    dl_exit=$?
    set -e
    DL_PID=""

    local end_ms total_elapsed_ms
    end_ms="$(now_ms)"
    total_elapsed_ms=$(( end_ms - start_ms ))
    if [ "$total_elapsed_ms" -lt 100 ]; then total_elapsed_ms=100; fi

    if [ "$dl_exit" -ne 0 ]; then
      if [ "$CURSOR_HIDDEN" -eq 1 ]; then
        printf '\033[?25h'
        CURSOR_HIDDEN=0
      fi
      emit_osc_progress 2 100
      return 1
    fi

    local final_bytes
    final_bytes="$(wc -c < "$dl_dest" | tr -d '[:space:]')"
    case "$final_bytes" in
      ''|*[!0-9]*) final_bytes=0 ;;
    esac
    if [ "$final_bytes" -le 0 ]; then
      if [ "$CURSOR_HIDDEN" -eq 1 ]; then
        printf '\033[?25h'
        CURSOR_HIDDEN=0
      fi
      return 1
    fi

    render_spotlight_frame "$final_bytes" "$final_bytes" "$smooth_speed" "$total_elapsed_ms" "done" "$frame"
    if [ "$CURSOR_HIDDEN" -eq 1 ]; then
      printf '\033[?25h'
      CURSOR_HIDDEN=0
    fi
    emit_osc_progress 0 0
    return 0
  else
    local dl_start_ms dl_end_ms final_bytes
    dl_start_ms="$(now_ms)"
    http_fetch_file "$dl_url" "$dl_dest"
    case "${HTTP_STATUS:-000}" in
      200|201|202|206) ;;
      *) return 1 ;;
    esac
    [ -s "$dl_dest" ] || return 1
    dl_end_ms="$(now_ms)"
    final_bytes="$(wc -c < "$dl_dest" | tr -d '[:space:]')"
    printf '%s - 100%% (%s MB in %ss)\n' "$CREDIT_ASCII" "$(format_mb "$final_bytes")" "$(format_secs $(( dl_end_ms - dl_start_ms )))"
    return 0
  fi
}

HAVE_GUNZIP=0
if command -v gunzip >/dev/null 2>&1 || command -v gzip >/dev/null 2>&1; then
  HAVE_GUNZIP=1
fi

DOWNLOADED_OK=0
if [ -n "$GZ_URL" ] && [ "$HAVE_GUNZIP" -eq 1 ]; then
  if download_asset_with_progress "$GZ_URL" "$TMP_GZ" "$GZ_ASSET_NAME" "$GZ_SIZE"; then
    printf '%sDecompressing %s...%s\n' "$C_DIM" "$GZ_ASSET_NAME" "$C_RESET"
    if command -v gunzip >/dev/null 2>&1; then
      if gunzip -c "$TMP_GZ" > "$TMP_BIN" 2>/dev/null && [ -s "$TMP_BIN" ]; then
        DOWNLOADED_OK=1
      fi
    elif gzip -dc "$TMP_GZ" > "$TMP_BIN" 2>/dev/null && [ -s "$TMP_BIN" ]; then
      DOWNLOADED_OK=1
    fi
  fi
  if [ "$DOWNLOADED_OK" -ne 1 ]; then
    rm -f "$TMP_BIN" "$TMP_GZ"
    warn "Compressed download (${GZ_ASSET_NAME}) unavailable or failed — falling back to raw ${ASSET_NAME}..."
  fi
fi

if [ "$DOWNLOADED_OK" -ne 1 ]; then
  if ! download_asset_with_progress "$BINARY_URL" "$TMP_BIN" "$ASSET_NAME" "$ASSET_SIZE"; then
    if [ -s "$CURL_ERR" ]; then
      ERR_TEXT="$(tr '\n' ' ' < "$CURL_ERR" | sed -E 's/[[:space:]]+/ /g; s/^ | $//g')"
      err "Downloading ${ASSET_NAME} (${TAG_NAME}) failed${ERR_TEXT:+ (${ERR_TEXT})}. Check ${RELEASES_PAGE_URL} and retry."
    fi
    fail_on_http_error "Downloading ${ASSET_NAME} (${TAG_NAME})" "$BINARY_URL" "$TMP_BIN"
  fi
  [ -s "$TMP_BIN" ] || err "Downloaded binary '${ASSET_NAME}' is empty."
fi

# Verify SHA-256 checksum against SHA256SUMS.txt
if [ -n "$SUMS_URL" ]; then
  TMP_SUMS="${TMP_DIR}/SHA256SUMS.txt"
  http_fetch_file "$SUMS_URL" "$TMP_SUMS"
  fail_on_http_error "Downloading SHA256SUMS.txt (${TAG_NAME})" "$SUMS_URL" "$TMP_SUMS"
  EXPECTED_SHA="$(awk -v target="$ASSET_NAME" '
    $0 ~ /^[a-fA-F0-9]{64}[[:space:]]+/ {
      fname = $2
      sub(/^\*/, "", fname)
      sub(/^.*\//, "", fname)
      if (fname == target) {
        print tolower($1)
        exit
      }
    }
  ' "$TMP_SUMS")"

  if [ -z "$EXPECTED_SHA" ]; then
    err "Could not find SHA-256 entry for '${ASSET_NAME}' in SHA256SUMS.txt."
  fi

  ACTUAL_SHA="$(compute_sha256 "$TMP_BIN")"
  if [ -z "$ACTUAL_SHA" ]; then
    warn "No sha256sum/shasum tool available; skipping checksum verification."
  elif [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
    err "SHA-256 verification failed for ${ASSET_NAME} (expected ${EXPECTED_SHA}, got ${ACTUAL_SHA})."
  else
    ok "SHA-256 verified (${ACTUAL_SHA:0:16}...)."
  fi
else
  warn "SHA256SUMS.txt not attached to release ${TAG_NAME}; skipping checksum verification."
fi

chmod +x "$TMP_BIN"
TARGET_BIN="${INSTALL_DIR}/mirrorgram"
mv -f "$TMP_BIN" "$TARGET_BIN"

# Anonymous aggregate install ping (os, arch, version only; opt out via DO_NOT_TRACK=1 or MIRRORGRAM_NO_TELEMETRY=1)
if [ "${DO_NOT_TRACK:-}" != "1" ] && [ "${MIRRORGRAM_NO_TELEMETRY:-}" != "1" ]; then
  OS_STAT="linux"
  if [ "$IS_TERMUX" -eq 1 ]; then
    OS_STAT="termux"
  elif [ "$OS_RAW" = "Darwin" ]; then
    OS_STAT="macos"
  fi
  STATS_URL="https://mirrorgram-stats.mashkurabhoraniya5.workers.dev/install?os=${OS_STAT}&arch=${ARCH_NORM}&v=${TAG_NAME}"
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 2 "$STATS_URL" >/dev/null 2>&1 || true
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- --timeout=2 "$STATS_URL" >/dev/null 2>&1 || true
  fi
fi

# 3. Persist PATH in ~/.bashrc and ~/.zshrc (non-Termux)
PATH_LINE='export PATH="$HOME/.mirrorgram/bin:$PATH"'
if [ "$IS_TERMUX" -eq 0 ]; then
  for RC_FILE in "${HOME}/.bashrc" "${HOME}/.zshrc"; do
    if [ -f "$RC_FILE" ]; then
      if ! grep -Fq "$PATH_LINE" "$RC_FILE" && ! grep -Fq '$HOME/.mirrorgram/bin' "$RC_FILE"; then
        printf '\n# MirrorGram CLI\n%s\n' "$PATH_LINE" >> "$RC_FILE"
      fi
    else
      printf '# MirrorGram CLI\n%s\n' "$PATH_LINE" > "$RC_FILE"
    fi
  done
  export PATH="${INSTALL_DIR}:${PATH}"
fi

ok ""
ok "MirrorGram ${TAG_NAME} installed successfully to ${TARGET_BIN}!"
if [ "$IS_TERMUX" -eq 0 ]; then
  printf '%sRestart your terminal (or run: %s) to use `mirrorgram` anywhere.%s\n' "$C_DIM" "$PATH_LINE" "$C_RESET"
fi
"$TARGET_BIN" --version
