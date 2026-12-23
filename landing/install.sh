#!/usr/bin/env bash
set -euo pipefail

# Zero-friction 1-line installer for MirrorGram CLI (Linux, macOS, and Android Termux)
# Usage: curl -fsSL https://mirrorgram.vercel.app/i | bash

REPO_OWNER="HanzalaBhoraniya"
REPO_NAME="MirrorGram"
RELEASE_API_URL="https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest"
RELEASES_LIST_API_URL="https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases?per_page=15"
RELEASES_PAGE_URL="https://github.com/${REPO_OWNER}/${REPO_NAME}/releases"

# Colors (disabled if neither stdout nor stderr is a TTY, or if NO_COLOR is set)
if { [ -t 1 ] || [ -t 2 ]; } && [ -z "${NO_COLOR:-}" ]; then
  C_RESET=$'\033[0m'
  C_CYAN=$'\033[36m'
  C_GREEN=$'\033[32m'
  C_YELLOW=$'\033[33m'
  C_RED=$'\033[31m'
  C_DIM=$'\033[2m'
else
  C_RESET=""
  C_CYAN=""
  C_GREEN=""
  C_YELLOW=""
  C_RED=""
  C_DIM=""
fi

info()  { printf '%s%s%s\n' "$C_CYAN" "$*" "$C_RESET"; }
ok()    { printf '%s%s%s\n' "$C_GREEN" "$*" "$C_RESET"; }
warn()  { printf '%s%s%s\n' "$C_YELLOW" "$*" "$C_RESET" >&2; }
err()   { printf '%sError: %s%s\n' "$C_RED" "$*" "$C_RESET" >&2; exit 1; }

# 1. Detect OS, Termux environment, and CPU architecture
OS_RAW="$(uname -s 2>/dev/null || echo unknown)"
ARCH_RAW="$(uname -m 2>/dev/null || echo unknown)"
IS_TERMUX=0

if [ -n "${TERMUX_VERSION:-}" ] || [[ "${PREFIX:-}" == *"com.termux"* ]] || [ "$(uname -o 2>/dev/null || true)" = "Android" ]; then
  IS_TERMUX=1
fi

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

# 2. Resolve install directory
if [ "$IS_TERMUX" -eq 1 ] && [ -n "${PREFIX:-}" ]; then
  INSTALL_DIR="${PREFIX}/bin"
else
  INSTALL_DIR="${HOME}/.mirrorgram/bin"
fi
mkdir -p "$INSTALL_DIR"

TMP_DIR="$(mktemp -d 2>/dev/null || mktemp -d -t mirrorgram-install)"
trap 'rm -rf "$TMP_DIR"' EXIT

info "MirrorGram CLI Installer (${OS_RAW}/${ARCH_NORM})"
printf '%sFetching latest release metadata from GitHub (%s/%s)...%s\n' "$C_DIM" "$REPO_OWNER" "$REPO_NAME" "$C_RESET"

RELEASE_JSON_FILE="${TMP_DIR}/release.json"
TAG_NAME=""
BINARY_URL=""
SUMS_URL=""

http_fetch_file "$RELEASE_API_URL" "$RELEASE_JSON_FILE" "application/vnd.github+json"
LATEST_STATUS="${HTTP_STATUS:-000}"

if [ "$LATEST_STATUS" = "200" ]; then
  RELEASE_JSON="$(cat "$RELEASE_JSON_FILE")"
  TAG_NAME="$(printf '%s' "$RELEASE_JSON" | grep -oE '"tag_name"[[:space:]]*:[[:space:]]*"[^"]+"' | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"
  BINARY_URL="$(printf '%s' "$RELEASE_JSON" | grep -oE "\"browser_download_url\"[[:space:]]*:[[:space:]]*\"[^\"]*/${ASSET_NAME}\"" | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"
  SUMS_URL="$(printf '%s' "$RELEASE_JSON" | grep -oE '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]*/SHA256SUMS\.txt"' | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"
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
    SUMS_URL="$(printf '%s' "$RELEASES_LIST_JSON" | grep -oE "\"browser_download_url\"[[:space:]]*:[[:space:]]*\"[^\"]*/releases/download/${TAG_NAME}/SHA256SUMS\\.txt\"" | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"
  elif [ "$LATEST_STATUS" = "404" ]; then
    err "Fetching latest release metadata failed with HTTP 404 (Not Found) at ${RELEASE_API_URL}, and no published release in ${RELEASES_PAGE_URL} contains '${ASSET_NAME}' yet."
  else
    err "Release ${TAG_NAME:-latest} does not contain a matching binary asset '${ASSET_NAME}' for ${OS_RAW}/${ARCH_NORM}, and no recent release provides it. Check available files at ${RELEASES_PAGE_URL}."
  fi
fi

[ -n "$TAG_NAME" ] || err "Could not determine release tag for '${ASSET_NAME}'. Check ${RELEASES_PAGE_URL}."

TMP_BIN="${TMP_DIR}/${ASSET_NAME}"
info "Downloading ${ASSET_NAME} (${TAG_NAME})..."
http_fetch_file "$BINARY_URL" "$TMP_BIN"
fail_on_http_error "Downloading ${ASSET_NAME} (${TAG_NAME})" "$BINARY_URL" "$TMP_BIN"
[ -s "$TMP_BIN" ] || err "Downloaded binary '${ASSET_NAME}' is empty."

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
