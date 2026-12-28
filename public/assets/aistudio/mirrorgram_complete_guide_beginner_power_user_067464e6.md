# How to use mirrorgram.

Written for your very first day in a terminal—with expandable flags, JSON schemas, config layering, and MCP guides for power users.

> **Verify note for repo integration:** Every chapter below matches the live `mirrorgram.vercel.app/docs` sidebar (`0`–`8`). Before publishing, cross-check any flag or subcommand marked with *(verify)* against `src/commands/` and `--help` output in the repository so zero outdated options ship on launch day.

---

## Step 0 · Terminal basics

**Goal:** Open a terminal window on your device and paste your first command without worrying about breaking anything.

A **terminal** is just a text window where you paste a command and press `Enter` instead of clicking buttons. It has different names depending on your device, and simply opening it cannot harm your computer or phone.

### OS Tabs (`Windows` | `macOS` | `Linux` | `Termux`)

**Windows (PowerShell)**
1. Press the `Win` key, type `PowerShell`, and press `Enter`. Pick regular **Windows PowerShell** (you do **not** need "Run as administrator").
2. Right-click inside the window (or press `Ctrl + V`) to paste a copied command, then press `Enter` to run it.
3. Ready indicator: a line ending in `>` (for example, `PS C:\Users\You>`).

**macOS (Terminal)**
1. Press `Cmd + Space` to open Spotlight, type `Terminal`, and press `Enter`.
2. Press `Cmd + V` to paste a copied command, then press `Enter` (Return) to run it.
3. Ready indicator: a line ending in `%` or `$`.

**Linux (Terminal)**
1. Press `Ctrl + Alt + T` (on most desktops like Ubuntu, Debian, Mint, Pop!_OS), or search your app menu for **Terminal**.
2. Press `Ctrl + Shift + V` to paste (plain `Ctrl + V` does not paste in most Linux terminals), then press `Enter`.
3. Ready indicator: a line ending in `$`.

**Android (Termux)**
1. Install Termux from **F-Droid** (`https://f-droid.org/packages/com.termux/`) or **GitHub Releases** (`https://github.com/termux/termux-app/releases`). Avoid the outdated Google Play Store version.
2. Long-press anywhere on the black screen, tap **Paste**, then tap `Enter`.
3. If Termux says `command not found: curl`, run `pkg update && pkg install curl` first.

### 5 completely normal things that surprise beginners

1. **Nothing runs until you press `Enter`.** Pasting only places text on the line.
2. **Passwords look completely invisible.** When mirrorgram asks for your Telegram 2FA or vault password, no dots or stars appear. Just type carefully and press `Enter`.
3. **Stop anything safely with `Ctrl + C`.** In a running transfer or listener, `Ctrl + C` aborts gracefully. Inside the AI Assistant chat, press `Ctrl + C` twice within 2 seconds to exit.
4. **Open a fresh window after installing.** Your computer only notices newly installed apps inside a newly opened terminal window.
5. **Wrap names containing spaces in quotes.** Write `"Course Vault"`, not `Course Vault`, so mirrorgram reads it as one channel name.

### ▸ Mini glossary (collapsible)

| Term | Plain-English meaning |
| --- | --- |
| **Command** | One line of text you paste and press `Enter` to run (like `mirrorgram`). |
| **Flag** | An optional switch starting with `-` or `--` (like `--dry-run`). |
| **Standalone binary** | One self-contained app file. No Python, Node.js, or FFmpeg required. |
| **PATH** | The list of folders your computer checks so typing `mirrorgram` works from anywhere. |
| **`--dry-run`** | Practice mode. Shows what mirrorgram *would* do without changing Telegram or your files. |
| **Fuzzy name** | Typing part of a channel title (like `"Physics"`) instead of a 14-digit `-100...` ID. |

:::power-user
### Power-user terminal notes
- **Windows Terminal** (`wt.exe`) is recommended over legacy `conhost.exe` for truecolor ANSI rendering, Unicode hairline glyphs, `Shift+Enter` multiline editing, `OSC 9;4` taskbar progress, and `OSC 52` clipboard copy.
- **Pipe detection:** mirrorgram inspects `process.stdout.isTTY` / `process.stdin.isTTY` and `TERM=dumb`. When piped or redirected, spinners/ANSI redraws automatically disable and progress switches to timestamped lines.
- **Termux long jobs:** Run `termux-wake-lock` before starting multi-GB downloads, `backup`, or `watch` so Android does not suspend the process when your screen turns off.
- **Portable workspace tip:** Put `mirrorgram` next to a `mirrorgram.conf` file inside a dedicated folder to keep separate accounts, DBs, and configs completely isolated.
:::

---

## Step 1 · Install & verify

**Goal:** Put the single `mirrorgram` executable on your device in under 30 seconds.

mirrorgram ships as one self-contained file for Windows, Linux, macOS, and Android Termux. You do **not** need Python, Node.js, npm, or FFmpeg—unlike `yt-dlp`, Telegram stores videos as complete `.mp4` files that mirrorgram transfers directly.

### OS Tabs (`Windows (1-line)` | `Windows (.exe)` | `macOS / Linux / Termux`)

**Windows — One-line installer (recommended, no Admin required)**
```powershell
irm https://mirrorgram.vercel.app/w | iex
```
Paste into PowerShell and press `Enter`. It downloads the latest Windows binary, verifies its SHA-256 checksum, installs into `%LOCALAPPDATA%\MirrorGram\bin`, and adds it to your User `PATH`. Close PowerShell and open a new window when finished.

