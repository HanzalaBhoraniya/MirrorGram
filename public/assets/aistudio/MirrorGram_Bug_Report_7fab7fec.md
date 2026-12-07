# MirrorGram: Bug Audit Report

**Repo:** github.com/HanzalaBhoraniya/MirrorGram · **Commit:** `e164b29` ("refactor: improve layout responsiveness and build") · **Audited:** 2026-12-07

## Summary

| Severity | Count |
|---|---|
| 🔴 Critical | 1 |
| 🟠 High | 8 |
| 🟡 Medium | 20 |
| ⚪ Low | 42 |
| **Total** | **71** |

- **12 bugs were reproduced by running code** (marked ✅ **Verified**). The others come from reading the code and include `file:line` references.
- Coverage: the backend (`server.ts` and all 15 `server/*` modules), the React frontend (App and all 9 components, plus `lib/api.ts`), Electron, Android (Kotlin and JNI), the build scripts, and both CI workflows.
- Baseline checks: `npm test` gives 34 pass and 1 skipped. The skipped test is the DB-encryption test, which needs Node ≥ 22.13. `tsc --noEmit` is clean and `vite build` passes. **The current test suite catches none of the bugs below.** `npm audit` reports 14 vulnerabilities (3 high). `npm ci` **fails** because the lockfile is out of sync (#9).
- Repro scripts are in `MirrorGram/.audit/`; `.audit/README.md` lists the commands.

---

## 🔴 Critical

### 1. ✅ Dev mode (and `npm start`) serves the encryption key and database without authentication
**Where:** `server/security.ts:295-307`, `server.ts:766-771`, `server/paths.ts:4-6`, `server/secretStore.ts:8,65`, `package.json:11`

Outside production, the Vite dev middleware serves **any file under the project root**. `BASE_DIR` defaults to `./TelegramBackup`, which is inside that root. The AES key file `.mirrorgram-data-key` also lives there.

The auth middleware lets any GET through as a "static asset" when the path contains a dot and the client does not accept HTML. With the documented remote setup (`MIRRORGRAM_ALLOW_REMOTE=1` plus a token), an unauthenticated client can download:
- the key and the DB
- the safety backups
- the logs
- the server source

The key plus the DB is enough to decrypt every stored Telegram session, which means **full account takeover**. `npm start` runs in this same mode because it never sets `NODE_ENV=production`.

**Evidence** (dev server started with remote access and a token):
- `/api/snapshot` returns 401, as expected.
- `curl -H 'Accept: application/octet-stream' …/TelegramBackup/.mirrorgram-data-key` returns **200 with the key**.
- `…/TelegramBackup/tele_manager.db` returns **200** (`SQLite format 3`).
- `/server/secretStore.ts` returns **200**.

**Fix:** Require auth for every non-API path except built assets. Keep the data directory outside the Vite root and add it to `server.fs.deny`. Make `start` run in production mode.

---

## 🟠 High

### 2. ✅ One undecryptable account row takes down the whole dashboard, and DB import replaces the DB even when it reports failure
**Where:** `server/db.ts:526-531` (`listAccountsRaw` decrypts every row), `db.ts:469-504`, `server.ts:654-655`, `secretStore.ts:30-52`

Two situations trigger this:
- Importing a `tele_manager.db` exported from another install, which uses a different key.
- Starting after the key file is lost. In that case a **new key is silently generated**.

Either way, `listAccountsRaw()` throws. The snapshot, the channel list and every job depend on it, so `/api/snapshot` returns 500 and the UI shows only an error screen.

The import endpoint makes it worse. It swaps the DB first and then calls `buildSnapshot()`, which throws. The user sees "import failed", but the bad DB stays live.

**Evidence:** Install A creates an account and install B imports A's DB. The import returns `{"accounts":1,…}`. After that, `listAccountsDTO → THROWS "Could not decrypt stored Telegram api_hash…"` and `listChannelsDTO → THROWS`.

**Fix:** Decrypt one account at a time and mark unreadable accounts instead of throwing. Check that the new DB can be decrypted before swapping it in. Never auto-generate a key when encrypted rows already exist.

### 3. Pressing Stop while a relayed message is downloading skips that message permanently
**Where:** `server/backupEngine.ts:510` and `:589` (the loops exit quietly on abort), `:947-953`, `:872-889`, `:857-864` (the cursor advances without a check)

`downloadMedia` ignores the abort signal. If Stop is pressed mid-download:
1. The download finishes.
2. The upload loop (`while (!uploaded && !signal.aborted)`) never runs.
3. `relaySingleMessage` returns normally without recording anything.

In native-forward mode the caller then moves `last_scanned_id` past that message. The next run starts after it, so the message is **never transferred and never marked**.

This can happen in three places:
- the video-rebrand relay (thumbnail mode 2)
- the protected-batch isolation path
- the last item of the FloodWait ≥ 20 s fallback

Relay-only mode is safe because it checks `processedSet.has(msg.id)` first (`:723-726`).

**Fix:** Advance the cursor only after the message is recorded, or throw on abort inside `relaySingleMessage`.

### 4. ✅ A paused job that is still finishing takes over the next job's state and disables its Stop button
**Where:** `server/jobManager.ts:109-163` (lines 112 and 162)

`markPausedUncertain()` makes `isRunning()` return false while the old runner is still cleaning up (disconnecting clients and running `cleanupTempDir`). If a new job starts during that window, the old runner then:
- (a) marks the **new** job "completed" and gives it the old job's summary;
- (b) sets `abortController = null`, so the new job **cannot be stopped**;
- (c) lets a third job start alongside it, because `isRunning()` is now false.

Its `cleanupTempDir()` also deletes the new job's temp files.

**Evidence:** `{"title":"Job 2","status":"completed","result_summary":"Paused on uncertain transfer.","job2StillRunning":true,"isRunning":false,"stopAccepted":false}`

**Fix:** Capture the job ID and abort controller when the job starts, and only change state if they still match.

### 5. ✅ Relayed text and captions are re-parsed as Markdown and lose their original formatting
**Where:** `backupEngine.ts:384, 611-616, 813`, `catalogEngine.ts:306`

GramJS uses Markdown as its default parse mode (`telegramBaseClient.js:133`). `sendMessage`, `sendFile` and `editMessage` all receive raw source text with neither `parseMode: false` nor the original `msg.entities`. As a result:
- `__init__` becomes an italic "init".
- `**` and backticks disappear.
- All source bold, links, text-URLs, spoilers and custom emoji are lost.

The rebrand edit that runs after a native forward also strips formatting from posts that were forwarded intact.

**Evidence:** `MarkdownParser.parse("…call __init__ and __main__ hooks")` returns `"…call init and main hooks"` plus 2 italic entities.

**Fix:** Send with `parseMode: false` and pass the source entities (re-mapping offsets after rewrites).

### 6. The local API has no authentication, so any app on the phone (or any user on the PC) can control it
**Where:** `android/.../MirrorGramService.kt:123-134`, `electron/main.cjs:82-90`, `server/security.ts:263-266`

Both Electron and Android start the server in loopback mode without `MIRRORGRAM_API_TOKEN`, so every endpoint is open. On Android the loopback interface is shared by **all apps**, and the random port is easy to scan. Any installed app with INTERNET permission can:
- list the user's channels (`/api/accounts/:phone/dialogs`)
- turn a private channel into a PDF and download it (`/api/catalogs/pdf` and `/api/pdfs/…`)
- create channels or start forwards
- import over the DB

The Host and CSRF checks only stop browsers. The same exposure applies to other OS users on a shared Windows PC.

**Fix:** Generate a random token at each launch, pass it to the server through the environment, and inject it into the WebView or BrowserWindow as a cookie or header.

### 7. A single shared contact blocks relay backups permanently, and polls, locations and dice are silently dropped
**Where:** `backupEngine.ts:345, 516-575`; GramJS `client/downloads.js:383-392, 430-432`

Relay mode treats every non-webpage media type as a file to download.
- **Contacts:** GramJS's `_downloadContact` throws `"not implemented"`. After 5 retries the whole job fails. The message is never marked, so every resume fails on it again and the pair can never finish.
- **Polls, geo/venue, dice, games and giveaways:** these return an empty buffer and are marked `skipped_no_file` as processed. Their content, such as poll questions, is lost without any warning.

**Fix:** Handle non-file media explicitly: re-send it via `InputMedia*`, or record a clear `skipped_unsupported_media` status.

### 8. Android CI signs every APK with a new random key when signing secrets are missing
**Where:** `.github/workflows/build-android-apk.yml:84-97`

Without the `ANDROID_KEYSTORE_BASE64` secret, each run generates a fresh keystore and publishes the APK to the `latest` release. The keystore password is hard-coded as `mirrorgram-release` in a public repo. Because each build has a different signature, **Android refuses to install updates**. Users must uninstall first, which deletes app-private storage: the accounts DB, the sessions and all progress.

**Fix:** Fail the build when signing secrets are absent, or always sign with one stable keystore stored as a secret.

### 9. ✅ The lockfile is out of sync: `npm ci` fails and CI installs are not frozen
**Where:** `package-lock.json` (missing `sql.js` and `@types/sql.js`), `build-windows-exe.yml:29,59`, `build-android-apk.yml:43`, `SECURITY.md:53`, `BUILD_WINDOWS_EXE.md:28`

`sql.js` and `@types/sql.js` were added to `package.json` but never to the lockfile. As a result:
- The documented local build command (`npm ci --legacy-peer-deps`) fails.
- CI uses `npm install`, which can resolve different versions on every run. That contradicts SECURITY.md, which says "CI uses a frozen `npm ci` install".
- A `bun.lock` is also committed and can drift independently.

**Evidence:** `npm ci --dry-run` prints `package.json and package-lock.json … are not in sync … Missing: sql.js@1.17.0 from lock file`.

**Fix:** Regenerate the lockfile, switch CI to `npm ci`, and delete `bun.lock`.

---

## 🟡 Medium

### 10. ✅ A transient network error erases the cached channel access hash
**Where:** `telegramClient.ts:818, 876, 921`, `db.ts:899-905`

When they hit a network, flood or auth error, `repairSavedChannelEntity` and `runPermissionMatrixRefresh` save `access_hash: 0n` while trying to keep the previous rights. `saveChannelAccess` always overwrites `access_hash`, so a single timeout erases a working hash. From then on, every lookup skips the fast cached path and does a full `getDialogs` sweep. That sweep covers at most 500 dialogs, so channels beyond that become unreachable.

**Evidence:** `987654321987654321` becomes `"0"` after a simulated `ETIMEDOUT` save.

**Fix:** Keep the existing hash when 0 is passed: `CASE WHEN ?=0 THEN access_hash ELSE ? END`.

### 11. ✅ Removed channels can still be backed up, and jobs silently bring them back
**Where:** `db.ts:676-686` (the typed `getChannel` has no `active = 1` filter), `db.ts:741-756`, `db.ts:1291-1306`, `server.ts:425-444, 463-482`

The following all accept removed channels:
- `/api/backups/start` and catch-up
- repair and role probing
- `getKnownBackupDestinations` and `findAssociatedListChannel` (used to reuse channels)

When a job touches one, `addChannel()` sets `active = 1` again. The channel the user deleted reappears, and the multiplier or list builder may reuse it.

**Evidence:** After `removeChannel`, the typed lookup still returns the row (active 0), the untyped lookup returns null, and after `addChannel` the row is active 1 again.

### 12. ✅ GramJS session strings for DC1, DC2 and DC4 are decoded as Telethon IPv6
**Where:** `server/sessionBridge.ts:31-62`

The session format is guessed from its decoded length alone. A native GramJS session is 261 + len(IP) bytes. The 14-character IPs of DC1 (`149.154.175.53`), DC2 (`149.154.167.51`) and DC4 (`149.154.167.91`) all give exactly 275 bytes, which is the Telethon-IPv6 length. The server address is therefore decoded as garbage and the account cannot connect.

The module claims to accept "an existing GramJS StringSession", and the serializer itself falls back to `session.save()`.

**Evidence:** `149.154.167.51` decodes to `e:3134:392e:3135:342e:3136:372e:3531` (ok:false). The 13- and 15-character IPs decode correctly.

### 13. ✅ The channel multiplier never copies the source channel's photo
**Where:** `catalogEngine.ts:1007-1022`

The code calls `uploadFile({ file: <path string> })`, forced through `as unknown as`. GramJS needs a `CustomFile` or `File` object and throws `Could not create buffer from file …`. The error is swallowed, so new backup channels never get the profile photo.

**Evidence:** GramJS `uploadFile('/tmp/avatar.jpg')` throws exactly this error.

### 14. ✅ Rebrand replacements corrupt longer handles and links, and treat `$` as a special pattern
**Where:** `server/rebrand.ts:139-147`

There are two problems:
- **No word boundaries.** Replacing `@shop` with `@mybrand` also turns `@shop_official` into `@mybrand_official`, and the same happens with links.
- **The replacement is a plain string.** `$&`, `$'`, `` $` `` and `$1` are expanded as regex patterns.

**Evidence:**
- `"Follow @shop and @shop_official"` becomes `"Follow @mybrand and @mybrand_official"`.
- Replacement `Price $&5 / $'` produces `"Contact Price @old5 /  for deals for deals"`.

**Fix:** Match on token boundaries and use a function as the replacer.

### 15. The duplicate check can never recognize relayed copies, so "Retry & Rewind" uploads files twice
**Where:** `backupEngine.ts:93-131`, `fingerprint.ts:60,70`, `db.ts:1269-1288`

Fingerprints include the Telegram document or photo ID, which changes on every re-upload, so a relayed copy never matches the source fingerprint. The only other candidate, `row.dest_fingerprint`, is never written for `uncertain` rows, and "Retry & Rewind" deletes the row anyway.

This check exists for one situation: the upload succeeded but the reply was lost. In exactly that situation, the file is uploaded twice.

### 16. Relayed uploads lose media metadata, and albums are split into single posts
**Where:** `backupEngine.ts:609-616, 714-728`

`sendFile` is called with only the file, caption and thumbnail. The source's `attributes` (video duration and size, audio title and performer, voice and round-video flags) and `forceDocument` are not passed. As a result:
- Videos can show 0:00.
- Voice notes become plain files.
- Image documents are recompressed into photos.

Album items are relayed one at a time, so albums (`groupedId`) are never rebuilt.

### 17. Thumbnail mode 2 relays every video even when no cover image exists
**Where:** `backupEngine.ts:918-922` vs `:581-584`

`forceVideoRebrand` checks the mode and the media type, but not whether `cover.jpg` exists. With no cover uploaded, every video is downloaded and re-uploaded instead of being forwarded. Nothing is rebranded, the transfer is slow and prone to FloodWaits, and metadata is lost (see #16).

### 18. List-channel posting switches accounts endlessly during FloodWait without any cooldown
**Where:** `catalogEngine.ts:240-246, 308-318`

On a FloodWait of 15 s or more with two posting accounts, the code switches to the other account and retries immediately. There is no cooldown per account. If both accounts are rate-limited, they swap back and forth in a tight loop, and **each pass downloads the image again** and hits Telegram again. This pattern makes FloodWaits longer.

### 19. A failed DB import does not roll back to the safety backup
**Where:** `db.ts:482-491`

By the time the catch block runs, the uploaded file has already been copied over `DB_PATH`. The catch block calls `openAndInit()` again on that same bad file. It fails again, the original error is replaced by the new one, and the app is left on a broken DB. The `before_import` backup is never restored.

### 20. Android: restarting the Node engine crashes the app, and the Retry button does nothing
**Where:** `MirrorGramService.kt:96-154` (line 149), `MainActivity.kt:181-186, 302-324`

After Node exits, `nodeStarted` is reset. The next `onStartCommand` (the service is START_STICKY) or a tap on Retry then calls `node::Start` **again in the same process**. nodejs-mobile can only start Node once per process, so the app crashes.

Retry also reads the old `startupError` straight away, before the service has cleared it, so the startup wait gives up immediately.

### 21. Android (sql.js): the entire database file is rewritten about 5 times per message
**Where:** `sqliteAdapter.ts:247-277, 303-311`, `db.ts:1160-1229`

With sql.js, every write outside a transaction exports and rewrites the whole DB. Each relayed message makes 5 such writes:
- `upsertTransferRecord`: 2 statements
- `setCursor`: 2 statements
- `setCursorVerified`: 1 statement

With 100k history rows (a 10–20 MB file), that is **50–100 MB written per message** to phone flash. The file is renamed into place without an fsync, so a crash can also lose saved progress.

### 22. Electron force-kills the backend 400 ms after asking it to stop
**Where:** `electron/main.cjs:188-216, 339-358`

On quit, the app sends `POST /api/jobs/stop`, waits 400 ms and then calls `kill()`. On Windows, `kill()` ends the process immediately, so the server's shutdown handler never runs. A file that Telegram already accepted may never be recorded and is duplicated on the next run. Also, if `MIRRORGRAM_API_TOKEN` is set in the user's environment, the stop request gets a 401 and is ignored.

### 23. Channel import can save one account's access hashes under another account as "verified"
**Where:** `ChannelsWorkspace.tsx:170-182, 196-219`, `server.ts:262-290`

The dialog loader does not discard out-of-date responses. If the user switches from account A to account B while A's dialogs are still loading, A's slower response fills the list while the import target is B. On import, A's hashes and rights are saved for B and marked `verified`, because the server trusts the rights sent by the client. Access hashes are per account, so B's later lookups fail.

### 24. The Overview screen can start a backup on a channel the user does not see selected
**Where:** `OverviewWorkspace.tsx:40-64, 256-294` (together with #11)

The selected source and destination are only set while empty and are never re-checked. After a channel is removed or switched to the other role:
- the dropdown displays the first option;
- the component still holds the old ID.

Pressing Start sends that hidden ID. Because the server does not check `active` (#11), the backup runs on the removed channel.

### 25. `npm start` fails on the supported Node versions and runs in unsafe dev mode where it works
**Where:** `package.json:11` (`"start": "node server.ts"`), engines `>=22.13.0`

Plain `node server.ts` only works when TypeScript type-stripping is on by default, which is Node ≥ 22.18 or ≥ 23.6. On the declared minimum versions (22.13–22.17, including CI's 22.13.0) it fails with `ERR_UNKNOWN_FILE_EXTENSION`. The same error was reproduced here on Node 20. Where it does run, it starts in dev mode and exposes the files described in #1.

### 26. Electron 35 is end-of-life and has high-severity advisories
**Where:** `package.json:50`, `npm audit`

`npm audit` reports 14 vulnerabilities, 3 of them high:
- Electron ≤ 42.11.15: dozens of advisories, including a context-isolation bypass, sandbox inheritance issues, and header injection in protocol handlers.
- `extract-zip`: symlink path traversal.
- The `glob` / `@electron/asar` chain under electron-builder.

### 27. Every dashboard refresh scans the whole DB and decrypts every secret
**Where:** `db.ts:506-522` (`PRAGMA quick_check`), `db.ts:526-531, 965-975`, `server.ts:150-164`, `MainActivity.kt:320-345`

Each snapshot does two expensive things:
- runs a full `quick_check`, whose cost grows with DB size;
- decrypts every account's secrets twice, only to build display names.

The UI fetches a snapshot after most actions, and the Android launcher polls it **every 250 ms** during startup. This gets slow on large histories, especially with sql.js.

### 28. The duplicate pre-check downloads 100 destination messages before every relayed file
**Where:** `backupEngine.ts:117-131`

Before relaying each media message, the code calls `getMessages(dest, {limit: 100})`. That is an extra history request per file, which adds to FloodWaits on long relays. Because of #15, the check cannot match relayed copies anyway.

### 29. The "integrity check" repairs first, checks second, and ignores running jobs
**Where:** `db.ts:454-463`, `server.ts:677-680`

The function runs `REINDEX` and `VACUUM` before `PRAGMA integrity_check`. On a corrupt DB, `VACUUM` usually throws, so the user gets a 500 error and never sees the report. Nothing prevents it from running during a job, and a long `VACUUM` blocks the server while a transfer is in progress.

---

## ⚪ Low

**Backend and API**

30. **File names from Telegram are not made safe for disk** (`backupEngine.ts:45-57`). Only path separators and control characters are replaced.
    - A file named `.` or `..` points at a directory. The cleanup then fails with EISDIR, and after 5 retries the job fails.
    - Names longer than 255 bytes fail with ENAMETOOLONG.
    - On Windows, names like `CON` or `NUL` write to devices.
31. ✅ **Caption truncation can cut an emoji in half** (`rebrand.ts:179-186`, `buildTruncatedListCaption`, the PDF caption). `.slice()` works on UTF-16 code units and can leave half of a surrogate pair. Repro: a 600-emoji caption truncated to 1024 ends with a lone high surrogate.
32. ✅ **sql.js resets the DB file's permissions to 0644** (`sqliteAdapter.ts:303-311`). The write-then-rename replaces the 0600 file with a new 0644 one; this was observed in testing. The 0700 parent folder limits the impact.
33. **A non-numeric multiplier count shows "NaN"** (`server.ts:384-397`). `Number('abc')` gives NaN, so the job is titled "Auto-Create NaN Backup Channel(s)", creates 0 channels and reports success.
34. **`/api/channels/import` is not transactional and does not check input types** (`server.ts:262-290`).
    - A malformed `access_hash` throws a BigInt error partway through the import.
    - An unknown `account_phone` fails the foreign key after the channel row is already inserted.
    - The result is a partial import plus a 500.
35. **`:phone` is URL-decoded twice** (`server.ts:239, 253`). Express already decodes it, so a `%` in the value throws URIError and returns 500.
36. **Request bodies are parsed before the auth check** (`server.ts:89-90`). Up to 2 MB of JSON is parsed before the auth and Host checks run. Malformed JSON should return 400 but returns 500 from the error handler at `server.ts:713`.
37. **The server does not reject source == destination** (`server.ts:425-482`). Only the UI checks this. A channel registered as both source and destination can be sent straight to the API, and the job would then forward the channel into itself endlessly.
38. **The log file grows forever** (`paths.ts:82-106`). There is no rotation, and `/api/logs` reads the whole file into memory to return the last 250 lines.
39. **Temp cleanup can delete uploads in progress** (`paths.ts:108-118`, `server.ts:140-148`). Every job calls `cleanupTempDir()` on the same folder multer writes uploads into, so an in-flight thumbnail or DB upload can vanish (ENOENT, 500).
40. **`clean_orphan_labels` defaults differ between load and save** (`rebrand.ts:49` vs `:68`). Load uses `!== false` while save uses `Boolean()`, so saving without the field turns it off.
41. **Rebrand rules are not type-checked** (`rebrand.ts:57-71`, PUT `/api/rebrand`, `/api/rebrand/preview`). A numeric `thumbnail_path` throws `.trim is not a function` (500). A string sent where a map is expected is applied as character-by-character replacements.
42. **The PDF scan stops silently on errors** (`catalogEngine.ts:781-790`). Any error other than a FloodWait just stops the scan, and the partial catalog is reported as "PDF ready".
43. **PDF names for non-Latin channels become all underscores** (`catalogEngine.ts:801`). `\w` only matches ASCII, so the `|| 'Channel'` fallback never triggers.
44. **Unused folder in the PDF job** (`catalogEngine.ts:744-745`). `buildDir` is created and deleted but never used.
45. **`t.me/s/<name>` links resolve to `@s`** (`telegramClient.ts:482-517`). The `/s/` web-preview prefix is not stripped.
46. **Dialog lookups are capped** (`telegramClient.ts:420` at 500 and `:731` at 300). Channels beyond those limits cannot be resolved or imported.
47. **Phone numbers are not normalized** (`AccountLoginModal.tsx:59-66`, `db.upsertAccount`). "+1 555 123 4567" and "+15551234567" are stored as two accounts for the same Telegram user, which then appears twice in role discovery and failover.
48. **Deleting an account leaves its session active** (`server.ts:236-248`, `db.ts:648`). `auth.LogOut` is never called. Encrypted copies of the session also remain in up to 25 `db_backups` files.
49. **Co-admin promotion adds other accounts to the creator's contacts** (`catalogEngine.ts:444+`). The other accounts' phone numbers are imported as contacts and never removed.
50. **Building a list channel from an outside link saves that channel as a Source** (`catalogEngine.ts:717` → `findWorkingAccountForChannel`). The temporary record is passed back in and saved as a Source without the user asking.
51. **The pin-images job picks accounts that may not be able to pin, and still reports success** (`catalogEngine.ts:1186+`). Accounts are chosen by `can_post` only, but pinning in channels needs the edit or pin admin right. Failed pins are only logged as warnings, the job ends "completed" (for example, "Pinned 0 …"), and pins that hit a FloodWait are skipped instead of retried.
52. **Progress and completion tracking is wrong after a backup** (`backupEngine.ts:976-990`, `db.ts:757`).
    - The list sync that runs after a backup reports its progress against the backup's total, so the percentage is wrong.
    - Finishing one source→destination pair marks the destination "completed" for every source that uses it.
53. **Lists are detected by channel title** (`db.ts:89-98`, `OverviewWorkspace.tsx:35-38`, `db.ts:1311+`). Real channels named "Wish list" or "Price list" are hidden from the backup pickers, while renamed list channels show up as backup pairs.
54. **Session redaction in logs misses GramJS-format sessions** (`paths.ts:61`). The pattern only matches URL-safe base64, so standard-base64 GramJS sessions (containing `+`, `/` or `=`) are written to logs unredacted.
55. **Legacy-backup migration is heavy and changes file dates** (`db.ts:239-277`). It runs on every open and import, loads each backup fully into memory under sql.js, and changes the files' mtime. Both the backup listing and retention sort by mtime.
56. **Safety-backup retention can delete the important backups** (`db.ts:418-441`). Only the newest 25 files are kept, whatever their label. Routine manual snapshots push out the pre-import and pre-repair backups. Two backups with the same label in the same second overwrite each other.

**Frontend**

57. **"+ Create or add new backup channel" cannot be selected when there are no destinations** (`OverviewWorkspace.tsx:276-294`). It is the only option and is already displayed, so choosing it fires no change event.
58. **An expired login code leaves the login modal stuck** (`AccountLoginModal.tsx:93-119`, `verifyAccountAuth`). The server drops the auth session on `PHONE_CODE_EXPIRED`, but the modal keeps the dead `authId` and has no "resend code" option.
59. **"Check All Sessions" always reports success** (`AccountsWorkspace.tsx:25-36`). The toast says "verified" even when accounts are logged out or unreachable.
60. **Custom request headers would drop `Content-Type`** (`src/lib/api.ts:9-12`). Because `...options` comes after the merged headers, any custom headers replace them. No current caller passes headers, so this is latent.

**Electron, Android and CI**

61. **Electron's link guard uses prefix matching and goes stale after an engine restart** (`electron/main.cjs:283-297, 165-172`). `startsWith('http://127.0.0.1:4000')` also matches `:40001`. After "Restart Engine", the guards still use the old port.
62. **Android downloads fail on Android 8–9 and for blob URLs** (`MainActivity.kt:348-421`, `SupportModal.tsx:32-43`).
    - Android 8–9 have no `WRITE_EXTERNAL_STORAGE` permission, so saving to Downloads always fails.
    - The download handler cannot fetch `blob:` URLs, which breaks the QR download.
    - The QR code revokes its blob URL right after the click and shows "Saved" anyway.
63. **Android asset extraction is not atomic** (`MirrorGramService.kt:167-214`). The version marker is copied first, so an interrupted extraction looks finished while the wasm file or fonts are missing, and the engine then fails on every launch. An empty asset folder also crashes `assets.open()`.
64. **The Android wake lock is never released** (`MirrorGramService.kt:72-85`). It has no timeout, and the START_STICKY service never stops, which drains the battery.
65. **The Android WebView has file and content access enabled without needing it** (`MainActivity.kt:205-206`). It also loads `file://` URLs in-app when nothing else handles them.
66. **The Android port can be taken between choosing it and using it** (`MirrorGramService.kt:156-165`). A port is probed and released, and Node binds it later; another app can grab it in between. The fallback port 38123 is fixed.
67. **CI release races** (both workflows). There is no `concurrency:` setting, both workflows overwrite assets on the shared `latest` release, and the `latest` tag never moves from the first build's commit.
68. **The Android workflow publishes without running checks** (`build-android-apk.yml`). It has no lint or test step before publishing to `latest`.
69. **Android versioning is fixed** (`android/app/build.gradle.kts:15-16`). `versionCode` is always 1, and `versionName` is not synced with package.json.
70. **Clickjacking protection is disabled by an unrelated flag** (`server.ts:84-90`, `security.ts:244-251`). Setting `DISABLE_HMR=true` also removes `X-Frame-Options` in dev.
71. **Repo hygiene.**
    - A stray 546 KB HTML mock-up named `make this real` is committed in the root.
    - AI-Studio leftovers remain:
      - `metadata.json` declares a server-side Gemini capability.
      - `GEMINI_API_KEY` is in `.env.example`.
      - The `@google/genai` dependency is unused.
      - Vite's `allowedHosts` includes `.e2b.app`.
      - The `copy-unbundled-src-assets` plugin is still in the build.
    - `@types/sql.js` is listed under dependencies instead of devDependencies.
    - React, lucide and motion are packaged into the Electron app's node_modules.
    - The landing page uses the Tailwind Play CDN in production.

---

## Suggested fix order
1. **#1, #6** (credential and API exposure).
2. **#2, #19** (one bad row or import bricks the app).
3. **#3, #7** (silent data loss or a permanently stuck backup).
4. **#4** (job-state race).
5. **#5, #14, #16** (content corruption).
6. **#8, #9, #25** (builds and updates).
7. Then the remaining Medium and Low items.
