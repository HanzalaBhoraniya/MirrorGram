#!/usr/bin/env bash
set -euo pipefail

# Zero-friction 1-line installer for MirrorGram CLI (Linux, macOS, and Android Termux)
# Usage: curl -fsSL https://mirrorgram.vercel.app/install.sh | bash

REPO_OWNER="HanzalaBhoraniya"
REPO_NAME="MirrorGram"
RELEASE_API_URL="https://api.github.com/repos/${REPO_OWNER}/${REPO_NAME}/releases/latest"

# Colors (disabled if stdout is not a TTY or NO_COLOR is set)
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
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

# Choose HTTP downloader (curl preferred, wget fallback)
download_to_stdout() {
  local url="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL -H "Accept: application/vnd.github+json" -H "User-Agent: MirrorGram-Installer-Unix/1.0" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- --header="Accept: application/vnd.github+json" --header="User-Agent: MirrorGram-Installer-Unix/1.0" "$url"
  else
    err "Neither curl nor wget is installed. Please install curl and retry."
  fi
}

download_to_file() {
  local url="$1"
  local dest="$2"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL -H "User-Agent: MirrorGram-Installer-Unix/1.0" -o "$dest" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$dest" --header="User-Agent: MirrorGram-Installer-Unix/1.0" "$url"
  else
    err "Neither curl nor wget is installed. Please install curl and retry."
  fi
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

RELEASE_JSON="$(download_to_stdout "$RELEASE_API_URL")"
TAG_NAME="$(printf '%s' "$RELEASE_JSON" | grep -oE '"tag_name"[[:space:]]*:[[:space:]]*"[^"]+"' | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/')"
[ -n "$TAG_NAME" ] || err "Could not parse latest release tag from GitHub Releases API."

BINARY_URL="$(printf '%s' "$RELEASE_JSON" | grep -oE "\"browser_download_url\"[[:space:]]*:[[:space:]]*\"[^\"]*/${ASSET_NAME}\"" | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/')"
[ -n "$BINARY_URL" ] || err "Release ${TAG_NAME} does not contain asset '${ASSET_NAME}'."

SUMS_URL="$(printf '%s' "$RELEASE_JSON" | grep -oE '"browser_download_url"[[:space:]]*:[[:space:]]*"[^"]*/SHA256SUMS\.txt"' | head -n 1 | sed -E 's/.*"([^"]+)"$/\1/' || true)"

TMP_BIN="${TMP_DIR}/${ASSET_NAME}"
info "Downloading ${ASSET_NAME} (${TAG_NAME})..."
download_to_file "$BINARY_URL" "$TMP_BIN"
[ -s "$TMP_BIN" ] || err "Downloaded binary '${ASSET_NAME}' is empty."

# Verify SHA-256 checksum against SHA256SUMS.txt
if [ -n "$SUMS_URL" ]; then
  TMP_SUMS="${TMP_DIR}/SHA256SUMS.txt"
  download_to_file "$SUMS_URL" "$TMP_SUMS"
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