- Prefer to read the script first? Open `https://mirrorgram.vercel.app/install.ps1`.
- *Ad blocker note:* Tools like uBlock Origin may flag copy buttons containing `irm ... | iex` (ClickFix protection). You can use the direct `.exe` tab, inspect `/install.ps1` first, or select and copy the line manually.

**Windows — Direct `.exe` download (no PowerShell required)**
1. Download `mirrorgram-windows-x64.exe` from GitHub Releases (`https://github.com/HanzalaBhoraniya/MirrorGram/releases/latest/download/mirrorgram-windows-x64.exe`).
2. Double-click it. MirrorGram detects it is not in `PATH` yet and offers one-keystroke installation into your User `PATH`.
3. If Windows shows *"Windows protected your PC"*, click **More info** -> **Run anyway**. This appears for most new open-source binaries without a paid code-signing certificate; every release includes `SHA256SUMS.txt` and public source code.

**macOS, Linux & Android Termux — One-line installer**
```bash
curl -fsSL https://mirrorgram.vercel.app/i | bash
```
Automatically picks `mirrorgram-linux-x64`, `mirrorgram-macos-arm64` (Apple Silicon M1–M4), or `mirrorgram-android-arm64` (Termux / Linux ARM64), verifies `SHA256SUMS.txt`, sets executable permissions, and updates `~/.bashrc` / `~/.zshrc` (or `$PREFIX/bin` on Termux).

- Prefer to inspect first? Open `https://mirrorgram.vercel.app/install.sh`.

### Verify the install
Open a **fresh** terminal window and run:
```bash
mirrorgram --version
```
If it prints a version number (like `1.0.x`), you are ready for Step 2. If it says *"not recognized"* or *"command not found"*, close and reopen your terminal, or jump to **Step 8 · Updates & fixes**.

:::power-user
### Inspect-first, checksums & direct binaries
**2-step inspect-first on Windows:**
```powershell
Invoke-WebRequest https://mirrorgram.vercel.app/install.ps1 -OutFile install.ps1
notepad install.ps1
.\install.ps1
```

**Manual binary + SHA-256 verification (Linux/macOS):**
```bash
curl -fsSLO https://github.com/HanzalaBhoraniya/MirrorGram/releases/latest/download/mirrorgram-linux-x64
curl -fsSLO https://github.com/HanzalaBhoraniya/MirrorGram/releases/latest/download/SHA256SUMS.txt
grep mirrorgram-linux-x64 SHA256SUMS.txt | sha256sum -c -
chmod +x mirrorgram-linux-x64
```
- **Windows ARM64:** Runs `mirrorgram-windows-x64.exe` under Windows x64 emulation.
- **macOS Gatekeeper (manual downloads):** Right-click -> **Open** (or `xattr -d com.apple.quarantine ./mirrorgram-macos-arm64`).
- **Source build / development:** Requires Node.js `>= 22.13.0` (`npm install`, `npm run build`, `npm test`, `npm run dev`).
:::

---

## Step 2 · Sign in safely

**Goal:** Connect your Telegram account once—and keep your login encrypted on your own device.

> **100% local privacy:** mirrorgram connects directly from your device to Telegram. Your phone number, OTP code, 2FA password, `api_hash`, and session tokens are saved only inside your local `tele_manager.db` file and are **never** sent to Gemini or any third-party server.

### Part A · Get your free Telegram API keys (one time ever)
Telegram requires every personal desktop tool to identify itself with an `api_id` and `api_hash`. You only create these **once**—mirrorgram saves and reuses them across all accounts you add.

1. Open `https://my.telegram.org` in your browser and enter your phone number with country code (for example `+919876543210` or `+15551234567`).
2. Look inside your **Telegram app** (chat named **Telegram** with a blue verified badge)—not SMS—for the login code.
3. Click **API development tools**.
4. Enter any simple letters for **App title** and **Short name** (no spaces/symbols), choose **Desktop**, and click **Create application**.
5. Copy **App api_id** (digits only) and **App api_hash** (long string of letters and numbers). Never share your `api_hash`.

*(Seeing a popup that just says `ERROR` on `my.telegram.org`? Turn off your VPN or ad blocker, try incognito, or open the site on mobile data.)*

### Part B · Log in (QR Code is fastest)
Run:
```bash
mirrorgram auth login
```
1. First login only: paste your `api_id` and `api_hash` (hidden dots as you type). mirrorgram saves them locally so future accounts skip this step.
2. Pick your sign-in method (default is **QR Code**):
   - **QR Code (fastest, ~5 seconds):** Open Telegram on your phone -> **Settings -> Devices -> Link Desktop Device** -> scan the QR code shown in your terminal. Enter your 2FA password only if enabled (typing looks invisible).
   - **Phone number + OTP:** Best for headless servers without a camera. Enter `+countrycode` phone -> 5-digit code from the Telegram app -> optional 2FA password.
   - **Import StringSession:** Paste an existing session string (masked input) to restore or migrate without an OTP.

Run `mirrorgram auth login` again anytime to add a 2nd or 3rd account—extra accounts act as automatic failover relays when Telegram slows one account down (`FloodWait`), and speed up parallel swarm downloads.

