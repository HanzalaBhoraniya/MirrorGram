# MirrorGram CLI

**MirrorGram** is a fast, zero-bloat, standalone TypeScript CLI for Telegram archiving, real-time live mirroring, `noforwards` protected-channel relaying, parallel multi-account media downloading, caption rebranding, catalog publishing, and offline chat/member exports.

Inspired by `yt-dlp`'s single-binary workflow and built on top of MirrorGram's GramJS & SQLite (`tele_manager.db`) engine, it works both as an **interactive arrow-key launcher** (run `mirrorgram` with no arguments) and as a **scriptable CLI** with `--json`, `--dry-run`, `-y/--yes`, and portable `mirrorgram.conf` support.

---

## Quick 1-Line Install (No Node.js or Admin Required)

**Windows (PowerShell — no UAC prompt):**

```powershell
irm https://mirrorgram.vercel.app/install.ps1 | iex
```

**Linux, macOS & Android Termux (Bash):**

```bash
curl -fsSL https://mirrorgram.vercel.app/install.sh | bash
```

*(Direct GitHub raw mirror: `irm https://raw.githubusercontent.com/HanzalaBhoraniya/MirrorGram/main/landing/install.ps1 | iex` or `curl -fsSL https://raw.githubusercontent.com/HanzalaBhoraniya/MirrorGram/main/landing/install.sh | bash`.)*

Both installers automatically download the matching platform binary from GitHub Releases, verify its SHA-256 checksum against `SHA256SUMS.txt`, add `mirrorgram` to your user `PATH`, and verify the installed version.

---

## Manual Installation & Self-Update

### Option 1: Standalone Prebuilt Binary (No Node.js Required)

