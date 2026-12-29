# MirrorGram CLI
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-hanzalabhoraniya-mirrorgram-d5a67095/badge.svg)](https://www.tensorblock.co/mcp/servers/github-hanzalabhoraniya-mirrorgram-d5a67095)


**The fastest multi-account CLI for Telegram backup, protected-channel relay, live mirroring, and parallel media downloads.**

MirrorGram compiles into a single zero-dependency executable for **Windows, Linux, macOS, and Android Termux**—no Python, no Node.js, and no Administrator permissions required. Run `mirrorgram` with no arguments for a guided arrow-key menu, or script it cleanly with `--json`, `--dry-run`, `-y/--yes`, and portable `mirrorgram.conf` files.

**Website & Plain-English Guide:** [mirrorgram.vercel.app](https://mirrorgram.vercel.app) · [Setup Guide (`/docs`)](https://mirrorgram.vercel.app/docs) · [Telegram Community](https://t.me/timepass37)

---

## Two Ways to Use MirrorGram

Running `mirrorgram` with no arguments opens a **two-door launcher** so you can pick whichever style fits the moment:

1. **Manual Mode (Arrow Keys & Flags)** — Works 100% offline with zero AI key required. Browse domains (`auth`, `channel`, `backup`, `download`, `catalog`, `rebrand`, `export`, `watch`, `group`, `broadcast`, `inbox`, `clean`, `schedule`, `away`, `ai`, `launch`, `audit`, `update`) or run flags directly in scripts.
2. **AI Assistant Mode (Plain English via Gemini)** — Run `mirrorgram do "Download videos from Physics Vault into ./lectures"` (or pick Door 1 inside `mirrorgram`). MirrorGram uses a **2-stage Action Registry** powered by your own Gemini API key to inspect real state, ask clarifying questions, show the exact equivalent CLI command, and execute only typed internal handlers—never arbitrary shell commands.

| Safety Tier | Examples | AI Assistant Behavior |
| --- | --- | --- |
| **Read-Only** (auto) | `inbox.unread`, `msg.read`, `msg.search`, `channel.list`, `channel.permissions`, `account.list`, `member.list`, `chat.resolve`, `download.search_videos`, `download.preflight`, `fs.inspect_folder`, `launch.check`, `ai.status`, `audit.logs`, `audit.db_verify`, `update.check`, `rebrand.preview`, `schedule.list`, `group.list` | Auto-runs with zero prompts (up to 4 per turn) |
| **Standard Actions** (1 confirm) | `download.range`, `download.filtered`, `backup.run`, `backup.sync`, `catalog.pdf`, `catalog.list_channel`, `export.chat`, `watch.start`, `inbox.mark_read`, `inbox.mute`, `channel.repair`, `away.start`, `schedule.add`, `note.add` | Pre-flight summary card + exact CLI equivalent + single confirmation (or `-y` / `--dry-run`) |
| **Destructive / Bulk Actions** (preview + confirm) | `clean.my_messages`, `clean.service`, `clean.deleted_accounts`, `broadcast.run`, `msg.delete`, `chat.leave` | Always runs a mandatory `--dry-run` preview first; ignores `-y/--yes` in AI mode and requires explicit interactive confirmation |
| **Credential Handoffs** (Never AI) | `auth.login`, `auth.vault`, `auth.logout`, `ai.setup`, `api_hash`, `StringSession`, OTP/2FA, `AIza...` keys | Never sent to Gemini—hands off cleanly to the masked local terminal command |

---

## 5-Second Install (No Node.js or Admin Required)

**Windows (PowerShell — no UAC prompt):**

```powershell
irm https://mirrorgram.vercel.app/w | iex
```

Prefer inspecting first or avoiding PowerShell? Review [`/install.ps1`](https://mirrorgram.vercel.app/install.ps1) before running, or grab [`mirrorgram-windows-x64.exe`](https://github.com/HanzalaBhoraniya/MirrorGram/releases/latest/download/mirrorgram-windows-x64.exe) directly (double-clicking adds it to User `PATH`).

**Linux, macOS & Android Termux (Bash):**

```bash
curl -fsSL https://mirrorgram.vercel.app/i | bash
```

Both installers fetch the latest matching binary from GitHub Releases, verify its SHA-256 checksum against `SHA256SUMS.txt`, add `mirrorgram` to your User `PATH`, and confirm the installed version.

> **Privacy:** After a successful install, the installer sends one anonymous ping with OS, architecture, and version only (no IP, no user ID, no Telegram data).  
> Opt out anytime by setting `DO_NOT_TRACK=1` or `MIRRORGRAM_NO_TELEMETRY=1`.

Keep standalone binaries up to date anytime with a single command:

```bash
mirrorgram -u            # Verify SHA-256 & atomically self-update in-place (also -U / --update)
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
# Interactive video range + folder picker (works with no AI key)
mirrorgram download --pick

# Direct range download using t.me links or IDs into a chosen folder
mirrorgram download --from https://t.me/c/123456789/10 --to https://t.me/c/123456789/35 --dir ./lectures --types video
```

---

## Complete 19-Domain Command Reference

| Domain | Key Subcommands | What It Does |
| --- | --- | --- |
| `auth` | `login`, `status`, `logout`, `vault` | Multi-account Telegram OTP/2FA login, live session health checks, and AES-256-GCM master-password encryption (`auth vault --encrypt`) |
| `channel` | `list`, `import`, `create`, `permissions`, `repair` | Fuzzy channel registry, auto-creating backup channels with Co-Admin promotion, and full Account × Channel permission checks |
| `backup` | `run`, `sync`, `audit` | Resumable adaptive forwarding, automatic `noforwards` protected relay bridge, `--topic` Forum Topic routing, and cursor verification |
| `download` | `download`, `download run` | High-speed local media downloads with 1 MiB parallel DC workers (`--threads 1..8`), interactive `--pick` video-range + folder picker, `--from`/`--to`/`--dir`, swarming (`--accounts all`), templates, and smart filters |
| `catalog` | `pdf`, `list-channel` | Generate A4 Pure Photo Books, Annotated Catalog PDFs, and synced visual Image List Channels |
| `rebrand` | `config`, `toggle`, `preview` | Entity-safe HTML caption rewriting (`rebrand_rules.json`), handle/link replacement, custom footers, and JPEG video cover overrides |
| `export` | `export`, `export run`, `export members` | Export full chat history and member lists to `json`, `ndjson`, `md`, or a self-contained dark-mode `html` viewer with media & SHA-256 fingerprints |
| `watch` | `watch`, `watch start` | Real-time live mirror daemon (`NewMessage` + reconnect resilience) with filters, `--ai-filter`, `--translate`, `--ai-rename`, caption rebranding, and `--topic` |
| `group` | `create`, `add`, `list`, `show`, `remove` | Create reusable recipient contact groups from Telegram DM dialogs (`--from-dialogs`, `--mutual`) or `--users` lists |
| `broadcast` | `broadcast`, `run`, `history` | Paced, spintax-enabled DM broadcaster with `{first_name}` personalization, multi-group deduplication, `--resume`, and `PEER_FLOOD` protection |
| `inbox` | `unread`, `mark-read` (`read`), `mute` | Triage unread chats (`--interactive`), bulk mark read (`channels.readHistory` / `messages.readHistory`), and mute/unmute inactive dialogs |
| `clean` | `my-messages`, `service`, `deleted-accounts` | Safely delete self-authored messages (`--before`, `--match`), remove join/pin service notices, and purge dead-account DMs |
| `schedule` | `add`, `list`, `remove`, `note` (+ `mirrorgram note`) | Queue native server-side scheduled messages (`--at +2h`, `YYYY-MM-DD HH:mm`) and push quick notes/files straight to Saved Messages (`me`) |
| `away` | `away`, `away start` | Cooldown-protected incoming DM auto-responder with `{first_name}`/spintax, `--until`, `--contacts-only`, and bot/`777000` guards |
| `ai` | `setup`, `model`, `status`, `transcribe`, `digest`, `index`, `ask` | Optional Gemini AI workflows: masked key setup, live model picker, status checks, audio transcription, unread digests, and FTS5 cited Q&A |
| `agent` | `agent`, `do` | BYOK Smart Employee Mode — inspects real state via read-only tools, asks clarifying questions, confirms an exact plan, and runs MirrorGram safely |
| `mcp` | `mcp`, `mcp serve` | Stdio JSON-RPC 2.0 MCP server for Claude Desktop, Cursor, and Codex (read/draft tools default; `--allow-send` opt-in) |
| `launch` | `check` | Pre-post group readiness check inspecting slowmode, hidden members, default member permissions, rule keywords, and moderation bots |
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

### Daily Quality-of-Life Tools (`inbox`, `clean`, `schedule`, `note`, `away`)

```bash
# Triage unread DMs interactively, bulk mark channels/bots read, or mute inactive chats
mirrorgram inbox unread --type dm --interactive
mirrorgram inbox mark-read --channels --bots --dry-run
mirrorgram inbox mute --inactive 30d -y

# Preview and safely clean self-authored messages, service notices, or dead DMs
mirrorgram clean my-messages -c @alice --before 2026-06-01 --match "temp|draft" --dry-run
mirrorgram clean service -c "My Group" --limit 500
mirrorgram clean deleted-accounts --remove-from-groups

# Server-side scheduled messages (delivers even when PC is off) + quick Saved Messages notes
mirrorgram schedule add -t @alice --at "+2h" -m "Checking back in!"
mirrorgram schedule add -t "VIP Buyers" --at "2026-12-20 09:00" -m "Hey {first_name}, launch is live!"
mirrorgram schedule list -t me --json
mirrorgram schedule remove -t me --id 42,43
mirrorgram note "Server backup verified"
echo "Quick stdin note" | mirrorgram note --file ./report.pdf

# Cooldown-protected Away Auto-Responder (private DMs only; skips bots, 777000, groups)
mirrorgram away -m "{Hi|Hello} {first_name}, OOO right now — back soon!" --cooldown 12 --until 4h --contacts-only
```

### Optional Gemini AI Workflows, Stdio MCP & Group Preflight (`ai`, `watch`, `mcp`, `launch`)

Everything AI-related in MirrorGram is strictly optional and powered by a single **Google Gemini API key** (from `tele_manager.db`, `mirrorgram.conf`, or `GEMINI_API_KEY`). Non-AI commands work completely unchanged when no key is saved:
- **Live model selection & Auto failover:** `mirrorgram ai setup` defaults to **★ Auto mode**, caching the text-only `generateContent` model list for 12 hours, probing ranked free-tier models until the first live responder, and automatically failing over on timeouts, `429` rate limits, `5xx` outages, or `404` deprecations with smart SQLite cooldown tracking. Manual pinning (`mirrorgram ai model --set <id>`) remains fully supported.
- **Built-in token saver:** Greetings, credential handoffs, and simple read-only one-liners (`list channels`, `unread`, `ai status`, `show logs`, `verify db`) run locally with **0 tokens**. Requests use minimal thinking mode safely (never sending `thinkingBudget` or sampling params to Gemini 4 models), compact prompts/tool payloads, a 4-turn history window, and record daily token usage visible in `mirrorgram ai status`.
- **Privacy overview:** Google AI Studio free-tier prompts outside the EU/UK/EEA may be used by Google to improve its products under Google's API terms. Keys stored via `mirrorgram ai setup` are encrypted at rest (`enc:v1:` when vault is active, `mgenc:v1:` otherwise) and redacted (`AIza...` and `AQ....`) from logs, failover notes, and JSON output.

```bash
# 1. Connect your Gemini API key (defaults to Auto mode + live failover)
mirrorgram ai setup

# Or script setup non-interactively
mirrorgram ai setup --api-key "AIza..." --model gemini-2.5-flash

# 2. Switch modes/models, refresh cache, or reset cooldown health (reuses saved key)
mirrorgram ai model
mirrorgram ai model --auto
mirrorgram ai model --list --json
mirrorgram ai model --refresh
mirrorgram ai model --reset-health
mirrorgram ai model --set gemini-2.5-flash
mirrorgram ai status
mirrorgram ai status --cached

# 3. Voice & video-note transcription via Gemini multimodal API (cached locally; 15 MB inline cap)
mirrorgram ai transcribe -s "Team Chat" --limit 5 --format srt --save-to-notes

# 4. Unread / channel digest (--since 24h) + token estimate dry-run
mirrorgram ai digest --since 24h --dry-run
mirrorgram ai digest -s "AI Research" --since 7d --to-saved

# 5. Local FTS5 archive indexing & cited Q&A
mirrorgram ai index -s "Engineering Feed" --limit 500
mirrorgram ai ask -s "Engineering Feed" "What did we decide on database migrations?"

# 5. Smart AI Watch upgrades (criteria filter, URL-safe translation & readable filenames)
mirrorgram watch -s "News Feed" -d "Spanish Digest" \
  --ai-filter "Only release announcements or security advisories" \
  --ai-fail-mode skip --translate Spanish --ai-rename

# 6. Pre-post group rule, slowmode & moderation-bot check
mirrorgram launch check -c @some_community_group --json

# 7. BYOK Smart Employee Mode (inspects real state, asks clarifying questions, confirms plan)
mirrorgram do "download videos from Course Vault from #10 to #35 into ./lectures"
mirrorgram agent --dry-run "download videos from Course Vault into ./lectures"
```

**Connect Claude Desktop / Cursor / Codex via Stdio MCP (`mirrorgram mcp`):**
Read-only and local draft tools (`list_channels`, `list_unread`, `search_messages`, `get_recent_messages`, `get_transcript`, `draft_reply`, `ai_digest`) are exposed by default; `send_message` is only enabled if you add `"--allow-send"` to `args`.

```json
{
  "mcpServers": {
    "mirrorgram": {
      "command": "mirrorgram",
      "args": ["mcp"]
    }
  }
}
```

### Global Flags (Available on Every Command)
- `--dry-run` — Simulate operations without mutating Telegram or SQLite.
- `--json` — Emit clean structured JSON to `stdout` and route logs/progress to `stderr`.
- `-y, --yes` — Skip interactive confirmation prompts for scripts and cron jobs.
- `--no-color` — Disable ANSI colors (also auto-disabled when not a TTY or `NO_COLOR` is set).
- `--no-anim` — Disable spinners, live redraw animations, and pulsing bars (also via `MIRRORGRAM_NO_ANIM=1`).
- `--config <path>` / `--ignore-config` — Load or bypass `mirrorgram.conf`.
- `-U, --update` — Check GitHub Releases and self-update the standalone binary in-place.

### Terminal Ergonomics & Diagnostics

- `mirrorgram doctor [--json] [--online]` — Run a fast offline-safe check covering runtime/platform, SQLite integrity, Telegram sessions & encrypted vault, Gemini AI model pool & cooldowns, terminal capabilities, and free disk space (pass `--online` to probe GitHub Releases).
- **AI Assistant Shortcuts & Commands (`mirrorgram do` / `agent`):**
  - `@` — Autocomplete saved channels from local SQLite (0 tokens).
  - `Tab` — Complete `/command`, `@channel`, local folder paths (`./`, `../`, `~/`, `C:\`), or ghost suggestions.
  - `Shift+Enter` (supported desktop terminals), `Ctrl+J`, or `\` + `Enter` — Insert a literal newline; multi-line bracketed pastes collapse into `[Pasted N lines]`.
  - `Ctrl+O` — Expand or collapse long output blocks (> 15 lines).
  - `c` / `/copy` — Copy the equivalent CLI command (`OSC 52` + native non-blocking clipboard fallback).
  - `/theme [auto|dark|light|high-contrast]` — Switch and persist terminal theme preference.
  - `/compact` — Toggle compact spacing for Termux portrait or small panes.
  - `/clear-history` (or `--no-history`) — Clear or disable cross-session redacted prompt history.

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

---

## License

Copyright (c) 2026 Hanzala Bhoraniya

MirrorGram's source code is licensed under the GNU General Public License v3.0. See [LICENSE](LICENSE) for the full license text.

*Trademarks & branding:* The GPL-3.0 license applies to the source code only. It does not grant trademark or branding rights to the "MirrorGram" name or logos in `branding/`.