### Check health or lock your saved logins with a password
```bash
mirrorgram auth status
mirrorgram auth vault --encrypt
```
- `auth status` checks all saved accounts at once (`active`, `logged_out`, `unreachable`, and Premium status).
- `auth vault --encrypt` wraps stored `api_hash` and `session_string` values in **AES-256-GCM + scrypt** encryption using a master passphrase you choose.

:::power-user
### `auth` flags, credential priority & vault internals
**API credential resolution order (highest wins):**
1. CLI flags: `--api-id <id>`, `--api-hash <hash>`
2. Environment variables: `TG_API_ID`, `TG_API_HASH`
3. Portable/global config: `api_id` / `api_hash` in `mirrorgram.conf` (unless `--ignore-config`)
4. Saved credentials in `tele_manager.db`
5. Interactive prompt (only if none exist, or when `--new-api` is passed)

| Command / Flag | Description |
| --- | --- |
| `mirrorgram auth login --qr` | Launch raw MTProto QR login (`auth.exportLoginToken` / `ImportLoginToken`) directly *(verify)* |
| `mirrorgram auth login --phone <+num>` | Classic phone OTP + 2FA flow *(verify)* |
| `mirrorgram auth login --session-stdin` | Read `StringSession` from stdin (keeps token out of shell history) *(verify)* |
| `mirrorgram auth login --session <token>` | Pass `StringSession` directly *(verify)* |
| `mirrorgram auth login --new-api` | Replace saved `api_id` / `api_hash` *(verify)* |
| `mirrorgram auth status --json` | Concurrent health probe as JSON array |
| `mirrorgram auth logout [account]` | Remove a saved account from `tele_manager.db` |
| `MIRRORGRAM_MASTER_KEY="..." mirrorgram auth vault --encrypt` | Encrypt vault non-interactively (AES-256-GCM + scrypt, `enc:v1:`) |

- **At-rest key file warning:** Local encryption (`mgenc:v1:`) stores the random data key outside SQLite at `<data dir>/.mirrorgram-data-key` (override with `MIRRORGRAM_DATA_KEY` base64 32-byte key or `MIRRORGRAM_DATA_KEY_FILE`). **Back up `.mirrorgram-data-key` separately from database exports**—losing it makes stored sessions unrecoverable.
- **Public repo warning:** Never hardcode or publish your `api_id`/`api_hash` on GitHub; Telegram blocks shared IDs with `400 API_ID_PUBLISHED_FLOOD`.
- **QR token security:** QR tokens auto-refresh before expiry and are never written to `backup.log`.
:::

---

## Step 3 · Two ways to use

**Goal:** Choose between the guided arrow-key menu, plain-English AI Operator, or direct typed commands—all inside one app.

Type `mirrorgram` by itself and press `Enter`:
```bash
mirrorgram
```
mirrorgram opens a **two-door launcher**:
- **Manual Mode (Browse Commands):** Works 100% offline with **zero AI key**. Navigate domains with `↑` / `↓` and `Enter`, or skip menus completely by typing direct commands like `mirrorgram download ...`.
- **AI Assistant Mode (Plain English):** Tell mirrorgram what you want done in normal English (or run `mirrorgram do "your request"` directly). It inspects real state, asks a quick clarifying question if anything is unclear, shows the exact equivalent command, and runs only typed internal tools—never random shell scripts.