Download the latest binary for your platform from [GitHub Releases](https://github.com/HanzalaBhoraniya/MirrorGram/releases/latest) and verify its checksum against `SHA256SUMS.txt` (on Windows, double-clicking the downloaded `.exe` also offers one-click installation into your User `PATH`):

| Platform | Binary Asset |
| --- | --- |
| Windows (x64) | `mirrorgram-windows-x64.exe` |
| Linux (x64) | `mirrorgram-linux-x64` |
| macOS (Apple Silicon / ARM64) | `mirrorgram-macos-arm64` |
| Android Termux / Linux (ARM64) | `mirrorgram-android-arm64` |

Keep standalone binaries up to date in-place at any time (the interactive launcher also checks every 24 hours without slowing down startup):

```bash
mirrorgram -U            # Download, SHA-256 verify, and atomically self-update
mirrorgram update --check
```

### Option 2: Run from Source / npm (Node.js `>= 22.13.0`)

```bash
git clone https://github.com/HanzalaBhoraniya/MirrorGram.git
cd MirrorGram
npm install
npx mirrorgram --help
```

---

## All 9 Command Domains (`ready`)

| Domain | Status | Key Subcommands & Purpose |
| --- | --- | --- |
| `auth` | `ready` | `login`, `status`, `logout`, `vault` — Multi-account Telegram OTP/2FA login, health probes, and AES-256-GCM password vault |
| `channel` | `ready` | `list`, `import`, `create`, `permissions`, `repair` — Fuzzy channel registry, auto-creation with Co-Admin promotion, and permission matrix |
| `backup` | `ready` | `run`, `sync`, `audit` — Adaptive native forwarding, `noforwards` protected relay bridge, `--topic` Forum Topic routing, and cursor verification |
| `download` | `ready` | `download`, `download run` — Parallel 1 MiB DC worker downloads (`--threads 1..8`), opt-in multi-account swarming (`--accounts all`), `yt-dlp`-style templates, and smart filters |
| `catalog` | `ready` | `pdf`, `list-channel` — Generate A4 Pure Photo Books, Annotated Catalog PDFs, and synced Image List Channels |
| `rebrand` | `ready` | `config`, `toggle`, `preview` — Entity-safe HTML caption rewriting (`rebrand_rules.json`), link stripping, custom footers, and JPEG video covers |
| `export` | `ready` | `export`, `export run`, `export members` — Export chats & members to `json`, `ndjson`, `md`, or a self-contained dark-mode `html` viewer with search, filters, media, and SHA-256 fingerprints |
| `watch` | `ready` | `watch`, `watch start` — Real-time live mirror daemon (`NewMessage` + reconnect resilience) with filters, rebranding, `--topic`, and clean `SIGINT`/`SIGTERM` shutdown |
| `audit` | `ready` | `db`, `logs` — SQLite `PRAGMA integrity_check`, safety snapshots (`db_backups/`), `REINDEX + VACUUM` recovery, and redacted diagnostic logs |

---

## Hybrid Usage: Interactive Launcher vs. Scriptable Flags

### Interactive Launcher (Zero Arguments)

```bash
mirrorgram
```

Launches a guided `@clack/prompts` arrow-key menu covering all 9 domains, interactive channel pickers, media type filters, and safe confirmations.

### Scriptable Automation Examples

```bash
# 1. Authenticate one or more Telegram accounts & check health
mirrorgram auth login
mirrorgram auth status --json

# 2. Encrypt saved Telegram API hashes & sessions with a master password
MIRRORGRAM_MASTER_KEY="your-strong-passphrase" mirrorgram auth vault --encrypt

# 3. Backup a channel (or direct t.me link) into a specific Forum Topic with smart filters
mirrorgram backup run -s "Source Title" -d "Backup Dest" --topic 42 --types video,doc --rebrand
mirrorgram backup run -u https://t.me/mychannel/100 --range 100-250 -d "Backup Dest" --dry-run --json

# 4. Run the real-time live mirror daemon with caption rebranding & Forum Topic routing
mirrorgram watch -s "Source Title" -d "Backup Dest" --topic 42 --rebrand --sync-list --types photo,video

# 5. High-speed local media download with parallel DC workers, multi-account swarm & yt-dlp template
mirrorgram download -s "Source Title" --types video,doc --min-size 10MB --threads 6 --accounts all \
  -o "./Downloads/%(channel)s/%(date)s_%(id)s_%(filename)s.%(ext)s" \
  --download-archive ./downloaded.txt

# 6. Export a full offline dark-mode HTML viewer with media & member directory
mirrorgram export -s "Source Title" --format html --with-media --members -o "./Exports/%(channel)s"
mirrorgram export members -s "Community Group" --format md
```

### Global Flags (Inherited by Every Command)

- `--dry-run` — Simulate operations without mutating Telegram or SQLite.
- `--json` — Emit clean structured JSON to `stdout` and route all logs/progress to `stderr`.
- `-y, --yes` — Skip interactive confirmation prompts for cron jobs and CI scripts.
- `--no-color` — Disable ANSI colors (also auto-disabled when `stdout` is not a TTY or `NO_COLOR` is set).
- `-c, --config <path>` / `--ignore-config` — Load or bypass `mirrorgram.conf`.
- `-U, --update` — Check GitHub Releases and self-update the binary in-place.

---

## Portable Configuration (`mirrorgram.conf`)

MirrorGram automatically loads `yt-dlp`-style `key=value` config files in precedence order (unless `--ignore-config` is passed):

1. `--config <path>` CLI flag
2. `MIRRORGRAM_CONFIG` environment variable
3. `./mirrorgram.conf` (portable config next to the binary / working directory)
4. `%APPDATA%\mirrorgram\config.txt` (Windows) or `~/.config/mirrorgram/config` (Linux/macOS/Termux)

Example `mirrorgram.conf`:

```ini
# MirrorGram portable config
data_dir=./TelegramBackup
threads=4
output=./Downloads/%(channel)s/%(date)s_%(id)s.%(ext)s
```

Key environment variables:

- `TELEGRAM_STUDIO_DATA_DIR` — Override workspace directory for `tele_manager.db`, backups, PDFs, thumbnails, and logs.
- `MIRRORGRAM_MASTER_KEY` — Passphrase used to unlock/encrypt/decrypt `enc:v1:` rows via `mirrorgram auth vault`.
- `MIRRORGRAM_DATA_KEY` — Optional base64-encoded 32-byte key for automatic local at-rest encryption (`mgenc:v1:`).

---

## Multi-Account `noforwards` Protected Relay Setup

When mirroring channels with Telegram's **Restrict Saving Content (`noforwards`)** enabled:

1. Sign in with **2 or more Telegram accounts** using `mirrorgram auth login`.
2. Ensure all accounts are joined to the source channel and promoted as **Co-Admins** in the destination channel (`mirrorgram channel create` automates this, and `mirrorgram channel permissions` verifies the full Account × Channel matrix).
3. Run `mirrorgram backup run` or `mirrorgram watch`: MirrorGram uses adaptive native forwarding wherever allowed and automatically switches to the resumable producer/consumer relay bridge with multi-account `FloodWait` failover whenever a protected message is encountered.

---

## Development & Verification

```bash
npm run build    # TypeScript type-check (tsc --noEmit)
npm run lint     # Lint check
npm test         # Run full unit & CLI integration test suite
```

> **Legacy GUI Wrappers:** Previous Electron desktop, Android APK, and React web dashboard wrappers are archived on the `archive/gui-wrappers` branch.
