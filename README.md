# MirrorGram CLI

**The fastest multi-account CLI for Telegram backup, protected-channel relay, live mirroring, and parallel media downloads.**

MirrorGram compiles into a single zero-dependency executable for **Windows, Linux, macOS, and Android Termux**—no Python, no Node.js, and no Administrator permissions required. Run `mirrorgram` with no arguments for a guided arrow-key menu, or script it cleanly with `--json`, `--dry-run`, `-y/--yes`, and portable `mirrorgram.conf` files.

**Website & Plain-English Guide:** [mirrorgram.vercel.app](https://mirrorgram.vercel.app) · [Setup Guide (`/docs`)](https://mirrorgram.vercel.app/docs) · [Telegram Community](https://t.me/timepass37)

---

## 5-Second Install (No Node.js or Admin Required)

**Windows (PowerShell — no UAC prompt):**

```powershell
irm mirrorgram.vercel.app/w | iex
```

**Linux, macOS & Android Termux (Bash):**

```bash
curl -sL mirrorgram.vercel.app/i | bash
```

Both installers fetch the latest matching binary from GitHub Releases, verify its SHA-256 checksum against `SHA256SUMS.txt`, add `mirrorgram` to your User `PATH`, and confirm the installed version.

Keep standalone binaries up to date anytime with a single command:

```bash
mirrorgram -U            # Verify SHA-256 & atomically self-update in-place
mirrorgram update --check
```

---

## 4-Step Plain-English Quickstart

### Step 1: Get your free Telegram API keys
1. Open [my.telegram.org](https://my.telegram.org) in your browser and sign in with your Telegram phone number.
2. Click **API development tools**, enter any short app title and short name, and click **Create application**.
3. Copy your numeric **`api_id`** and 32-character **`api_hash`**. *(These stay strictly on your device.)*

### Step 2: Sign in to your Telegram account(s)
```bash
mirrorgram auth login
```
Enter your `api_id`, `api_hash`, phone number, login OTP code, and optional 2FA password. Run `mirrorgram auth login` again to add a second account for multi-account `noforwards` failover and parallel swarm downloads.

### Step 3: Import your channels (skip typing `-100...` IDs)
```bash
mirrorgram channel import
```
Select your source and backup channels from a searchable list. After importing, you can reference any channel by fuzzy title (for example `-s "AI Notes"` instead of `-1001928374650`).

### Step 4: Run your first backup or download
```bash
# Launch the guided interactive menu (arrow keys, no flags to memorize)
mirrorgram

# Or run directly from the terminal:
mirrorgram backup run -s "Source Channel" -d "My Backup" --rebrand
mirrorgram download -s "Source Channel" --types video,doc --min-size 10MB --threads 6
```

---

## Complete 11-Domain Command Reference

| Domain | Key Subcommands | What It Does |
| --- | --- | --- |
| `auth` | `login`, `status`, `logout`, `vault` | Multi-account Telegram OTP/2FA login, live session health checks, and AES-256-GCM master-password encryption (`auth vault --encrypt`) |
| `channel` | `list`, `import`, `create`, `permissions`, `repair` | Fuzzy channel registry, auto-creating backup channels with Co-Admin promotion, and full Account × Channel permission checks |
| `backup` | `run`, `sync`, `audit` | Resumable adaptive forwarding, automatic `noforwards` protected relay bridge, `--topic` Forum Topic routing, and cursor verification |
| `download` | `download`, `download run` | High-speed local media downloads with 1 MiB parallel DC workers (`--threads 1..8`), opt-in multi-account swarming (`--accounts all`), `yt-dlp`-style output templates, and smart filters |
| `catalog` | `pdf`, `list-channel` | Generate A4 Pure Photo Books, Annotated Catalog PDFs, and synced visual Image List Channels |
| `rebrand` | `config`, `toggle`, `preview` | Entity-safe HTML caption rewriting (`rebrand_rules.json`), handle/link replacement, custom footers, and JPEG video cover overrides |
| `export` | `export`, `export run`, `export members` | Export full chat history and member lists to `json`, `ndjson`, `md`, or a self-contained dark-mode `html` viewer with media & SHA-256 fingerprints |
| `watch` | `watch`, `watch start` | Real-time live mirror daemon (`NewMessage` + reconnect resilience) with filters, caption rebranding, `--topic`, and clean `Ctrl+C` shutdown |
| `group` | `create`, `add`, `list`, `show`, `remove` | Create reusable recipient contact groups from Telegram DM dialogs (`--from-dialogs`, `--mutual`) or `--users` lists |
| `broadcast` | `broadcast`, `run`, `history` | Paced, spintax-enabled DM broadcaster with `{first_name}` personalization, multi-group deduplication, `--resume`, and `PEER_FLOOD` protection |
| `audit` | `db`, `logs` | SQLite `PRAGMA integrity_check`, safety snapshots (`db_backups/`), `REINDEX + VACUUM` repair, and secret-redacted diagnostic logs |

### Contact Groups & Safe DM Broadcast (`group` + `broadcast`)

```bash
# 1. Create a group and pick contacts interactively from your private Telegram DM dialogs
mirrorgram group create "VIP Buyers" -d "Early access supporters"
mirrorgram group add "VIP Buyers" --from-dialogs --mutual

# 2. Preview deduplicated recipients, rendered spintax, and estimated pacing time (--dry-run)
mirrorgram broadcast run -g "VIP Buyers,Beta Testers" \
  -m "{Hi|Hello|Hey} {first_name}, {check out|take a look at} our v1.1 release!" \
  --dry-run --json

# 3. Run live paced campaign (35–75s random delay by default) & resume if paused
mirrorgram broadcast run -g "VIP Buyers,Beta Testers" --message-file ./promo.txt --skip-replied
mirrorgram broadcast run --resume 1
mirrorgram broadcast history --id 1
```

**Spintax & Personalization Variables:**
- `{Option A|Option B|Option C}` (supports nested `{Hi|Hey {there|friend}}`) randomizes phrasing per recipient.
- `{first_name}` (falls back cleanly to `"there"`), `{last_name}`, `{full_name}`, and `{username}` personalize every message.

**Built-In `PEER_FLOOD` Safety Guardrails:**
- Automatically deduplicates overlapping recipients across multiple `--group` lists so no contact receives duplicate DMs.
- Paces outgoing DMs with randomized delays (`--min-delay 35`, `--max-delay 75` seconds), optional `--limit <n>`, and `--skip-replied` filtering.
- Skips `USER_PRIVACY_RESTRICTED` and `INPUT_USER_DEACTIVATED` recipients gracefully; waits out short `FloodWaitError` cooldowns (<= 120s + 5s buffer); and **immediately halts** on `PEER_FLOOD` or `FloodWait` > 120s (`paused_peer_flood`), advising you to check `@SpamBot` before running `--resume <campaign_id>`.

### Global Flags (Available on Every Command)
- `--dry-run` — Simulate operations without mutating Telegram or SQLite.
- `--json` — Emit clean structured JSON to `stdout` and route logs/progress to `stderr`.
- `-y, --yes` — Skip interactive confirmation prompts for scripts and cron jobs.
- `--no-color` — Disable ANSI colors (also auto-disabled when not a TTY or `NO_COLOR` is set).
- `-c, --config <path>` / `--ignore-config` — Load or bypass `mirrorgram.conf`.
- `-U, --update` — Check GitHub Releases and self-update the standalone binary in-place.

---

## Direct Binary Downloads (GitHub Releases)

Prefer downloading manually instead of using the 1-line installer? Grab the compiled binary for your platform and verify it against [`SHA256SUMS.txt`](https://github.com/HanzalaBhoraniya/MirrorGram/releases/latest/download/SHA256SUMS.txt):

| Platform | Architecture | Direct Download |
| --- | --- | --- |
| Windows | x64 (runs on ARM64 via emulation) | [`mirrorgram-windows-x64.exe`](https://github.com/HanzalaBhoraniya/MirrorGram/releases/latest/download/mirrorgram-windows-x64.exe) |
| Linux | x64 | [`mirrorgram-linux-x64`](https://github.com/HanzalaBhoraniya/MirrorGram/releases/latest/download/mirrorgram-linux-x64) |
| macOS | Apple Silicon (ARM64) | [`mirrorgram-macos-arm64`](https://github.com/HanzalaBhoraniya/MirrorGram/releases/latest/download/mirrorgram-macos-arm64) |
| Android Termux / Linux | ARM64 | [`mirrorgram-android-arm64`](https://github.com/HanzalaBhoraniya/MirrorGram/releases/latest/download/mirrorgram-android-arm64) |

*(On Windows, double-clicking `mirrorgram-windows-x64.exe` also offers one-click installation into `%LOCALAPPDATA%\MirrorGram\bin` and your User `PATH`.)*

---

## Security & Session Safety

- **100% Local-Only Storage:** Your Telegram sessions, channel cursors, transfer history, and rules live strictly on your machine inside `tele_manager.db` (SQLite) and `Resources/rebrand_rules.json`—never sent to any third-party server.
- **Encrypted Credential Vault (`auth vault`):** Protect stored `api_hash` and `session_string` credentials with an optional user master password using **AES-256-GCM + scrypt** (`MIRRORGRAM_MASTER_KEY="your-passphrase" mirrorgram auth vault --encrypt`), layered on top of automatic local at-rest encryption (`mgenc:v1:`).
- **Secret-Redacted Diagnostic Logs:** `backup.log` and `mirrorgram audit logs` automatically mask phone numbers and redact API hashes, session strings, login codes, and passwords.
- **Portable Configuration (`mirrorgram.conf`):** MirrorGram reads `./mirrorgram.conf` next to your workspace first, falling back to `%APPDATA%\mirrorgram\config.txt` (Windows) or `~/.config/mirrorgram/config` (Linux/macOS/Termux).

---

## Run from Source & Development

```bash
git clone https://github.com/HanzalaBhoraniya/MirrorGram.git
cd MirrorGram
npm install
npm run build   # TypeScript type-check (tsc --noEmit)
npm test        # Full unit & CLI integration test suite
```

> **Disclaimer:** MirrorGram is an independent open-source utility and is not affiliated with Telegram Messenger Inc. Always respect channel copyrights and Telegram's Terms of Service.