### Permission modes (`Ask` | `Smart` | `Turbo`)
Inside AI Assistant mode, you control how freely mirrorgram acts. *(Notice: this is separate from Gemini's **Auto** model picker.)*

| Mode | Read-only checks | Local wizards (`auth login`, `ai setup`) | Reversible actions (`download`, `backup`, `export`) | Sends & destructive (`msg.send`, `clean`, `broadcast`, `chat.leave`) |
| --- | --- | --- | --- | --- |
| **`Ask`** *(default)* | Auto-run | Confirm (`1/2/3`) | Confirm (`1/2/3`) | Dry-run preview + confirm |
| **`Smart`** | Auto-run | Auto-launch locally | Auto-run | Confirm (dry-run preview on destructive) |
| **`Turbo`** | Auto-run | Auto-launch locally | Auto-run | Auto-run (prints 1-line preview first) |

- Switch anytime by pressing **`Shift + Tab`**, typing **`/mode turbo`** (or `/mode ask`, `/mode smart`), or saying it in plain English (`"switch to turbo mode"`, `"turn off turbo"`).
- **Hard guardrails stay active even in `Turbo`:** `--dry-run` still prevents changes, invalid/empty arguments are rejected, personal credentials never touch Gemini, and mirrorgram cannot read arbitrary file contents (`.env`, SSH keys) or delete/move existing PC files.

### Everyday AI Assistant examples
- `list channels` *(runs locally at `0 tok · local`)*
- `find noisy channels and help me clean up my account`
- `scan "Course Vault" from #100 — where does it end and what's the total size?`
- `download videos from #100 to #147 into D:\Courses\SystemDesign` *(auto-creates missing output folders safely)*
- `do you remember the start link I shared earlier?` *(on-demand RAM session recall)*
- `update mirrorgram` *(runs locally at `0 tok · local`)*

:::power-user
### AI Operator controls, keyboard shortcuts & token discipline
**Slash commands (all synced with plain-English `APP_CONTROLS`):**

| Command | Action |
| --- | --- |
| `/mode [ask\|smart\|turbo]` | View or switch permission mode (`--mode <m>` / `--turbo` on CLI) |
| `/model [model_id]` | Switch Gemini/Gemma model or open picker |
| `/auto` | Return to **Auto** model selection (dynamic discovery + live failover) |
| `/status` | Live version, mode, model health pool, token totals, account/channel counts |
| `/tokens` | Per-call token breakdown (`in · cached · think · out · calls`) at `0 tok · local` |
| `/memory` | Inspect RAM-only session archive & append-only entity ledger *(verify)* |
| `/compact` | Toggle compact spacing / compact active session context |
| `/theme [auto\|dark\|light\|high-contrast]` | Switch & persist terminal theme |
| `/copy` | Copy last reply or CLI command (`OSC 52` + native fallback) |
| `/clear` | Wipe RAM session memory, entity ledger & cold archive (`0 tok · local`) |
| `/clear-history` | Clear saved prompt history (requires confirmation unless run as slash cmd) |
| `/manual` | Return to the Manual arrow-key domain launcher |
| `/help` (or `?` on empty line) | Toggle keyboard shortcut sheet (`0 tok · local`) |
| `/exit` | Exit AI Assistant cleanly |

**Keyboard shortcuts:** `Enter` submit · `Shift+Enter` / `Ctrl+J` / `\`+`Enter` newline · `Shift+Tab` cycle `ask -> smart -> turbo` · `@` fuzzy saved-channel autocomplete · `Tab` complete `/command`, `@channel`, folder path, or ghost hint · `Ctrl+O` expand/collapse blocks > 15 lines · `c` copy CLI command on confirmation cards · `↑`/`↓` history & menus · `Esc` cancel active request / dismiss menu (double-`Esc` clears draft) · `Ctrl+C` ×2 exit (`Ctrl+D` on empty) · `Ctrl+L` redraw screen.

- **Security note on prompt injection:** External LLM tool calls (e.g., while reading untrusted Telegram captions) can **never** silently escalate permission mode to `turbo`—only direct user keyboard input (`/mode turbo`, `Shift+Tab`, or typed prompt) can enable `turbo`.
- **Safe local filesystem scope:** `fs.inspect_folder` returns roots, subfolder names, counts, writable status, and `freeSpaceGB` only—never arbitrary filenames/file contents. `fs.ensure_output_dir` creates missing output dirs for `download`/`export`/`catalog` while blocking OS directories (`C:\Windows`, `Program Files`, `/etc`, `/usr`, `/System`) and `..` traversal.
- **Session memory & circuit breakers:** RAM-only (wiped on exit or `/clear`). Normal turns keep only the hot window (`<= 450` est. tokens); explicit recall queries search the cold archive + append-only entity ledger (`session.recall`, FTS5/BM25 when available). Hard guards cap calls and tokens per turn (`MAX_LLM_CALLS_PER_TURN`, `MAX_TOKENS_PER_TURN`) so no loop can burn runaway quota *(verify exact constants)*.
:::

---

## Step 4 · Channels & relay

**Goal:** Import channels once so you can use plain names, then mirror any channel—even copy-protected (`noforwards`) ones.

### 1. Import your channels (skip memorizing `-100...` IDs)
```bash
mirrorgram channel import
```
Use `↑` / `↓` to browse your Telegram dialogs, `Space` to select them, and `Enter` to save. Mark channels you copy *from* as **SOURCE** and your own backup channel as **DESTINATION** (where your account is owner or admin with *Post Messages* permission).

Need a fresh backup channel (or several at once)?
```bash
mirrorgram channel create --title "My Backup"
mirrorgram channel permissions
```
- `channel create` creates 1 to 20 channels, invites your other logged-in accounts, and promotes them to Co-Admin. Add `--with-list` to also create matching `<Title> list` image-index channels.
- `channel permissions` verifies `is_owner`, `is_admin`, `can_post`, `can_read`, and `noforwards` across every account × channel pair.

### Interactive Link-to-ID Converter *(widget slot)*
If a channel ever fails to appear in `channel import`, right-click any post in that private channel -> **Copy Post Link** -> paste it below:
- Input: `https://t.me/c/2149837102/48`
- Output: `-1002149837102` (post `#48`)
- Pass it to `mirrorgram channel import --manual -1002149837102` (or use the `t.me/` URL directly with `-u`).

### 2. Back up or mirror a channel (`backup run`)
Always preview first with `--dry-run`:
```bash
mirrorgram backup run -s "Course Vault" -d "My Backup" --dry-run
```
Then run it live:
```bash
mirrorgram backup run -s "Course Vault" -d "My Backup" --relay-only --rebrand --sync-list
```
- **Normal channels:** Forward natively at high speed, keeping multi-photo albums together and stripping "Forwarded from" headers.
- **Copy-protected channels (`noforwards` / "Restrict saving content"):** mirrorgram automatically downloads each post to a temporary resume-safe `.part` queue and re-uploads it to your backup channel. If one account hits a Telegram `FloodWait`, another logged-in standby account takes over automatically.
- **Catch up later (new posts only):**
  ```bash
  mirrorgram backup sync --all
  ```
- **Verify cursor / resolve any paused items:**
  ```bash
  mirrorgram backup audit
  ```

### 3. Keep a backup synced live (`watch`)
```bash
mirrorgram watch start -s "Course Vault" -d "My Backup" --rebrand
```
Leave the terminal open; every new post arriving in `"Course Vault"` mirrors straight into `"My Backup"` within seconds. Press `Ctrl + C` anytime to stop cleanly.

:::power-user
### Full `channel`, `backup` & `watch` flag reference

| Command / Flag | What it does |
| --- | --- |
| `channel list [--role source\|dest] [--json]` | List saved channels, `-100...` IDs, `noforwards` flags, and cursors |
| `channel import [--account <id>] [--manual <id\|@user\|url>]` | Import from dialogs or resolve a single peer manually |
| `channel create [--title <name>] [--count <1-20>] [--with-list]` | Bulk-create backup + optional list channels with Co-Admin setup |
| `channel repair [channel]` | Refresh stale `access_hash` entities and flip `SOURCE`/`DESTINATION` roles |
| `backup run -u <t.me_link> --range <start-end>` | Target a post range directly without prior DB registration |
| `--relay-only` | Force Producer/Consumer `.part` relay (protected walls or full video covers) |
| `--rebrand` / `--cover <path>` | Apply `rebrand_rules.json` caption rewrites & JPEG video cover override |
| `--topic <id>` | Route mirrored posts into a specific Supergroup Forum Topic |
| `--sync-list` | Automatically update the linked `<Dest> list` catalog channel after completion |
| `backup sync [-d <dest>] [--all]` | Incremental catch-up past saved SQLite cursor |
| `backup audit [-d <dest>] [--retry-uncertain \| --skip-uncertain]` | Verify cursors against dest posts and resolve isolated `uncertain` rows |
| `watch start ... --ai-filter "<rule>" --ai-fail-mode skip` | Filter live mirrored posts semantically with Gemini |
| `watch start ... --translate <lang> --ai-rename` | Translate captions (URL-safe) and clean ugly filenames during live watch |

- **How the relay bridge stays reliable:** Adaptive `ForwardTuner` adjusts batch size (5–50) and delays dynamically; uploads use 4 parallel `SaveBigFilePartRequest` workers with deterministic `random_id` deduplication and a 90s byte-progress stall watchdog; `uncertain` isolation prevents silent skips on dropped connections.
- **Shared smart filters** (`--types`, `--ext`, `--min-size`, `--max-size`, `--after`, `--before`, `--match`, `--exclude-match`) apply identically on `backup run` and `download` (and `watch` where supported).
- **Least-privilege tip:** Helper relay accounts only need permission to read source and post messages in destination—not ban users or manage other admins.
:::

---

## Step 5 · Downloads & archives

**Goal:** Save Telegram videos/files to your device at high speed, rewrite captions cleanly, generate clickable PDFs, or export offline websites.

### 1. Download media to your computer or phone (`download`)
For an interactive video-range + folder picker (works with zero AI key):
```bash
mirrorgram download --pick
```
Or run directly:
```bash
mirrorgram download run -s "Course Vault" --types video,doc --threads 4
```
- **Resume-safe:** If Wi-Fi drops at 80% on a 2 GB file, rerun the same command—it resumes the `.part` file instead of starting over, and skips files you already finished.
- **Specific range & custom folder:**
  ```bash
  mirrorgram download --from https://t.me/c/123456789/10 --to https://t.me/c/123456789/35 --dir ./lectures --types video
  ```

### 2. Rebrand captions & custom video covers (`rebrand`)
Swap old `@handles` and promo links without breaking **bold**, *italic*, spoilers, or clickable links:
```bash
mirrorgram rebrand config --swap "@old=@mine" --footer "Saved with MirrorGram"
mirrorgram rebrand preview -t "Join @old for updates"
```
Use `mirrorgram rebrand toggle --enable` or `--disable` anytime. Rules live locally in `Resources/rebrand_rules.json` (enforcing Telegram's 1,024-character media caption limit).

### 3. Clickable PDF catalogs & Image List Channels (`catalog`)
Best for **large multi-course channels** or photo archives (skip for a single short course):
```bash
mirrorgram catalog pdf -s "My Backup" --mode catalog
mirrorgram catalog list-channel -s "My Backup"
```
- `--mode catalog`: image + album-aware caption + clickable `t.me` jump link (saved in `Resources/PDFs/`).
- `--mode photo-book`: clean full-page visual gallery.

### 4. Searchable offline archive (`export`)
Save an entire channel as a standalone dark-mode website you can open and search in any browser—even without internet or if Telegram removes the channel:
```bash
mirrorgram export run -s "My Backup" --format html --with-media
```
Also supports `--format json`, `ndjson`, or `md`, plus `mirrorgram export members -s "My Group" --format json` (where Telegram permits member visibility).

:::power-user
### Output templates, smart filters, swarming & cover modes

**Output template placeholders (`-o, --output <template>`):**
Default: `./Downloads/%(channel)s/%(date)s_%(id)s.%(ext)s`
Supported: `%(channel)s`, `%(channel_id)s`, `%(id)s`, `%(date)s` (`YYYY-MM-DD`), `%(filename)s`, `%(ext)s`, `%(type)s` (OS-illegal characters stripped automatically).

**Shared smart filter flags (`src/core/filters.ts`):**

| Flag | Example | Notes |
| --- | --- | --- |
| `--types <list>` | `--types video,doc` | `photo`, `video`, `doc`, `audio`, `voice`, `animation`, `text` |
| `--ext <list>` | `--ext .pdf,.mkv` | Case-insensitive, leading dot optional |
| `--min-size` / `--max-size` | `--min-size 10MB --max-size 2GB` | Human units (`KB`, `MB`, `GB`) or raw bytes |
| `--after` / `--before` | `--after 2026-01-01` | ISO dates (`YYYY-MM-DD`) |
| `--match` / `--exclude-match` | `--match "Week 1" --exclude-match "draft"` | Case-insensitive regex on caption or filename |

**High-speed downloader flags:**
- `--threads <1-8>` (default `4`): concurrent `1 MiB` aligned DC chunk requests via `upload.getFile` written directly at byte offsets in `.part`.
- `--accounts <all|list>`: opt-in multi-account striped swarming. Each participating account **must be inside the source channel** and fetches its own account-bound `file_reference` token independently (never reused across accounts, preventing `FILE_REFERENCE_INVALID`). Standby accounts automatically absorb blocks on `FloodWait`.
- `--download-archive <file>` / `--force`: persistent skip list (in addition to SQLite `downloads` tracking); pass `--force` to redownload.

**Rebrand & catalog flags:**
- `rebrand config`: `--swap "old=new"`, `--remove-swap "old"`, `--footer "..."`, `--strip-unlisted <on|off>`, `--cover-mode <0|1|2>`, `--cover <path.jpg>`.
- Cover modes: `0` = Off · `1` = Hybrid (relayed/protected videos only) · `2` = Full Video Rebrand (routes all videos through relay to attach cover).
- `catalog pdf`: `--mode photo-book|catalog`, `--photos-only`, `-o <output_dir>`.
- `export members`: fails cleanly where groups enable **Hide Members** (`participants_hidden`).
:::

---

## Step 6 · Daily extras

**Goal:** Optional inbox, cleanup, contact-group, broadcast, scheduling, auto-reply, and group-check utilities.

Everything in Steps 1–5 works without touching these. Always add **`--dry-run`** first before running any cleanup or messaging command, and test on a spare chat.

| Tool | Plain-English purpose | Starter command |
| --- | --- | --- |
| **`inbox`** | Read unread DMs, bulk mark noisy chats read, mute inactive chats | `mirrorgram inbox unread --type dm --interactive` |
| **`clean`** | Delete your own old messages, join/leave notices, or dead-account DMs | `mirrorgram clean service -c "My Group" --dry-run` |
| **`group` + `broadcast`** | Saved contact lists + paced personalized DMs with flood protection | `mirrorgram broadcast run -g "VIP" -m "{Hi\|Hey} {first_name}!" --dry-run` |
| **`schedule` & `note`** | Schedule messages on Telegram servers (even when PC is off) or save quick notes to Saved Messages | `mirrorgram schedule add -t @alice --at "+2h" -m "Checking in!"` |
| **`away`** | Cooldown-protected auto-reply for private DMs while offline | `mirrorgram away -m "Back in a few hours!" --until 4h --contacts-only` |
| **`launch check`** | Inspect a group's slowmode, hidden members, permissions, and mod bots before posting | `mirrorgram launch check -c @community_group` |

> **Account safety note:** Cold-messaging strangers causes Telegram `PEER_FLOOD` limits. `broadcast` stops immediately on `PEER_FLOOD` (never keeps retrying) so you can check `@SpamBot` before resuming.

:::power-user
### Exact subcommands, spintax & safety guardrails
- **`inbox`:**
  - `mirrorgram inbox unread [--type dm|...] [--interactive]`
  - `mirrorgram inbox mark-read [--channels] [--bots] [--dry-run]` *(alias: `inbox read`)*
  - `mirrorgram inbox mute --inactive 30d [-y]`
- **`clean` (Tier 3 destructive — AI mode always previews first and ignores `-y`):**
  - `mirrorgram clean my-messages -c @alice --before 2026-06-01 --match "temp|draft" --dry-run`
  - `mirrorgram clean service -c "My Group" --limit 500`
  - `mirrorgram clean deleted-accounts [--remove-from-groups]`
- **`group`:** `create <name> [-d <desc>]`, `add <name> [--from-dialogs] [--mutual] [--users <list>]`, `list`, `show <name>`, `remove <name> [--users <list>]`.
- **`broadcast`:**
  - Variables: `{first_name}` (fallback `"there"`), `{last_name}`, `{full_name}`, `{username}`.
  - Nested spintax: `{Hi|Hey {there|friend}}`.
  - Targeting & pacing flags: `-g "GroupA,GroupB"` (deduplicated across groups), `--all-chats`, `--mutual-only`, `--to <users>`, `--message-file <path>`, `--file <attachment>`, `--min-delay 35`, `--max-delay 75`, `--limit <n>`, `--skip-replied`, `--resume <campaign_id>`.
  - History: `mirrorgram broadcast history [--id <campaign_id>]`.
  - Circuit breaker: waits out `FloodWait <= 120s` (+5s buffer); immediately halts (`paused_peer_flood`) on `PEER_FLOOD` or `FloodWait > 120s`.
- **`schedule` & `note`:**
  - `mirrorgram schedule add -t <peer|group> --at <"+2h"|"YYYY-MM-DD HH:mm"> -m <text>`
  - `mirrorgram schedule list -t me --json` · `mirrorgram schedule remove -t me --id 42,43`
  - `mirrorgram note "Server backup verified"` · `echo "log" | mirrorgram note --file ./report.pdf`
- **`away`:** Private DMs only; skips bots, `777000` (Telegram service), and groups. Flags: `--cooldown <hrs>` (e.g., `12`), `--until <dur>`, `--contacts-only`.
- **`launch check`:** `mirrorgram launch check -c @group --json` (read-only readiness inspection).
:::

---

## Step 7 · Scripting, AI & MCP

**Goal:** Automate mirrorgram in scripts/cron, connect optional Gemini AI workflows, or plug mirrorgram straight into Claude Desktop, Cursor, Codex, and Antigravity.

### Everything AI is 100% optional
If you never add a Gemini key, every Manual command (`auth`, `channel`, `backup`, `download`, `catalog`, `rebrand`, `export`, `watch`, `inbox`, `clean`, `group`, `broadcast`, `schedule`, `away`, `audit`, `doctor`, `update`) works completely unchanged.

To enable AI Assistant mode, voice transcription, digests, and archive Q&A:
```bash
mirrorgram ai setup
```
- Uses your own **Google Gemini API key** (stored encrypted at rest and automatically redacted as `AIza...` / `AQ....` from logs and JSON output).
- Defaults to **Auto mode**—automatically picking the fastest healthy available model and failing over if a model hits `429` or `503`.
- **Privacy note:** Under Google's API terms, free-tier Google AI Studio prompts outside the EU/UK/EEA may be used by Google to improve its products. Avoid sending sensitive private DMs to cloud free tiers.

### Everyday AI utilities
```bash
mirrorgram ai digest --since 24h --dry-run
mirrorgram ai digest -s "AI Research" --since 7d --to-saved
mirrorgram ai transcribe -s "Team Chat" --limit 5 --format srt --save-to-notes
mirrorgram ai index -s "Engineering Feed" --limit 500
mirrorgram ai ask -s "Engineering Feed" "What did we decide on database migrations?"
```

:::power-user
### Global flags, `mirrorgram.conf`, AI model pool & Stdio MCP

**Global flags (inherited by all commands):**

| Flag | Effect |
| --- | --- |
| `--dry-run` | Simulate without mutating Telegram or SQLite |
| `--json` | Structured JSON strictly on `stdout`; progress/logs routed to `stderr` |
| `-y, --yes` | Skip confirmation prompts in scripts/cron *(Tier 3 destructive in AI mode still previews + confirms)* |
| `--no-color` | Disable ANSI colors (also respects `NO_COLOR` & non-TTY) |
| `--no-anim` | Disable spinners/live redraws (also `MIRRORGRAM_NO_ANIM=1`) |
| `--config <path>` | Load a custom `key=value` config file |
| `--ignore-config` | Skip `mirrorgram.conf` completely (clean reproducible CI/cron runs) |
| `--no-history` | Disable persisted redacted prompt history in AI Assistant *(verify)* |
| `-u, -U, --update` | Check GitHub Releases & apply in-place update |

**Portable config lookup order:**
1. `./mirrorgram.conf` next to the binary / working directory
2. `%APPDATA%\mirrorgram\config.txt` (Windows) or `~/.config/mirrorgram/config` (Linux/macOS/Termux)
*(Supports `yt-dlp`-style `key=value` lines and `# comments`; bypass with `--ignore-config`.)*

**AI model management:**
```bash
mirrorgram ai setup --api-key "AIza..." --model gemini-3.5-flash-lite
mirrorgram ai model --auto
mirrorgram ai model --list --json
mirrorgram ai model --refresh
mirrorgram ai model --reset-health
mirrorgram ai model --set <model_id>
mirrorgram ai status --cached
```
- **Voice/video transcription limit:** Inline Gemini multimodal cap of **15 MB** per audio/voice/video-note; transcripts are cached locally.
- **Per-model thinking safety:** Uses minimal thinking only on models supporting it (never `thinkingBudget` or unsupported sampling params on Gemini 4 models; `gemini-4-hydrogen` falls back to `low`, not `high`).
- **Auto failover:** Dynamically discovers compatible `generateContent` models via paginated `GET /v1beta/models` (cached ~12h), prioritizes fast `flash-lite` models, cools down every failing model individually, and runs a short jittered second pass on transient `503`/`429`/timeout errors before showing a recovery menu.

**Stdio MCP Server (`mirrorgram mcp` / `mirrorgram mcp serve`):**
Default tools are **read-only & local draft** (`list_channels`, `list_unread`, `search_messages`, `get_recent_messages`, `get_transcript`, `draft_reply`, `ai_digest`). Add `"--allow-send"` to `args` only if you want external agents sending plain text via `send_message`.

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
- **Claude Desktop / Cursor / Codex:** Add to the client's MCP JSON config using `"command": "mirrorgram"` (must be on `PATH`).
- **Antigravity:** Open **... -> MCP Servers -> Manage MCP Servers -> View raw config** (or `%USERPROFILE%\.gemini\config\mcp_config.json`, or workspace `.agents\mcp_config.json`). CLI shortcut: `agy mcp add mirrorgram -- mirrorgram mcp`.
- **Critical stdio rule:** Any custom wrapper must keep `stdout` strictly JSON-RPC—all diagnostic logs belong on `stderr`.
- **Connecting coding agents for full workspace management:** Rather than giving mirrorgram arbitrary shell/delete powers, let Claude Code, Codex, Cursor, Gemini CLI, or Antigravity create workspace folder trees and run `mirrorgram ... --json --dry-run` directly alongside their native file tools.
:::

---

## Step 8 · Updates & fixes

**Goal:** Update in ~2 seconds with tiny delta patches, run health checks, and fix the most common beginner errors fast.

### Update in place (keeps all accounts & progress)
```bash
mirrorgram -U
```
mirrorgram fetches a tiny **binary delta patch** (typically ~60–150 KB instead of re-downloading ~112 MB), verifies its SHA-256 checksum, swaps the executable safely, and cleans up any leftover `.exe.old` file on the next launch. Just want to check without installing? Run `mirrorgram update --check`.

### One-command health check
```bash
mirrorgram doctor
mirrorgram doctor --online
```
Checks runtime/platform, SQLite integrity, Telegram sessions & vault state, Gemini model pool & cooldowns, terminal capabilities, free disk space, and (with `--online`) GitHub Releases connectivity.

### Common errors & plain-English fixes (collapsible accordion)

**`mirrorgram is not recognized` or `command not found`**
Close your terminal completely and open a **brand-new** window so the updated `PATH` loads. Still missing? Re-run the 1-line installer from Step 1 (on Linux/macOS you can also run `source ~/.bashrc` or `source ~/.zshrc`).

**Windows shows "Windows protected your PC" (SmartScreen)**
Common for new open-source `.exe` files without a paid code-signing certificate. Click **More info -> Run anyway**. Verify anytime against `SHA256SUMS.txt` or review source code on GitHub.

**macOS blocks launch or Linux says `Permission denied`**
For manual downloads, run `chmod +x mirrorgram-linux-x64` (Linux) or right-click -> **Open** / *System Settings -> Privacy & Security -> Open Anyway* (macOS). The 1-line installer handles this automatically.

**`my.telegram.org` shows a popup saying `ERROR`**
Disable VPNs and ad blockers, use plain letters/numbers for *App title* and *Short name*, or open the page in your phone browser on mobile data.

**No SMS login code arrived**
Telegram sends login codes **inside the Telegram app** (look for the verified **Telegram** service chat), not via SMS.

**`API_ID_PUBLISHED_FLOOD` or `API_ID_INVALID`**
Telegram throttled or rejected the API credentials. Create your own personal app keys at `my.telegram.org` and retry with `mirrorgram auth login --new-api`.

**`FloodWait` (waiting X seconds)**
Normal Telegram pacing when moving lots of posts. mirrorgram counts down and resumes automatically—leave the window open.

**`PEER_FLOOD` (broadcast halted)**
Telegram temporarily limited unsolicited DMs. Do **not** keep retrying. Open `@SpamBot` inside Telegram to check your status before running `--resume <id>`.

**Internet dropped mid-backup or mid-download**
Just rerun the exact same command. Progress is saved inside `tele_manager.db` and `.part` files, so mirrorgram resumes right where it stopped.

**Cannot post to destination channel**
Make sure your logged-in account is owner or admin with **Post Messages** enabled on that channel. Run `mirrorgram channel permissions` to verify.

**`FILE_REFERENCE_INVALID` or stale channel entity**
Telegram rotated the internal entity/file token. Run `mirrorgram channel repair "<channel>"` and retry.

**Termux pauses downloads when screen locks**
Install Termux from F-Droid (not Play Store), install `curl` if needed, and run `termux-wake-lock` before starting large jobs.

**AI returns `HTTP 503` / `429` or slow replies**
Auto mode tries all compatible models automatically and runs a short retry pass. Run `/tokens` to inspect token usage, `/status` to check cooldowns, or `mirrorgram ai model --reset-health` to clear stale cooldowns.

**MCP client reports JSON parse errors**
Ensure `mirrorgram` is on `PATH` and no wrapper script prints banners to `stdout` when running `mirrorgram mcp`.

:::power-user
### Database audit, redacted logs & clean uninstall
```bash
mirrorgram audit db --verify
mirrorgram audit db --backup
mirrorgram audit db --recover
mirrorgram audit logs --lines 100 --level warn
```
- `audit db --verify` runs SQLite `PRAGMA integrity_check`; `--backup` creates atomic snapshots inside `db_backups/`; `--recover` runs `REINDEX` + `VACUUM`.
- `audit logs` reads rotating `backup.log` files (25 MiB cap) with phone numbers, `api_hash`, passwords, `StringSession`, and Gemini keys (`AIza...` / `AQ....`) automatically redacted.
- **Clean uninstall:**
  - **Windows:** Delete `%LOCALAPPDATA%\MirrorGram\bin` and remove that entry from User `PATH`.
  - **Linux/macOS:** Delete `~/.mirrorgram/bin` and remove the `# MirrorGram CLI` line from `~/.bashrc` / `~/.zshrc`.
  - **Termux:** Delete `$PREFIX/bin/mirrorgram`.
  - **Data files:** Only delete `tele_manager.db`, `.mirrorgram-data-key`, and `Resources/` if you want to erase saved logins, cursors, and rules permanently (global config: `%APPDATA%\mirrorgram\config.txt` or `~/.config/mirrorgram/config`).
:::

---

### Bottom callout
Still stuck on a step? Drop a message in **`https://t.me/timepass37`** with the error line (never share your `api_hash`, login OTP, 2FA password, or `.mirrorgram-data-key`).