import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type {
  AccountDTO,
  AiArchiveMessageDTO,
  AiSearchHitDTO,
  AiTranscriptDTO,
  AwayCooldownDTO,
  AwayLogDTO,
  BackupPairSummaryDTO,
  BroadcastCampaignDTO,
  BroadcastRecipientDTO,
  ChannelAccessRow,
  ChannelDTO,
  ContactGroupDTO,
  ContactGroupMemberDTO,
  DbBackupFile,
  UncertainRecordDTO,
} from '../src/types.ts';
import {
  DB_BACKUP_DIR,
  DB_PATH,
  DOWNLOADS_DIR,
  appendDiagnosticLog,
  ensureWorkspaceDirs,
  maskPhone,
  normalizePhoneNumber,
  redactText,
  registerActiveSecretForRedaction,
  restrictPathMode,
} from './paths.ts';
import {
  decryptSecret,
  encryptSecret,
  hasConfiguredDataKey,
  isEncryptedSecret,
  resolveDataKey,
  type SecretPurpose,
} from './secretStore.ts';
import {
  decryptVaultValue,
  encryptVaultValue,
  getMasterKeyFromEnv,
  isVaultEncrypted,
} from '../src/core/vault.ts';
import {
  openSqliteDatabase,
  tryInitNodeSqliteSync,
  type SqliteConnection,
} from './sqliteAdapter.ts';

export interface AccountRecord {
  phone: string;
  api_id: number;
  api_hash: string;
  session_string: string;
  username: string | null;
  first_name: string | null;
  session_name: string | null;
  account_status: string | null;
  status_detail: string | null;
  last_checked_at: number | null;
  premium: number;
  created_at: number;
  updated_at: number;
  telegram_user_id?: string | null;
  decryption_error?: string | null;
}

export interface RawChannelRecord {
  channel_id: number;
  title: string;
  channel_type: 'source' | 'destination';
  username: string | null;
  active: number;
  is_completed: number;
  noforwards?: number;
  last_verified_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface RawChannelAccessRecord {
  account_phone: string;
  channel_id: number;
  channel_type: 'source' | 'destination';
  access_hash_str: string;
  title: string | null;
  username: string | null;
  can_read: number;
  can_post: number;
  is_admin: number;
  is_owner: number;
  access_state: string;
  permission_detail: string;
  verify_error: string | null;
  last_verified_at: number | null;
  updated_at: number;
}

export const PROCESSED_STATUSES = [
  'completed',
  'skipped_service',
  'skipped_deleted',
  'skipped_too_large',
  'skipped_empty',
  'skipped_no_file',
  'skipped_unsupported_media',
  'skipped_restricted',
  'manually_resolved',
] as const;

export function isListChannelTitle(title: string | null | undefined): boolean {
  const t = String(title || '').trim().toLowerCase();
  return (
    t.endsWith(' list') ||
    t.endsWith(' (list)') ||
    t.endsWith(' [list]') ||
    t.includes(' image list') ||
    t.endsWith('_list')
  );
}

export function normalizeChannelId(val: string | number | bigint | null | undefined): number | null {
  const s = String(val ?? '').trim();
  if (!/^-?\d+$/.test(s)) return null;
  const raw = Number(s);
  if (!Number.isSafeInteger(raw)) return null;
  if (raw < -1000000000000) return raw;
  if (raw > 0) return -1000000000000 - raw;
  if (raw < 0) return raw;
  return null;
}

export function rawChannelIdFromMarked(markedId: number): bigint {
  const n = BigInt(markedId);
  if (n < -1000000000000n) {
    return -(n + 1000000000000n);
  }
  return n < 0n ? -n : n;
}

function databaseHasEncryptedRows(database: SqliteConnection): boolean {
  try {
    const columns = database.prepare('PRAGMA table_info(accounts)').all() as Array<{
      name: string;
    }>;
    const names = new Set(columns.map((c) => c.name));
    if (!names.has('api_hash') && !names.has('session_string')) return false;
    const rows = database
      .prepare('SELECT api_hash, session_string FROM accounts')
      .all() as Array<{ api_hash?: string; session_string?: string }>;
    return rows.some(
      (r) => isEncryptedSecret(r.api_hash) || isEncryptedSecret(r.session_string)
    );
  } catch {
    return false;
  }
}

class TeleManagerDatabase {
  private db!: SqliteConnection;
  private dataKey!: Buffer;
  private keyMissingForEncryptedDb = false;
  private opened = false;
  private cachedIntegrity = 'ok';
  private decryptedRowCache = new Map<string, { sig: string; record: AccountRecord }>();
  private migratedBackupSignatures = new Map<string, string>();
  private fts5Available = false;

  constructor() {
    ensureWorkspaceDirs();
    if (tryInitNodeSqliteSync()) {
      this.ensureOpen();
    }
  }

  public ensureOpen(): void {
    if (this.opened) return;
    ensureWorkspaceDirs();
    this.openAndInit();
    this.opened = true;
  }

  public flush(): void {
    if (this.opened && this.db) {
      this.db.flush();
    }
  }

  public close(): void {
    if (!this.opened || !this.db) return;
    try {
      this.db.flush();
    } catch {
      // ignore flush error during shutdown
    }
    try {
      this.db.close();
    } catch {
      // ignore close error during shutdown
    }
    this.opened = false;
  }

  private openAndInit(): void {
    this.decryptedRowCache.clear();
    this.db = openSqliteDatabase(DB_PATH);
    restrictPathMode(DB_PATH, 0o600);
    this.db.exec('PRAGMA busy_timeout = 30000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA journal_mode = DELETE;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();

    const hasEncrypted = databaseHasEncryptedRows(this.db);
    if (hasEncrypted && !hasConfiguredDataKey()) {
      // Never auto-generate and write a brand-new .mirrorgram-data-key when
      // encrypted account rows already exist in the database.
      this.keyMissingForEncryptedDb = true;
      this.dataKey = crypto.randomBytes(32);
      appendDiagnosticLog('WARN', 'db_key_missing_for_encrypted_rows', { db_path: DB_PATH });
    } else {
      this.keyMissingForEncryptedDb = false;
      this.dataKey = resolveDataKey({ allowCreate: !hasEncrypted });
      this.migratePlaintextAccountSecrets();
      this.migrateLegacyBackupCredentials();
    }

    try {
      const check = this.db.prepare('PRAGMA quick_check;').all() as Array<{ quick_check: string }>;
      this.cachedIntegrity = check.map((r) => r.quick_check).join(' | ') || 'ok';
    } catch {
      this.cachedIntegrity = 'unknown';
    }
    this.db.flush();
  }

  private refreshDataKeyIfRestored(): void {
    if (this.keyMissingForEncryptedDb && hasConfiguredDataKey()) {
      try {
        this.dataKey = resolveDataKey({ allowCreate: false });
        this.keyMissingForEncryptedDb = false;
        this.decryptedRowCache.clear();
      } catch {
        // Still missing or invalid
      }
    }
  }

  private decryptAccountSecret(
    value: string | null | undefined,
    purpose: SecretPurpose
  ): string {
    if (isVaultEncrypted(value)) {
      const masterKey = getMasterKeyFromEnv();
      if (!masterKey) {
        throw new Error(
          `Stored ${purpose} is locked with the MirrorGram vault (enc:v1:). ` +
            'Set MIRRORGRAM_MASTER_KEY or run `mirrorgram auth vault --decrypt`.'
        );
      }
      return decryptVaultValue(String(value), masterKey, purpose);
    }
    return decryptSecret(value, this.dataKey, purpose);
  }

  private decryptAccountRow(row: AccountRecord): AccountRecord {
    this.refreshDataKeyIfRestored();
    const envVaultKeyTag = getMasterKeyFromEnv() ? 'vault:set' : 'vault:unset';
    const sig = `${envVaultKeyTag}:${this.keyMissingForEncryptedDb ? 'missing' : 'ok'}:${row.updated_at}:${row.api_hash}:${row.session_string}:${row.account_status}:${row.status_detail}:${row.first_name}:${row.username}:${row.premium}`;
    const cached = this.decryptedRowCache.get(row.phone);
    if (cached && cached.sig === sig) {
      return cached.record;
    }

    try {
      const hasVaultSecret = isVaultEncrypted(row.api_hash) || isVaultEncrypted(row.session_string);
      if (
        !hasVaultSecret &&
        this.keyMissingForEncryptedDb &&
        (isEncryptedSecret(row.api_hash) || isEncryptedSecret(row.session_string))
      ) {
        throw new Error(
          'Encryption key (.mirrorgram-data-key) is missing. Restore your original .mirrorgram-data-key file or set MIRRORGRAM_DATA_KEY.'
        );
      }
      const apiHash = this.decryptAccountSecret(row.api_hash, 'api_hash');
      const sessionString = this.decryptAccountSecret(row.session_string, 'session_string');
      const record: AccountRecord = {
        ...row,
        api_hash: apiHash,
        session_string: sessionString,
        decryption_error: null,
      };
      this.decryptedRowCache.set(row.phone, { sig, record });
      return record;
    } catch (err) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Could not decrypt stored account credentials with current key.';
      const record: AccountRecord = {
        ...row,
        api_hash: '',
        session_string: '',
        account_status: 'logged_out',
        status_detail: msg,
        decryption_error: msg,
      };
      this.decryptedRowCache.set(row.phone, { sig, record });
      return record;
    }
  }

  /**
   * Migrates legacy plaintext credentials to authenticated encryption. The key
   * lives outside the database and is created once per installation.
   */
  private encryptPlaintextAccountRows(database: SqliteConnection): number {
    const columns = database.prepare('PRAGMA table_info(accounts)').all() as Array<{
      name: string;
    }>;
    const names = new Set(columns.map((column) => column.name));
    if (!names.has('phone') || !names.has('api_hash') || !names.has('session_string')) {
      return 0;
    }

    const rows = database
      .prepare('SELECT phone, api_hash, session_string FROM accounts')
      .all() as Array<{ phone: string; api_hash: string; session_string: string }>;
    const update = database.prepare(
      'UPDATE accounts SET api_hash = ?, session_string = ? WHERE phone = ?'
    );

    let migrated = 0;
    database.exec('BEGIN IMMEDIATE;');
    try {
      for (const row of rows) {
        if (
          (!row.api_hash || isEncryptedSecret(row.api_hash) || isVaultEncrypted(row.api_hash)) &&
          (!row.session_string ||
            isEncryptedSecret(row.session_string) ||
            isVaultEncrypted(row.session_string))
        ) {
          continue;
        }
        update.run(
          encryptSecret(row.api_hash, this.dataKey, 'api_hash'),
          encryptSecret(row.session_string, this.dataKey, 'session_string'),
          row.phone
        );
        migrated++;
      }
      database.exec('COMMIT;');
    } catch (err) {
      try {
        database.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
    return migrated;
  }

  private migratePlaintextAccountSecrets(): void {
    if (this.encryptPlaintextAccountRows(this.db) > 0) {
      // Rebuild once after migration so stale plaintext pages are not left in
      // free space inside the exported database file.
      try {
        this.db.exec('VACUUM;');
      } catch {
        // Encryption is already committed; VACUUM is defense-in-depth only.
      }
    }
  }

  /**
   * Older safety backups may contain plaintext accounts from before credential
   * encryption was enabled. Migrate those files with the installation key so a
   * downloaded legacy backup does not bypass encryption of the live database.
   * Preserves original file timestamps (atime/mtime) so backup sorting and retention stay intact.
   */
  public migrateLegacyBackupCredentials(): void {
    if (this.keyMissingForEncryptedDb) return;
    ensureWorkspaceDirs();
    for (const filename of fs.readdirSync(DB_BACKUP_DIR)) {
      if (!filename.endsWith('.db')) continue;
      const fullPath = path.join(DB_BACKUP_DIR, filename);
      let prevStat: fs.Stats | null = null;
      try {
        prevStat = fs.statSync(fullPath);
      } catch {
        continue;
      }
      const fileSig = `${prevStat.size}:${Math.floor(prevStat.mtimeMs)}`;
      if (this.migratedBackupSignatures.get(filename) === fileSig) {
        continue;
      }

      let backup: SqliteConnection | null = null;
      try {
        backup = openSqliteDatabase(fullPath);
        backup.exec('PRAGMA busy_timeout = 2000;');
        if (this.encryptPlaintextAccountRows(backup) > 0) {
          try {
            backup.exec('VACUUM;');
          } catch {
            // Keep the encrypted row values even if a full rebuild is not possible.
          }
          backup.flush();
          restrictPathMode(fullPath, 0o600);
          appendDiagnosticLog('INFO', 'legacy_backup_credentials_encrypted', { filename });
        }
      } catch {
        // Ignore malformed/unrelated SQLite files
      } finally {
        try {
          backup?.close();
        } catch {
          // ignore close errors
        }
        if (prevStat) {
          try {
            fs.utimesSync(fullPath, prevStat.atime, prevStat.mtime);
            const afterStat = fs.statSync(fullPath);
            this.migratedBackupSignatures.set(
              filename,
              `${afterStat.size}:${Math.floor(afterStat.mtimeMs)}`
            );
          } catch {
            // ignore utimes error
          }
        }
      }
    }
  }

  public runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        phone TEXT PRIMARY KEY,
        api_id INTEGER NOT NULL,
        api_hash TEXT NOT NULL,
        session_string TEXT NOT NULL DEFAULT '',
        username TEXT,
        first_name TEXT,
        session_name TEXT,
        account_status TEXT,
        status_detail TEXT,
        last_checked_at REAL,
        premium INTEGER NOT NULL DEFAULT 0,
        created_at REAL NOT NULL DEFAULT 0,
        updated_at REAL NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS channels (
        channel_id INTEGER NOT NULL,
        title TEXT NOT NULL,
        channel_type TEXT NOT NULL CHECK(channel_type IN ('source', 'destination')),
        username TEXT,
        active INTEGER NOT NULL DEFAULT 1,
        is_completed INTEGER NOT NULL DEFAULT 0,
        noforwards INTEGER NOT NULL DEFAULT 0,
        last_verified_at REAL,
        created_at REAL NOT NULL DEFAULT 0,
        updated_at REAL NOT NULL DEFAULT 0,
        PRIMARY KEY(channel_id, channel_type)
      );
      CREATE TABLE IF NOT EXISTS channel_access (
        account_phone TEXT NOT NULL,
        channel_id INTEGER NOT NULL,
        channel_type TEXT NOT NULL CHECK(channel_type IN ('source', 'destination')),
        access_hash INTEGER NOT NULL,
        title TEXT,
        username TEXT,
        can_read INTEGER NOT NULL DEFAULT 1,
        can_post INTEGER NOT NULL DEFAULT 0,
        is_admin INTEGER NOT NULL DEFAULT 0,
        is_owner INTEGER NOT NULL DEFAULT 0,
        access_state TEXT NOT NULL DEFAULT 'unknown',
        permission_detail TEXT NOT NULL DEFAULT '{}',
        verify_error TEXT,
        last_verified_at REAL,
        updated_at REAL NOT NULL,
        PRIMARY KEY(account_phone, channel_id, channel_type),
        FOREIGN KEY(account_phone) REFERENCES accounts(phone) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS transfer_history (
        source_id INTEGER NOT NULL,
        dest_id INTEGER NOT NULL,
        msg_id INTEGER NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        timestamp REAL NOT NULL,
        dest_msg_id INTEGER,
        method TEXT,
        account_phone TEXT,
        source_fingerprint TEXT,
        dest_fingerprint TEXT,
        verified_at REAL,
        PRIMARY KEY(source_id, dest_id, msg_id)
      );
      CREATE TABLE IF NOT EXISTS cursors (
        source_id INTEGER NOT NULL,
        dest_id INTEGER NOT NULL,
        last_scanned_id INTEGER NOT NULL DEFAULT 0,
        updated_at REAL NOT NULL,
        last_verified_id INTEGER,
        verified_at REAL,
        completed INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(source_id, dest_id)
      );
      CREATE TABLE IF NOT EXISTS channel_links (
        source_id INTEGER NOT NULL,
        dest_id INTEGER NOT NULL,
        relation TEXT NOT NULL CHECK(relation IN ('backup', 'image_list')),
        created_at REAL NOT NULL,
        updated_at REAL NOT NULL,
        PRIMARY KEY(source_id, dest_id, relation)
      );
      CREATE TABLE IF NOT EXISTS downloads (
        channel_id INTEGER NOT NULL,
        msg_id INTEGER NOT NULL,
        file_path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        media_type TEXT NOT NULL DEFAULT 'doc',
        status TEXT NOT NULL DEFAULT 'completed',
        updated_at REAL NOT NULL,
        PRIMARY KEY(channel_id, msg_id)
      );
      CREATE TABLE IF NOT EXISTS contact_groups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT UNIQUE NOT NULL,
        description TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS contact_group_members (
        group_id INTEGER NOT NULL,
        user_id TEXT NOT NULL,
        username TEXT,
        first_name TEXT,
        last_name TEXT,
        phone TEXT,
        is_mutual INTEGER DEFAULT 0,
        added_at TEXT NOT NULL,
        PRIMARY KEY (group_id, user_id),
        FOREIGN KEY (group_id) REFERENCES contact_groups(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS broadcast_campaigns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT,
        target_summary TEXT NOT NULL,
        message_template TEXT NOT NULL,
        media_path TEXT,
        status TEXT NOT NULL,
        total_count INTEGER DEFAULT 0,
        sent_count INTEGER DEFAULT 0,
        skipped_count INTEGER DEFAULT 0,
        failed_count INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS broadcast_recipients (
        campaign_id INTEGER NOT NULL,
        user_id TEXT NOT NULL,
        display_name TEXT,
        status TEXT NOT NULL,
        error_reason TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (campaign_id, user_id),
        FOREIGN KEY (campaign_id) REFERENCES broadcast_campaigns(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS away_cooldowns (
        user_id TEXT PRIMARY KEY,
        display_name TEXT,
        last_replied_at TEXT NOT NULL,
        reply_count INTEGER DEFAULT 1
      );
      CREATE TABLE IF NOT EXISTS away_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        display_name TEXT,
        incoming_preview TEXT,
        replied_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_transcripts (
        chat_id TEXT NOT NULL,
        msg_id INTEGER NOT NULL,
        source_type TEXT NOT NULL,
        language TEXT,
        model TEXT,
        transcript TEXT NOT NULL,
        duration_sec REAL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (chat_id, msg_id)
      );
      CREATE TABLE IF NOT EXISTS ai_archive_messages (
        chat_id TEXT NOT NULL,
        chat_title TEXT,
        msg_id INTEGER NOT NULL,
        date_iso TEXT NOT NULL,
        sender_name TEXT,
        text_content TEXT NOT NULL,
        media_type TEXT,
        link TEXT,
        PRIMARY KEY (chat_id, msg_id)
      );
      CREATE TABLE IF NOT EXISTS ai_model_health (
        model_id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        cooldown_until TEXT,
        last_error_code TEXT,
        avg_latency_ms INTEGER,
        last_success_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ai_usage_stats (
        date_key TEXT NOT NULL,
        model_id TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        thought_tokens INTEGER NOT NULL DEFAULT 0,
        local_saved_requests INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (date_key, model_id)
      );
      CREATE TABLE IF NOT EXISTS assistant_prompt_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        prompt TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_transfer_lookup ON transfer_history (source_id, dest_id, status);
      CREATE INDEX IF NOT EXISTS idx_transfer_method ON transfer_history (source_id, dest_id, method);
      CREATE INDEX IF NOT EXISTS idx_channel_links_source ON channel_links (source_id, relation);
      CREATE INDEX IF NOT EXISTS idx_downloads_status ON downloads (channel_id, status);
      CREATE INDEX IF NOT EXISTS idx_contact_group_members_group ON contact_group_members (group_id);
      CREATE INDEX IF NOT EXISTS idx_broadcast_recipients_status ON broadcast_recipients (campaign_id, status);
      CREATE INDEX IF NOT EXISTS idx_away_log_user ON away_log (user_id, replied_at);
      CREATE INDEX IF NOT EXISTS idx_ai_archive_chat_date ON ai_archive_messages (chat_id, date_iso);
      CREATE INDEX IF NOT EXISTS idx_ai_transcripts_created ON ai_transcripts (created_at);
    `);

    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS ai_archive_fts USING fts5(
          text_content,
          chat_title,
          sender_name,
          chat_id UNINDEXED,
          msg_id UNINDEXED
        );
      `);
      this.fts5Available = true;
    } catch {
      this.fts5Available = false;
    }

    // Backwards-compatible column migrations matching Python Telethon suite
    this.ensureColumn('accounts', 'session_string', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('accounts', 'username', 'TEXT');
    this.ensureColumn('accounts', 'first_name', 'TEXT');
    this.ensureColumn('accounts', 'session_name', 'TEXT');
    this.ensureColumn('accounts', 'account_status', 'TEXT');
    this.ensureColumn('accounts', 'status_detail', 'TEXT');
    this.ensureColumn('accounts', 'last_checked_at', 'REAL');
    this.ensureColumn('accounts', 'premium', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('accounts', 'created_at', 'REAL NOT NULL DEFAULT 0');
    this.ensureColumn('accounts', 'updated_at', 'REAL NOT NULL DEFAULT 0');
    this.ensureColumn('accounts', 'telegram_user_id', 'TEXT');

    this.ensureColumn('channels', 'username', 'TEXT');
    this.ensureColumn('channels', 'active', 'INTEGER NOT NULL DEFAULT 1');
    this.ensureColumn('channels', 'is_completed', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('channels', 'noforwards', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('channels', 'last_verified_at', 'REAL');
    this.ensureColumn('channels', 'created_at', 'REAL NOT NULL DEFAULT 0');
    this.ensureColumn('channels', 'updated_at', 'REAL NOT NULL DEFAULT 0');

    this.ensureColumn('channel_access', 'can_read', 'INTEGER NOT NULL DEFAULT 1');
    this.ensureColumn('channel_access', 'can_post', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('channel_access', 'is_admin', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('channel_access', 'is_owner', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('channel_access', 'access_state', "TEXT NOT NULL DEFAULT 'unknown'");
    this.ensureColumn('channel_access', 'permission_detail', "TEXT NOT NULL DEFAULT '{}'");
    this.ensureColumn('channel_access', 'verify_error', 'TEXT');
    this.ensureColumn('channel_access', 'last_verified_at', 'REAL');

    this.ensureColumn('transfer_history', 'dest_msg_id', 'INTEGER');
    this.ensureColumn('transfer_history', 'method', 'TEXT');
    this.ensureColumn('transfer_history', 'account_phone', 'TEXT');
    this.ensureColumn('transfer_history', 'source_fingerprint', 'TEXT');
    this.ensureColumn('transfer_history', 'dest_fingerprint', 'TEXT');
    this.ensureColumn('transfer_history', 'verified_at', 'REAL');

    this.ensureColumn('cursors', 'last_verified_id', 'INTEGER');
    this.ensureColumn('cursors', 'verified_at', 'REAL');
    this.ensureColumn('cursors', 'completed', 'INTEGER NOT NULL DEFAULT 0');

    // Additive metadata columns for lossless --resume personalization
    this.ensureColumn('broadcast_recipients', 'username', 'TEXT');
    this.ensureColumn('broadcast_recipients', 'first_name', 'TEXT');
    this.ensureColumn('broadcast_recipients', 'last_name', 'TEXT');
  }

  public createSafetyBackup(label = 'manual'): DbBackupFile {
    ensureWorkspaceDirs();
    this.flush();
    const safeLabel = String(label || 'manual').replace(/[^a-zA-Z0-9_-]/g, '_');
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 17);
    let filename = `tele_manager_${safeLabel}_${stamp}.db`;
    let target = path.join(DB_BACKUP_DIR, filename);
    let collision = 1;
    while (fs.existsSync(target)) {
      filename = `tele_manager_${safeLabel}_${stamp}_${collision}.db`;
      target = path.join(DB_BACKUP_DIR, filename);
      collision++;
    }

    fs.copyFileSync(DB_PATH, target);
    restrictPathMode(target, 0o600);

    // Keep most recent 25 backups while always protecting the newest before_import and before_repair snapshots
    const files = this.listBackups();
    if (files.length > 25) {
      const protectedNames = new Set<string>();
      const newestImport = files.find((f) => f.filename.startsWith('tele_manager_before_import_'));
      const newestRepair = files.find((f) => f.filename.startsWith('tele_manager_before_repair_'));
      if (newestImport) protectedNames.add(newestImport.filename);
      if (newestRepair) protectedNames.add(newestRepair.filename);

      const keep = new Set<string>(protectedNames);
      for (const f of files) {
        if (keep.size >= 25) break;
        keep.add(f.filename);
      }

      for (const f of files) {
        if (!keep.has(f.filename)) {
          try {
            fs.unlinkSync(path.join(DB_BACKUP_DIR, f.filename));
            this.migratedBackupSignatures.delete(f.filename);
          } catch {
            // ignore
          }
        }
      }
    }

    const stat = fs.statSync(target);
    appendDiagnosticLog('INFO', 'db_safety_backup_created', { filename, size_bytes: stat.size });
    return { filename, size_bytes: stat.size, created_at: Math.floor(stat.mtimeMs / 1000) };
  }

  public listBackups(): DbBackupFile[] {
    ensureWorkspaceDirs();
    return fs
      .readdirSync(DB_BACKUP_DIR)
      .filter((f) => f.endsWith('.db'))
      .map((filename) => {
        const st = fs.statSync(path.join(DB_BACKUP_DIR, filename));
        return {
          filename,
          size_bytes: st.size,
          created_at: Math.floor(st.mtimeMs / 1000),
          _mtimeMs: st.mtimeMs,
        };
      })
      .sort((a, b) => b._mtimeMs - a._mtimeMs || b.filename.localeCompare(a.filename))
      .map(({ filename, size_bytes, created_at }) => ({ filename, size_bytes, created_at }));
  }

  public verifyIntegrity(): { ok: boolean; detail: string } {
    try {
      const rows = this.db.prepare('PRAGMA integrity_check;').all() as Array<{
        integrity_check: string;
      }>;
      const detail = rows.map((r) => r.integrity_check).join(' | ');
      const ok = detail.trim().toLowerCase() === 'ok';
      this.cachedIntegrity = ok ? 'ok' : detail;
      return { ok, detail };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.cachedIntegrity = detail;
      return { ok: false, detail };
    }
  }

  public runIntegrityAndRepair(): { ok: boolean; detail: string } {
    let initialDetail = 'ok';
    let initialOk = true;
    try {
      const rows = this.db.prepare('PRAGMA integrity_check;').all() as Array<{
        integrity_check: string;
      }>;
      initialDetail = rows.map((r) => r.integrity_check).join(' | ');
      initialOk = initialDetail.trim().toLowerCase() === 'ok';
    } catch (err) {
      initialOk = false;
      initialDetail = err instanceof Error ? err.message : String(err);
    }

    this.createSafetyBackup('before_repair');

    const maintenanceErrors: string[] = [];
    try {
      this.db.exec('REINDEX;');
    } catch (err) {
      maintenanceErrors.push(`REINDEX: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (initialOk && maintenanceErrors.length === 0) {
      try {
        this.db.exec('VACUUM;');
      } catch (err) {
        maintenanceErrors.push(`VACUUM: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    let finalDetail = initialDetail;
    let finalOk = initialOk && maintenanceErrors.length === 0;
    try {
      const rows = this.db.prepare('PRAGMA integrity_check;').all() as Array<{
        integrity_check: string;
      }>;
      finalDetail = rows.map((r) => r.integrity_check).join(' | ');
      finalOk = finalDetail.trim().toLowerCase() === 'ok' && maintenanceErrors.length === 0;
    } catch (err) {
      finalOk = false;
      finalDetail = err instanceof Error ? err.message : String(err);
    }

    if (maintenanceErrors.length > 0) {
      finalDetail = `${finalDetail} (${maintenanceErrors.join('; ')})`;
    }
    this.cachedIntegrity = finalOk ? 'ok' : finalDetail;
    appendDiagnosticLog('INFO', 'db_integrity_check', { ok: finalOk, detail: finalDetail });
    return { ok: finalOk, detail: finalDetail };
  }

  /**
   * Validates an uploaded SQLite database, verifies that any encrypted account rows can be
   * decrypted with the current installation key, creates a safety backup, swaps it in,
   * and rolls back to the safety backup if any step fails.
   */
  public importDatabaseFile(tempUploadPath: string): { accounts: number; channels: number; history: number } {
    this.refreshDataKeyIfRestored();
    const probe = openSqliteDatabase(tempUploadPath, { readOnly: true });
    try {
      const check = probe.prepare('PRAGMA integrity_check;').all() as Array<{ integrity_check: string }>;
      const status = check.map((r) => r.integrity_check).join(' | ');
      if (status.trim().toLowerCase() !== 'ok') {
        throw new Error(`Uploaded database failed integrity check: ${status}`);
      }

      // Verify that encrypted account rows in the uploaded DB can be decrypted before swapping it in
      const cols = probe.prepare('PRAGMA table_info(accounts)').all() as Array<{ name: string }>;
      const colNames = new Set(cols.map((c) => c.name));
      if (colNames.has('api_hash') && colNames.has('session_string')) {
        const rows = probe
          .prepare('SELECT phone, api_hash, session_string FROM accounts')
          .all() as Array<{ phone: string; api_hash: string; session_string: string }>;
        for (const r of rows) {
          if (isEncryptedSecret(r.api_hash) || isEncryptedSecret(r.session_string)) {
            if (this.keyMissingForEncryptedDb) {
              throw new Error(
                'Cannot import encrypted database while .mirrorgram-data-key is missing. Restore the matching .mirrorgram-data-key file or set MIRRORGRAM_DATA_KEY first.'
              );
            }
            try {
              if (r.api_hash) decryptSecret(r.api_hash, this.dataKey, 'api_hash');
              if (r.session_string) decryptSecret(r.session_string, this.dataKey, 'session_string');
            } catch {
              throw new Error(
                `Uploaded database contains account credentials (${maskPhone(r.phone)}) encrypted with a different key. ` +
                  'Copy the matching .mirrorgram-data-key file from that installation (or set MIRRORGRAM_DATA_KEY) before importing.'
              );
            }
          }
        }
      }
    } finally {
      probe.close();
    }

    const safetyBackup = this.createSafetyBackup('before_import');
    const safetyBackupPath = path.join(DB_BACKUP_DIR, safetyBackup.filename);
    this.db.close();
    try {
      fs.copyFileSync(tempUploadPath, DB_PATH);
      restrictPathMode(DB_PATH, 0o600);
      this.openAndInit();
    } catch (err) {
      try {
        this.db?.close();
      } catch {
        // ignore
      }
      if (fs.existsSync(safetyBackupPath)) {
        try {
          fs.copyFileSync(safetyBackupPath, DB_PATH);
          restrictPathMode(DB_PATH, 0o600);
        } catch {
          // ignore restore copy error
        }
      }
      this.openAndInit();
      throw err;
    }

    const stats = this.getStats();
    appendDiagnosticLog('INFO', 'db_imported', {
      accounts: stats.accounts,
      channels: stats.channels,
      transfer_history: stats.transfer_history,
    });
    return {
      accounts: stats.accounts,
      channels: stats.channels,
      history: stats.transfer_history,
    };
  }

  public getStats() {
    const count = (table: string, where = '') =>
      Number(
        (this.db.prepare(`SELECT COUNT(*) AS c FROM ${table}${where ? ` WHERE ${where}` : ''}`).get() as { c: number })
          ?.c || 0
      );
    const size_bytes = fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH).size : 0;
    return {
      path: DB_PATH,
      size_bytes,
      accounts: count('accounts'),
      channels: count('channels', 'active = 1'),
      channel_access: count('channel_access'),
      transfer_history: count('transfer_history'),
      cursors: count('cursors'),
      integrity: this.cachedIntegrity || 'ok',
    };
  }

  // ---------------- ACCOUNTS ----------------

  public listAccountsRaw(): AccountRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM accounts ORDER BY first_name COLLATE NOCASE, phone')
      .all() as unknown as AccountRecord[];
    return rows.map((row) => this.decryptAccountRow(row));
  }

  public getAccountRaw(phone: string): AccountRecord | null {
    const normalized = normalizePhoneNumber(phone);
    let row = this.db
      .prepare('SELECT * FROM accounts WHERE phone = ? LIMIT 1')
      .get(normalized) as AccountRecord | undefined;
    if (!row && normalized !== phone) {
      row = this.db
        .prepare('SELECT * FROM accounts WHERE phone = ? LIMIT 1')
        .get(phone) as AccountRecord | undefined;
    }
    return row ? this.decryptAccountRow(row) : null;
  }

  public getAccountByTelegramUserId(telegramUserId: string | number | bigint): AccountRecord | null {
    const cleanId = String(telegramUserId ?? '').trim();
    if (!cleanId) return null;
    const row = this.db
      .prepare('SELECT * FROM accounts WHERE telegram_user_id = ? LIMIT 1')
      .get(cleanId) as AccountRecord | undefined;
    return row ? this.decryptAccountRow(row) : null;
  }

  public listSavedTelegramUserIds(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const acc of this.listAccountsRaw()) {
      if (acc.decryption_error || acc.account_status === 'logged_out') continue;
      if (!acc.session_string || !acc.session_string.trim()) continue;
      const uid = String(acc.telegram_user_id || '').trim();
      if (/^\d+$/.test(uid) && !seen.has(uid)) {
        seen.add(uid);
        out.push(uid);
      }
    }
    return out;
  }

  public listAccountsDTO(): AccountDTO[] {
    return this.listAccountsRaw().map((a) => ({
      phone: a.phone,
      masked_phone: maskPhone(a.phone),
      telegram_user_id: a.telegram_user_id || null,
      api_id: a.api_id,
      username: a.username,
      first_name: a.first_name,
      account_status: (a.account_status as AccountDTO['account_status']) || 'unknown',
      status_detail: a.status_detail,
      last_checked_at: a.last_checked_at,
      premium: a.premium || 0,
      created_at: a.created_at || 0,
      updated_at: a.updated_at || 0,
      has_session: Boolean(!a.decryption_error && a.session_string && a.session_string.trim().length > 0),
    }));
  }

  public upsertAccount(params: {
    phone: string;
    api_id: number;
    api_hash: string;
    session_string: string;
    username?: string | null;
    first_name?: string | null;
    premium?: boolean;
    telegram_user_id?: string | null;
  }): void {
    this.refreshDataKeyIfRestored();
    if (this.keyMissingForEncryptedDb) {
      throw new Error(
        'Cannot save account while .mirrorgram-data-key is missing for existing encrypted accounts. Restore .mirrorgram-data-key or remove the unreadable accounts first.'
      );
    }
    const rawPhone = String(params.phone || '').trim();
    const isSyntheticId = rawPhone.startsWith('tg:');
    const normalizedPhone = isSyntheticId ? rawPhone : normalizePhoneNumber(rawPhone) || rawPhone;
    const cleanUserId = params.telegram_user_id ? String(params.telegram_user_id).trim() || null : null;
    const now = Date.now() / 1000;
    const vaultPass = getMasterKeyFromEnv();
    const useVault = this.isVaultEnabledAnywhere() && Boolean(vaultPass);
    const encryptedApiHash = useVault
      ? encryptVaultValue(params.api_hash, vaultPass!, 'api_hash')
      : encryptSecret(params.api_hash, this.dataKey, 'api_hash');
    const encryptedSession = useVault
      ? encryptVaultValue(params.session_string, vaultPass!, 'session_string')
      : encryptSecret(params.session_string, this.dataKey, 'session_string');

    registerActiveSecretForRedaction(params.api_hash);
    registerActiveSecretForRedaction(params.session_string);

    const displacedPhones = new Set<string>();

    this.runInTransaction(() => {
      if (!isSyntheticId && normalizedPhone !== rawPhone) {
        // Migrate any duplicate unnormalized row for the same phone number
        this.db
          .prepare('UPDATE channel_access SET account_phone = ? WHERE account_phone = ?')
          .run(normalizedPhone, rawPhone);
        this.db
          .prepare('DELETE FROM accounts WHERE phone = ?')
          .run(rawPhone);
        displacedPhones.add(rawPhone);
      }

      if (cleanUserId) {
        const existingByUid = this.db
          .prepare('SELECT phone FROM accounts WHERE telegram_user_id = ?')
          .all(cleanUserId) as Array<{ phone: string }>;
        for (const row of existingByUid) {
          if (row.phone && row.phone !== normalizedPhone) {
            this.db
              .prepare('UPDATE OR IGNORE channel_access SET account_phone = ? WHERE account_phone = ?')
              .run(normalizedPhone, row.phone);
            this.db
              .prepare('DELETE FROM channel_access WHERE account_phone = ?')
              .run(row.phone);
            this.db
              .prepare('DELETE FROM accounts WHERE phone = ?')
              .run(row.phone);
            displacedPhones.add(row.phone);
          }
        }
      }

      this.db
        .prepare(
          `INSERT INTO accounts
            (phone, api_id, api_hash, session_string, username, first_name, account_status, status_detail, last_checked_at, premium, created_at, updated_at, telegram_user_id)
           VALUES (?, ?, ?, ?, ?, ?, 'active', '', ?, ?, ?, ?, ?)
           ON CONFLICT(phone) DO UPDATE SET
             api_id = excluded.api_id,
             api_hash = excluded.api_hash,
             session_string = excluded.session_string,
             username = excluded.username,
             first_name = excluded.first_name,
             account_status = 'active',
             status_detail = '',
             last_checked_at = excluded.last_checked_at,
             premium = excluded.premium,
             updated_at = excluded.updated_at,
             telegram_user_id = COALESCE(excluded.telegram_user_id, accounts.telegram_user_id)`
        )
        .run(
          normalizedPhone,
          params.api_id,
          encryptedApiHash,
          encryptedSession,
          params.username || null,
          params.first_name || null,
          now,
          params.premium ? 1 : 0,
          now,
          now,
          cleanUserId
        );
    });
    this.decryptedRowCache.delete(normalizedPhone);
    for (const oldPhone of displacedPhones) {
      this.decryptedRowCache.delete(oldPhone);
    }
  }

  public updateAccountHealth(
    phone: string,
    status: 'active' | 'logged_out' | 'unreachable',
    detail: string,
    premium = false,
    profile?: { username?: string | null; first_name?: string | null }
  ): void {
    const normalized = normalizePhoneNumber(phone) || phone;
    const now = Date.now() / 1000;
    if (profile) {
      this.db
        .prepare(
          `UPDATE accounts
           SET account_status = ?, status_detail = ?, last_checked_at = ?, premium = ?,
               username = COALESCE(?, username), first_name = COALESCE(?, first_name), updated_at = ?
           WHERE phone = ? OR phone = ?`
        )
        .run(
          status,
          detail.slice(0, 500),
          now,
          premium ? 1 : 0,
          profile.username ?? null,
          profile.first_name ?? null,
          now,
          normalized,
          phone
        );
    } else {
      this.db
        .prepare(
          `UPDATE accounts
           SET account_status = ?, status_detail = ?, last_checked_at = ?, premium = ?, updated_at = ?
           WHERE phone = ? OR phone = ?`
        )
        .run(status, detail.slice(0, 500), now, premium ? 1 : 0, now, normalized, phone);
    }
    this.decryptedRowCache.delete(normalized);
    this.decryptedRowCache.delete(phone);
  }

  public deleteAccount(phone: string): void {
    const normalized = normalizePhoneNumber(phone) || phone;
    this.db.prepare('DELETE FROM accounts WHERE phone = ? OR phone = ?').run(normalized, phone);
    this.decryptedRowCache.delete(normalized);
    this.decryptedRowCache.delete(phone);

    // If no encrypted accounts remain, allow a fresh key to be created if key was missing
    if (this.keyMissingForEncryptedDb && !databaseHasEncryptedRows(this.db)) {
      this.keyMissingForEncryptedDb = false;
      this.dataKey = resolveDataKey({ allowCreate: true });
    }

    // Also purge the deleted account's session from existing safety backup files
    try {
      if (fs.existsSync(DB_BACKUP_DIR)) {
        for (const filename of fs.readdirSync(DB_BACKUP_DIR)) {
          if (!filename.endsWith('.db')) continue;
          const fullPath = path.join(DB_BACKUP_DIR, filename);
          let prevStat: fs.Stats | null = null;
          let backup: SqliteConnection | null = null;
          try {
            prevStat = fs.statSync(fullPath);
            backup = openSqliteDatabase(fullPath);
            const res = backup
              .prepare('DELETE FROM accounts WHERE phone = ? OR phone = ?')
              .run(normalized, phone);
            if (Number(res.changes || 0) > 0) {
              try {
                backup.exec('VACUUM;');
              } catch {
                // ignore
              }
              backup.flush();
              restrictPathMode(fullPath, 0o600);
            }
          } catch {
            // ignore
          } finally {
            try {
              backup?.close();
            } catch {
              // ignore
            }
            if (prevStat) {
              try {
                fs.utimesSync(fullPath, prevStat.atime, prevStat.mtime);
              } catch {
                // ignore
              }
            }
          }
        }
      }
    } catch {
      // ignore backup purge errors
    }
  }

  // ---------------- CHANNELS & ACCESS ----------------

  public addChannel(
    channelId: number,
    title: string,
    channelType: 'source' | 'destination',
    username?: string | null
  ): void {
    const now = Date.now() / 1000;
    this.db
      .prepare(
        `INSERT INTO channels (channel_id, title, channel_type, username, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(channel_id, channel_type) DO UPDATE SET
           title = excluded.title,
           username = COALESCE(excluded.username, channels.username),
           active = 1,
           updated_at = excluded.updated_at`
      )
      .run(channelId, title || 'Untitled Channel', channelType, username || null, now, now);
  }

  public setChannelNoForwards(channelId: number, noforwards: boolean): void {
    const now = Date.now() / 1000;
    this.db
      .prepare('UPDATE channels SET noforwards = ?, updated_at = ? WHERE channel_id = ?')
      .run(noforwards ? 1 : 0, now, channelId);
  }

  public getChannel(channelId: number, channelType?: 'source' | 'destination'): RawChannelRecord | null {
    if (channelType) {
      const row = this.db
        .prepare('SELECT * FROM channels WHERE channel_id = ? AND channel_type = ? AND active = 1 LIMIT 1')
        .get(channelId, channelType) as RawChannelRecord | undefined;
      return row || null;
    }
    const row = this.db
      .prepare('SELECT * FROM channels WHERE channel_id = ? AND active = 1 LIMIT 1')
      .get(channelId) as RawChannelRecord | undefined;
    return row || null;
  }

  public listChannelsRaw(channelType?: 'source' | 'destination'): RawChannelRecord[] {
    if (channelType) {
      return this.db
        .prepare('SELECT * FROM channels WHERE channel_type = ? AND active = 1 ORDER BY title COLLATE NOCASE')
        .all(channelType) as unknown as RawChannelRecord[];
    }
    return this.db
      .prepare('SELECT * FROM channels WHERE active = 1 ORDER BY channel_type, title COLLATE NOCASE')
      .all() as unknown as RawChannelRecord[];
  }

  public linkChannels(
    sourceId: number,
    destId: number,
    relation: 'backup' | 'image_list'
  ): void {
    if (!Number.isSafeInteger(sourceId) || !Number.isSafeInteger(destId)) return;
    const now = Date.now() / 1000;
    this.db
      .prepare(
        `INSERT INTO channel_links (source_id, dest_id, relation, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(source_id, dest_id, relation) DO UPDATE SET updated_at = excluded.updated_at`
      )
      .run(sourceId, destId, relation, now, now);
  }

  public getLinkedChannels(
    sourceId: number,
    relation: 'backup' | 'image_list'
  ): RawChannelRecord[] {
    return this.db
      .prepare(
        `SELECT c.* FROM channel_links l
         JOIN channels c ON c.channel_id = l.dest_id AND c.channel_type = 'destination'
         WHERE l.source_id = ? AND l.relation = ? AND c.active = 1
         ORDER BY l.updated_at DESC, c.title COLLATE NOCASE`
      )
      .all(sourceId, relation) as unknown as RawChannelRecord[];
  }

  private getImageListChannelIds(): Set<number> {
    const explicit = this.db
      .prepare(`SELECT dest_id FROM channel_links WHERE relation = 'image_list'`)
      .all() as Array<{ dest_id: number }>;
    const ids = new Set<number>(explicit.map((r) => Number(r.dest_id)));

    // Legacy fallback: only treat an unlinked destination channel as a list channel
    // if it has a cursor indexing FROM another destination channel AND a list title.
    const legacyRows = this.db
      .prepare(
        `SELECT d.channel_id, d.title
         FROM cursors cur
         JOIN channels src ON src.channel_id = cur.source_id AND src.channel_type = 'destination' AND src.active = 1
         JOIN channels d ON d.channel_id = cur.dest_id AND d.channel_type = 'destination' AND d.active = 1`
      )
      .all() as Array<{ channel_id: number; title: string }>;
    for (const row of legacyRows) {
      if (isListChannelTitle(row.title)) {
        ids.add(Number(row.channel_id));
      }
    }
    return ids;
  }

  /**
   * Destinations that have an explicit relationship to this source through a
   * prior link or backup cursor. Title-only matches are intentionally excluded.
   */
  public getKnownListChannels(parentId: number): RawChannelRecord[] {
    const linked = this.getLinkedChannels(parentId, 'image_list');
    if (linked.length > 0) return linked;
    const legacy = this.findAssociatedListChannel(parentId);
    return legacy ? [legacy] : [];
  }

  public getKnownBackupDestinations(sourceId: number): RawChannelRecord[] {
    const byId = new Map<number, RawChannelRecord>();
    for (const channel of this.getLinkedChannels(sourceId, 'backup')) {
      byId.set(channel.channel_id, channel);
    }
    const listIds = this.getImageListChannelIds();
    const cursorRows = this.db
      .prepare('SELECT dest_id FROM cursors WHERE source_id = ?')
      .all(sourceId) as Array<{ dest_id: number }>;
    for (const row of cursorRows) {
      if (byId.has(row.dest_id) || listIds.has(row.dest_id)) continue;
      const channel = this.getChannel(row.dest_id, 'destination');
      if (channel) byId.set(channel.channel_id, channel);
    }
    return [...byId.values()];
  }

  public setPairCompleted(sourceId: number, destId: number, isCompleted: boolean): void {
    const now = Date.now() / 1000;
    this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO cursors (source_id, dest_id, last_scanned_id, updated_at, completed)
           VALUES (?, ?, 0, ?, ?)
           ON CONFLICT(source_id, dest_id) DO UPDATE SET
             completed = excluded.completed,
             updated_at = excluded.updated_at`
        )
        .run(sourceId, destId, now, isCompleted ? 1 : 0);

      // Mark destination channel completed only when all its backup cursors are completed
      const pendingRow = this.db
        .prepare('SELECT 1 FROM cursors WHERE dest_id = ? AND completed = 0 LIMIT 1')
        .get(destId);
      const allCompleted = isCompleted && !pendingRow;
      this.db
        .prepare(
          `UPDATE channels SET is_completed = ?, updated_at = ?
           WHERE channel_id = ? AND channel_type = 'destination'`
        )
        .run(allCompleted ? 1 : 0, now, destId);
    });
  }

  public setChannelCompleted(channelId: number, isCompleted: boolean): void {
    const now = Date.now() / 1000;
    this.runInTransaction(() => {
      this.db
        .prepare('UPDATE cursors SET completed = ?, updated_at = ? WHERE dest_id = ?')
        .run(isCompleted ? 1 : 0, now, channelId);
      this.db
        .prepare(
          `UPDATE channels SET is_completed = ?, updated_at = ?
           WHERE channel_id = ? AND channel_type = 'destination'`
        )
        .run(isCompleted ? 1 : 0, now, channelId);
    });
  }

  public removeChannel(channelId: number, channelType: 'source' | 'destination'): void {
    this.db
      .prepare('UPDATE channels SET active = 0, updated_at = ? WHERE channel_id = ? AND channel_type = ?')
      .run(Date.now() / 1000, channelId, channelType);
  }

  public changeChannelType(
    channelId: number,
    oldType: 'source' | 'destination',
    newType: 'source' | 'destination'
  ): void {
    if (oldType === newType) return;
    this.runInTransaction(() => {
      const row = this.db
        .prepare('SELECT * FROM channels WHERE channel_id = ? AND channel_type = ? AND active = 1')
        .get(channelId, oldType) as RawChannelRecord | undefined;
      if (!row) throw new Error('Active channel not found.');

      const existing = this.db
        .prepare('SELECT 1 FROM channels WHERE channel_id = ? AND channel_type = ? AND active = 1')
        .get(channelId, newType);
      if (existing) throw new Error(`Channel is already registered as ${newType}.`);

      const now = Date.now() / 1000;
      this.db
        .prepare(
          `INSERT OR REPLACE INTO channels
            (channel_id, title, channel_type, username, active, is_completed, last_verified_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, 0, ?, ?, ?)`
        )
        .run(
          channelId,
          row.title,
          newType,
          row.username,
          row.last_verified_at,
          row.created_at || now,
          now
        );

      const accessRows = this.db
        .prepare(
          `SELECT account_phone, CAST(access_hash AS TEXT) AS access_hash_str, title, username,
                  can_read, can_post, is_admin, is_owner, access_state, permission_detail,
                  verify_error, last_verified_at
           FROM channel_access WHERE channel_id = ? AND channel_type = ?`
        )
        .all(channelId, oldType) as unknown as Array<RawChannelAccessRecord>;

      const upsertAccess = this.db.prepare(
        `INSERT OR REPLACE INTO channel_access
          (account_phone, channel_id, channel_type, access_hash, title, username, can_read, can_post,
           is_admin, is_owner, access_state, permission_detail, verify_error, last_verified_at, updated_at)
         VALUES (?, ?, ?, CAST(? AS INTEGER), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const ar of accessRows) {
        upsertAccess.run(
          ar.account_phone,
          channelId,
          newType,
          BigInt(ar.access_hash_str || '0').toString(),
          ar.title,
          ar.username,
          ar.can_read,
          ar.can_post,
          ar.is_admin,
          ar.is_owner,
          ar.access_state,
          ar.permission_detail,
          ar.verify_error,
          ar.last_verified_at,
          now
        );
      }

      this.db
        .prepare('DELETE FROM channel_access WHERE channel_id = ? AND channel_type = ?')
        .run(channelId, oldType);
      this.db
        .prepare('UPDATE channels SET active = 0, updated_at = ? WHERE channel_id = ? AND channel_type = ?')
        .run(now, channelId, oldType);
    });
  }

  public saveChannelAccess(params: {
    account_phone: string;
    channel_id: number;
    channel_type: 'source' | 'destination';
    access_hash: bigint | string | number;
    title?: string | null;
    username?: string | null;
    can_read?: boolean;
    can_post?: boolean;
    is_admin?: boolean;
    is_owner?: boolean;
    access_state?: string;
    permission_detail?: Record<string, unknown> | string;
    verify_error?: string | null;
  }): void {
    const now = Date.now() / 1000;
    const normalizedPhone = normalizePhoneNumber(params.account_phone) || params.account_phone;
    let parsedHash = 0n;
    try {
      parsedHash = BigInt(params.access_hash || 0);
    } catch {
      throw new Error(`Invalid channel access_hash: ${String(params.access_hash)}`);
    }
    const accessHashStr = parsedHash.toString();
    const state = params.access_state || 'verified';
    const detailStr =
      typeof params.permission_detail === 'string'
        ? params.permission_detail
        : JSON.stringify(params.permission_detail || {});

    this.db
      .prepare(
        `INSERT INTO channel_access
          (account_phone, channel_id, channel_type, access_hash, title, username, can_read, can_post,
           is_admin, is_owner, access_state, permission_detail, verify_error, last_verified_at, updated_at)
         VALUES (?, ?, ?, CAST(? AS INTEGER), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(account_phone, channel_id, channel_type) DO UPDATE SET
           access_hash = CASE WHEN CAST(excluded.access_hash AS INTEGER) = 0 THEN channel_access.access_hash ELSE excluded.access_hash END,
           title = CASE WHEN excluded.title = '' THEN channel_access.title ELSE excluded.title END,
           username = COALESCE(excluded.username, channel_access.username),
           can_read = excluded.can_read,
           can_post = excluded.can_post,
           is_admin = excluded.is_admin,
           is_owner = excluded.is_owner,
           access_state = excluded.access_state,
           permission_detail = excluded.permission_detail,
           verify_error = excluded.verify_error,
           last_verified_at = COALESCE(excluded.last_verified_at, channel_access.last_verified_at),
           updated_at = excluded.updated_at`
      )
      .run(
        normalizedPhone,
        params.channel_id,
        params.channel_type,
        accessHashStr,
        params.title || '',
        params.username || null,
        params.can_read ? 1 : 0,
        params.can_post ? 1 : 0,
        params.is_admin ? 1 : 0,
        params.is_owner ? 1 : 0,
        state,
        detailStr,
        params.verify_error || null,
        state === 'verified' ? now : null,
        now
      );
  }

  public getChannelAccess(
    accountPhone: string,
    channelId: number,
    channelType?: 'source' | 'destination'
  ): RawChannelAccessRecord | null {
    const normalizedPhone = normalizePhoneNumber(accountPhone) || accountPhone;
    if (channelType) {
      const row = this.db
        .prepare(
          `SELECT account_phone, channel_id, channel_type, CAST(access_hash AS TEXT) AS access_hash_str,
                  title, username, can_read, can_post, is_admin, is_owner, access_state,
                  permission_detail, verify_error, last_verified_at, updated_at
           FROM channel_access
           WHERE (account_phone = ? OR account_phone = ?) AND channel_id = ? AND channel_type = ? LIMIT 1`
        )
        .get(normalizedPhone, accountPhone, channelId, channelType) as RawChannelAccessRecord | undefined;
      if (row) return row;
    }
    const fallback = this.db
      .prepare(
        `SELECT account_phone, channel_id, channel_type, CAST(access_hash AS TEXT) AS access_hash_str,
                title, username, can_read, can_post, is_admin, is_owner, access_state,
                permission_detail, verify_error, last_verified_at, updated_at
         FROM channel_access
         WHERE (account_phone = ? OR account_phone = ?) AND channel_id = ? LIMIT 1`
      )
      .get(normalizedPhone, accountPhone, channelId) as RawChannelAccessRecord | undefined;
    return fallback || null;
  }

  public listChannelAccessDTO(): ChannelAccessRow[] {
    const rows = this.db
      .prepare(
        `SELECT account_phone, channel_id, channel_type, title, username, can_read, can_post,
                is_admin, is_owner, access_state, permission_detail, verify_error, last_verified_at, updated_at
         FROM channel_access ORDER BY account_phone, title COLLATE NOCASE`
      )
      .all() as Array<Omit<ChannelAccessRow, 'channel_id'> & { channel_id: number }>;
    return rows.map((r) => ({ ...r, channel_id: String(r.channel_id) }));
  }

  public listChannelsDTO(): ChannelDTO[] {
    const channels = this.listChannelsRaw();
    const accountIdentities = this.db
      .prepare('SELECT phone, first_name, username FROM accounts')
      .all() as Array<{ phone: string; first_name: string | null; username: string | null }>;
    const accNames = new Map<string, string>();
    for (const a of accountIdentities) {
      accNames.set(a.phone, a.first_name || (a.username ? `@${a.username}` : maskPhone(a.phone)));
    }

    const accessRows = this.listChannelAccessDTO();
    const accessByKey = new Map<string, ChannelDTO['access_summary']>();
    for (const r of accessRows) {
      const key = `${r.channel_id}:${r.channel_type}`;
      const list = accessByKey.get(key) || [];
      list.push({
        account_phone: r.account_phone,
        account_label: accNames.get(r.account_phone) || maskPhone(r.account_phone),
        can_read: Boolean(r.can_read),
        can_post: Boolean(r.can_post),
        is_admin: Boolean(r.is_admin),
        is_owner: Boolean(r.is_owner),
        access_state: r.access_state,
      });
      accessByKey.set(key, list);
    }

    const destCursorRows = this.db
      .prepare(
        `SELECT dest_id, MAX(last_scanned_id) AS last_scanned_id, MAX(last_verified_id) AS last_verified_id
         FROM cursors GROUP BY dest_id`
      )
      .all() as unknown as Array<{ dest_id: number; last_scanned_id: number; last_verified_id: number | null }>;
    const srcCursorRows = this.db
      .prepare(
        `SELECT source_id, MAX(last_scanned_id) AS last_scanned_id, MAX(last_verified_id) AS last_verified_id
         FROM cursors GROUP BY source_id`
      )
      .all() as unknown as Array<{ source_id: number; last_scanned_id: number; last_verified_id: number | null }>;

    const destTallyRows = this.db
      .prepare(
        `SELECT dest_id,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
                SUM(CASE WHEN status = 'completed' AND (method = 'relay' OR method LIKE '%relay%') THEN 1 ELSE 0 END) AS relayed_count,
                SUM(CASE WHEN status = 'uncertain' THEN 1 ELSE 0 END) AS uncertain_count,
                SUM(CASE WHEN status LIKE 'skipped_%' THEN 1 ELSE 0 END) AS skipped_count
         FROM transfer_history GROUP BY dest_id`
      )
      .all() as unknown as Array<{
      dest_id: number;
      completed_count: number;
      relayed_count: number;
      uncertain_count: number;
      skipped_count: number;
    }>;
    const srcTallyRows = this.db
      .prepare(
        `SELECT source_id,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
                SUM(CASE WHEN status = 'completed' AND (method = 'relay' OR method LIKE '%relay%') THEN 1 ELSE 0 END) AS relayed_count,
                SUM(CASE WHEN status = 'uncertain' THEN 1 ELSE 0 END) AS uncertain_count,
                SUM(CASE WHEN status LIKE 'skipped_%' THEN 1 ELSE 0 END) AS skipped_count
         FROM transfer_history GROUP BY source_id`
      )
      .all() as unknown as Array<{
      source_id: number;
      completed_count: number;
      relayed_count: number;
      uncertain_count: number;
      skipped_count: number;
    }>;

    const destCursorMap = new Map(destCursorRows.map((r) => [r.dest_id, r]));
    const srcCursorMap = new Map(srcCursorRows.map((r) => [r.source_id, r]));
    const destTallyMap = new Map(destTallyRows.map((r) => [r.dest_id, r]));
    const srcTallyMap = new Map(srcTallyRows.map((r) => [r.source_id, r]));
    const listChannelIds = this.getImageListChannelIds();

    return channels.map((c) => {
      const key = `${c.channel_id}:${c.channel_type}`;
      const cur = c.channel_type === 'destination' ? destCursorMap.get(c.channel_id) : srcCursorMap.get(c.channel_id);
      const tally = c.channel_type === 'destination' ? destTallyMap.get(c.channel_id) : srcTallyMap.get(c.channel_id);
      const progress =
        cur || tally
          ? {
              last_scanned_id: Number(cur?.last_scanned_id || 0),
              last_verified_id: cur?.last_verified_id != null ? Number(cur.last_verified_id) : null,
              completed_count: Number(tally?.completed_count || 0),
              relayed_count: Number(tally?.relayed_count || 0),
              uncertain_count: Number(tally?.uncertain_count || 0),
              skipped_count: Number(tally?.skipped_count || 0),
            }
          : undefined;
      return {
        channel_id: String(c.channel_id),
        title: c.title,
        channel_type: c.channel_type,
        username: c.username,
        active: c.active,
        is_completed: c.is_completed,
        last_verified_at: c.last_verified_at,
        created_at: c.created_at,
        updated_at: c.updated_at,
        is_list: c.channel_type === 'destination' && listChannelIds.has(c.channel_id),
        access_summary: accessByKey.get(key) || [],
        progress,
      };
    });
  }

  // ---------------- PROGRESS, CURSORS & HISTORY ----------------

  public loadProgress(sourceId: number, destId: number): { done: Set<number>; cursor: number } {
    const placeholders = PROCESSED_STATUSES.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT msg_id FROM transfer_history
         WHERE source_id = ? AND dest_id = ? AND status IN (${placeholders})`
      )
      .all(sourceId, destId, ...PROCESSED_STATUSES) as Array<{ msg_id: number }>;
    const done = new Set<number>(rows.map((r) => r.msg_id));
    const curRow = this.db
      .prepare('SELECT last_scanned_id FROM cursors WHERE source_id = ? AND dest_id = ? LIMIT 1')
      .get(sourceId, destId) as { last_scanned_id: number } | undefined;
    return { done, cursor: curRow ? Number(curRow.last_scanned_id) : 0 };
  }

  public loadIndexedAlbums(sourceId: number, destId: number): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT detail FROM transfer_history
         WHERE source_id = ? AND dest_id = ?
           AND (detail LIKE 'album:%' OR detail LIKE '%|album:%' OR detail LIKE 'album_duplicate:%')`
      )
      .all(sourceId, destId) as Array<{ detail: string | null }>;
    const albums = new Set<string>();
    for (const r of rows) {
      for (const part of String(r.detail || '').split('|')) {
        if (part.startsWith('album:')) albums.add(part.slice(6));
        else if (part.startsWith('album_duplicate:')) albums.add(part.slice(16));
      }
    }
    return albums;
  }

  public clearProgress(sourceId: number, destId: number): void {
    this.runInTransaction(() => {
      this.db.prepare('DELETE FROM transfer_history WHERE source_id = ? AND dest_id = ?').run(sourceId, destId);
      this.db.prepare('DELETE FROM cursors WHERE source_id = ? AND dest_id = ?').run(sourceId, destId);
    });
  }

  public countCompletedProtected(sourceId: number, destId: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS c FROM transfer_history
         WHERE source_id = ? AND dest_id = ? AND status = 'completed'
           AND (method = 'relay' OR method LIKE '%relay%')`
      )
      .get(sourceId, destId) as { c: number } | undefined;
    return Number(row?.c || 0);
  }

  public setCursor(sourceId: number, destId: number, lastId: number): void {
    const now = Date.now() / 1000;
    this.db
      .prepare(
        `INSERT INTO cursors (source_id, dest_id, last_scanned_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(source_id, dest_id) DO UPDATE SET
           last_scanned_id = MAX(cursors.last_scanned_id, excluded.last_scanned_id),
           updated_at = excluded.updated_at`
      )
      .run(sourceId, destId, lastId, now);
  }

  public setCursorVerified(sourceId: number, destId: number, verifiedId: number): void {
    const now = Date.now() / 1000;
    this.db
      .prepare(
        `UPDATE cursors SET last_verified_id = ?, verified_at = ?, updated_at = ?
         WHERE source_id = ? AND dest_id = ?`
      )
      .run(verifiedId, now, now, sourceId, destId);
  }

  public rewindCursor(sourceId: number, destId: number, toId: number): void {
    const safeId = Math.max(0, Math.floor(toId));
    this.db
      .prepare(
        `UPDATE cursors SET last_scanned_id = MIN(last_scanned_id, ?), completed = 0, updated_at = ?
         WHERE source_id = ? AND dest_id = ?`
      )
      .run(safeId, Date.now() / 1000, sourceId, destId);
  }

  public upsertTransferRecord(params: {
    source_id: number;
    dest_id: number;
    msg_id: number;
    status: string;
    detail?: string;
    dest_msg_id?: number | null;
    method?: string | null;
    account_phone?: string | null;
    source_fingerprint?: string | null;
    dest_fingerprint?: string | null;
    verified?: boolean;
  }): void {
    const now = Date.now() / 1000;
    this.db
      .prepare(
        `INSERT INTO transfer_history
          (source_id, dest_id, msg_id, status, detail, timestamp, dest_msg_id, method,
           account_phone, source_fingerprint, dest_fingerprint, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(source_id, dest_id, msg_id) DO UPDATE SET
           status = excluded.status,
           detail = excluded.detail,
           timestamp = excluded.timestamp,
           dest_msg_id = COALESCE(excluded.dest_msg_id, transfer_history.dest_msg_id),
           method = COALESCE(excluded.method, transfer_history.method),
           account_phone = COALESCE(excluded.account_phone, transfer_history.account_phone),
           source_fingerprint = COALESCE(excluded.source_fingerprint, transfer_history.source_fingerprint),
           dest_fingerprint = COALESCE(excluded.dest_fingerprint, transfer_history.dest_fingerprint),
           verified_at = excluded.verified_at`
      )
      .run(
        params.source_id,
        params.dest_id,
        params.msg_id,
        params.status,
        params.detail || '',
        now,
        params.dest_msg_id ?? null,
        params.method ?? null,
        params.account_phone ?? null,
        params.source_fingerprint ?? null,
        params.dest_fingerprint ?? null,
        params.verified ? now : null
      );
  }

  public hasUncertain(sourceId: number, destId: number): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM transfer_history WHERE source_id = ? AND dest_id = ? AND status = 'uncertain' LIMIT 1`
      )
      .get(sourceId, destId);
    return Boolean(row);
  }

  public getUncertainRecordsDTO(): UncertainRecordDTO[] {
    const channels = this.listChannelsRaw();
    const titleById = new Map<number, string>();
    for (const c of channels) {
      titleById.set(c.channel_id, c.title);
    }

    const rows = this.db
      .prepare(
        `SELECT source_id, dest_id, msg_id, status, detail, method, timestamp
         FROM transfer_history WHERE status = 'uncertain'
         ORDER BY timestamp DESC LIMIT 100`
      )
      .all() as Array<{
      source_id: number;
      dest_id: number;
      msg_id: number;
      status: string;
      detail: string | null;
      method: string | null;
      timestamp: number;
    }>;

    return rows.map((r) => ({
      source_id: String(r.source_id),
      dest_id: String(r.dest_id),
      source_title: titleById.get(r.source_id) || `Channel ${r.source_id}`,
      dest_title: titleById.get(r.dest_id) || `Channel ${r.dest_id}`,
      msg_id: r.msg_id,
      status: r.status,
      detail: r.detail,
      method: r.method,
      timestamp: r.timestamp,
    }));
  }

  public resolveUncertain(
    sourceId: number,
    destId: number,
    msgId: number,
    action: 'skip' | 'retry'
  ): void {
    if (action === 'skip') {
      this.db
        .prepare(
          `UPDATE transfer_history
           SET status = 'manually_resolved', detail = 'Resolved manually via dashboard', timestamp = ?
           WHERE source_id = ? AND dest_id = ? AND msg_id = ?`
        )
        .run(Date.now() / 1000, sourceId, destId, msgId);
    } else {
      this.runInTransaction(() => {
        this.db
          .prepare(
            `UPDATE transfer_history
             SET status = 'retry_pending', detail = 'Queued for retry via dashboard', timestamp = ?
             WHERE source_id = ? AND dest_id = ? AND msg_id = ?`
          )
          .run(Date.now() / 1000, sourceId, destId, msgId);
        this.rewindCursor(sourceId, destId, msgId - 1);
      });
    }
  }

  public findAssociatedListChannel(destChannelId: number, _destTitle?: string): RawChannelRecord | null {
    // An explicit image_list link remains authoritative even if the channel was
    // later renamed outside the conventional "… list" title format.
    const explicit = this.getLinkedChannels(destChannelId, 'image_list');
    if (explicit.length === 1) return explicit[0];
    if (explicit.length > 1) return null;

    // Legacy fallback: a cursor is an explicit source/list relationship created
    // by the indexer. Never associate channels merely because titles match.
    const cursorRows = this.db
      .prepare('SELECT dest_id FROM cursors WHERE source_id = ? ORDER BY updated_at DESC')
      .all(destChannelId) as Array<{ dest_id: number }>;
    const legacy = new Map<number, RawChannelRecord>();
    for (const row of cursorRows) {
      const channel = this.getChannel(row.dest_id, 'destination');
      if (channel && isListChannelTitle(channel.title)) legacy.set(channel.channel_id, channel);
    }
    return legacy.size === 1 ? [...legacy.values()][0] : null;
  }

  public listBackupPairsDTO(): BackupPairSummaryDTO[] {
    const channels = this.listChannelsRaw();
    const channelMap = new Map<string, RawChannelRecord>();
    const titleById = new Map<number, string>();
    for (const c of channels) {
      channelMap.set(`${c.channel_id}:${c.channel_type}`, c);
      titleById.set(c.channel_id, c.title);
    }

    const listChannelIds = this.getImageListChannelIds();
    const explicitListPairs = new Set<string>(
      (
        this.db
          .prepare(`SELECT source_id, dest_id FROM channel_links WHERE relation = 'image_list'`)
          .all() as Array<{ source_id: number; dest_id: number }>
      ).map((r) => `${r.source_id}:${r.dest_id}`)
    );

    const cursorRows = this.db
      .prepare('SELECT * FROM cursors ORDER BY updated_at DESC')
      .all() as Array<{
      source_id: number;
      dest_id: number;
      last_scanned_id: number;
      last_verified_id: number | null;
      updated_at: number;
      completed?: number;
    }>;

    const tallyStmt = this.db.prepare(
      `SELECT
         SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_count,
         SUM(CASE WHEN status = 'completed' AND (method = 'relay' OR method LIKE '%relay%') THEN 1 ELSE 0 END) AS relayed_count,
         SUM(CASE WHEN status = 'uncertain' THEN 1 ELSE 0 END) AS uncertain_count,
         SUM(CASE WHEN status LIKE 'skipped_%' THEN 1 ELSE 0 END) AS skipped_count
       FROM transfer_history WHERE source_id = ? AND dest_id = ?`
    );

    const out: BackupPairSummaryDTO[] = [];
    for (const cur of cursorRows) {
      if (explicitListPairs.has(`${cur.source_id}:${cur.dest_id}`)) continue;
      if (listChannelIds.has(cur.dest_id)) continue;

      const destChan = channelMap.get(`${cur.dest_id}:destination`);
      const tally = tallyStmt.get(cur.source_id, cur.dest_id) as {
        completed_count: number | null;
        relayed_count: number | null;
        uncertain_count: number | null;
        skipped_count: number | null;
      };
      const destTitle = destChan?.title || titleById.get(cur.dest_id) || `Channel ${cur.dest_id}`;
      const assocList = this.findAssociatedListChannel(cur.dest_id, destTitle);
      const isPairCompleted =
        cur.completed !== undefined && cur.completed !== null
          ? Boolean(cur.completed)
          : Boolean(destChan?.is_completed);

      out.push({
        source_id: String(cur.source_id),
        dest_id: String(cur.dest_id),
        source_title: titleById.get(cur.source_id) || `Channel ${cur.source_id}`,
        dest_title: destTitle,
        dest_completed: isPairCompleted,
        last_scanned_id: cur.last_scanned_id,
        last_verified_id: cur.last_verified_id,
        updated_at: cur.updated_at,
        completed_count: Number(tally?.completed_count || 0),
        relayed_count: Number(tally?.relayed_count || 0),
        uncertain_count: Number(tally?.uncertain_count || 0),
        skipped_count: Number(tally?.skipped_count || 0),
        associated_list_title: assocList?.title || null,
      });
    }
    return out;
  }

  public getClaimedDestMsgIds(sourceId: number, destId: number, excludeSourceMsgId: number): Set<number> {
    const rows = this.db
      .prepare(
        `SELECT dest_msg_id FROM transfer_history
         WHERE source_id = ? AND dest_id = ? AND status = 'completed'
           AND msg_id <> ? AND dest_msg_id IS NOT NULL`
      )
      .all(sourceId, destId, excludeSourceMsgId) as Array<{ dest_msg_id: number }>;
    return new Set(rows.map((r) => r.dest_msg_id));
  }

  public getTransferRow(sourceId: number, destId: number, msgId: number) {
    return this.db
      .prepare(
        'SELECT * FROM transfer_history WHERE source_id = ? AND dest_id = ? AND msg_id = ? LIMIT 1'
      )
      .get(sourceId, destId, msgId) as
      | {
          source_id: number;
          dest_id: number;
          msg_id: number;
          status: string;
          dest_msg_id: number | null;
          source_fingerprint: string | null;
          dest_fingerprint: string | null;
        }
      | undefined;
  }

  public getRecentCompletedRows(sourceId: number, destId: number, limit = 50) {
    return this.db
      .prepare(
        `SELECT * FROM transfer_history
         WHERE source_id = ? AND dest_id = ? AND status = 'completed'
         ORDER BY msg_id DESC LIMIT ?`
      )
      .all(sourceId, destId, limit) as Array<{
      msg_id: number;
      dest_msg_id: number | null;
      method: string | null;
      account_phone: string | null;
      source_fingerprint: string | null;
    }>;
  }

  // ---------------- DOWNLOAD ARCHIVE ----------------

  public hasCompletedDownload(channelId: number, msgId: number): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS found FROM downloads
         WHERE channel_id = ? AND msg_id = ? AND status = 'completed' LIMIT 1`
      )
      .get(channelId, msgId) as { found?: number } | undefined;
    return Boolean(row?.found);
  }

  public listCompletedDownloadIds(channelId: number): Set<number> {
    const rows = this.db
      .prepare(
        `SELECT msg_id FROM downloads
         WHERE channel_id = ? AND status = 'completed'`
      )
      .all(channelId) as Array<{ msg_id: number }>;
    return new Set(rows.map((r) => Number(r.msg_id)));
  }

  public upsertDownloadRecord(record: {
    channel_id: number;
    msg_id: number;
    file_path: string;
    size_bytes: number;
    media_type: string;
    status?: string;
  }): void {
    const now = Date.now() / 1000;
    this.db
      .prepare(
        `INSERT INTO downloads (channel_id, msg_id, file_path, size_bytes, media_type, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_id, msg_id) DO UPDATE SET
           file_path = excluded.file_path,
           size_bytes = excluded.size_bytes,
           media_type = excluded.media_type,
           status = excluded.status,
           updated_at = excluded.updated_at`
      )
      .run(
        record.channel_id,
        record.msg_id,
        record.file_path,
        Math.max(0, Math.floor(record.size_bytes || 0)),
        record.media_type || 'doc',
        record.status || 'completed',
        now
      );
  }

  // ---------------- CREDENTIAL VAULT (enc:v1:) ----------------

  public getVaultStatus(): {
    total_accounts: number;
    vault_encrypted: number;
    keyfile_encrypted: number;
    plaintext: number;
  } {
    const rows = this.db
      .prepare('SELECT api_hash, session_string FROM accounts')
      .all() as Array<{ api_hash: string; session_string: string }>;

    let vaultEncrypted = 0;
    let keyfileEncrypted = 0;
    let plaintext = 0;

    for (const r of rows) {
      if (isVaultEncrypted(r.api_hash) || isVaultEncrypted(r.session_string)) {
        vaultEncrypted++;
      } else if (isEncryptedSecret(r.api_hash) || isEncryptedSecret(r.session_string)) {
        keyfileEncrypted++;
      } else {
        plaintext++;
      }
    }

    return {
      total_accounts: rows.length,
      vault_encrypted: vaultEncrypted,
      keyfile_encrypted: keyfileEncrypted,
      plaintext,
    };
  }

  public encryptAccountsWithVault(passphrase: string): { encrypted: number; skipped: number } {
    this.refreshDataKeyIfRestored();
    const rows = this.db
      .prepare('SELECT phone, api_hash, session_string FROM accounts')
      .all() as Array<{ phone: string; api_hash: string; session_string: string }>;

    let encrypted = 0;
    let skipped = 0;

    this.runInTransaction(() => {
      const update = this.db.prepare(
        'UPDATE accounts SET api_hash = ?, session_string = ?, updated_at = ? WHERE phone = ?'
      );
      const now = Date.now() / 1000;

      for (const row of rows) {
        if (isVaultEncrypted(row.api_hash) && (!row.session_string || isVaultEncrypted(row.session_string))) {
          skipped++;
          continue;
        }
        const plainHash = isVaultEncrypted(row.api_hash)
          ? decryptVaultValue(row.api_hash, passphrase, 'api_hash')
          : decryptSecret(row.api_hash, this.dataKey, 'api_hash');
        const plainSession = isVaultEncrypted(row.session_string)
          ? decryptVaultValue(row.session_string, passphrase, 'session_string')
          : decryptSecret(row.session_string, this.dataKey, 'session_string');

        update.run(
          encryptVaultValue(plainHash, passphrase, 'api_hash'),
          encryptVaultValue(plainSession, passphrase, 'session_string'),
          now,
          row.phone
        );
        encrypted++;
      }

      // Also upgrade stored secret keys (ai.api_key, ai.stt_key, tg.api_hash) to enc:v1:
      const aiRows = this.db
        .prepare("SELECT key, value FROM ai_settings WHERE key IN ('ai.api_key', 'ai.stt_key', 'tg.api_hash')")
        .all() as Array<{ key: string; value: string }>;
      const updateAi = this.db.prepare(
        'UPDATE ai_settings SET value = ?, updated_at = ? WHERE key = ?'
      );
      const nowIso = new Date().toISOString();
      for (const aiRow of aiRows) {
        if (!aiRow.value || isVaultEncrypted(aiRow.value)) continue;
        const plainSecret = isEncryptedSecret(aiRow.value)
          ? decryptSecret(aiRow.value, this.dataKey, 'api_hash')
          : aiRow.value;
        if (!plainSecret) continue;
        updateAi.run(encryptVaultValue(plainSecret, passphrase, 'ai_secret'), nowIso, aiRow.key);
      }
    });

    this.decryptedRowCache.clear();
    this.flush();
    return { encrypted, skipped };
  }

  public decryptAccountsFromVault(passphrase: string): { decrypted: number; skipped: number } {
    this.refreshDataKeyIfRestored();
    const rows = this.db
      .prepare('SELECT phone, api_hash, session_string FROM accounts')
      .all() as Array<{ phone: string; api_hash: string; session_string: string }>;

    // Validate decryption of every vaulted row BEFORE mutating SQLite
    const decoded: Array<{ phone: string; api_hash: string; session_string: string }> = [];
    let skipped = 0;

    for (const row of rows) {
      if (!isVaultEncrypted(row.api_hash) && !isVaultEncrypted(row.session_string)) {
        skipped++;
        continue;
      }
      const plainHash = isVaultEncrypted(row.api_hash)
        ? decryptVaultValue(row.api_hash, passphrase, 'api_hash')
        : decryptSecret(row.api_hash, this.dataKey, 'api_hash');
      const plainSession = isVaultEncrypted(row.session_string)
        ? decryptVaultValue(row.session_string, passphrase, 'session_string')
        : decryptSecret(row.session_string, this.dataKey, 'session_string');
      decoded.push({ phone: row.phone, api_hash: plainHash, session_string: plainSession });
    }

    const aiRows = this.db
      .prepare("SELECT key, value FROM ai_settings WHERE key IN ('ai.api_key', 'ai.stt_key', 'tg.api_hash')")
      .all() as Array<{ key: string; value: string }>;
    const decodedAi: Array<{ key: string; value: string }> = [];
    for (const aiRow of aiRows) {
      if (isVaultEncrypted(aiRow.value)) {
        const plainSecret = decryptVaultValue(aiRow.value, passphrase, 'ai_secret');
        decodedAi.push({ key: aiRow.key, value: plainSecret });
      }
    }

    if (decoded.length > 0 || decodedAi.length > 0) {
      this.runInTransaction(() => {
        const update = this.db.prepare(
          'UPDATE accounts SET api_hash = ?, session_string = ?, updated_at = ? WHERE phone = ?'
        );
        const now = Date.now() / 1000;
        for (const item of decoded) {
          update.run(
            encryptSecret(item.api_hash, this.dataKey, 'api_hash'),
            encryptSecret(item.session_string, this.dataKey, 'session_string'),
            now,
            item.phone
          );
        }

        const updateAi = this.db.prepare(
          'UPDATE ai_settings SET value = ?, updated_at = ? WHERE key = ?'
        );
        const nowIso = new Date().toISOString();
        for (const aiItem of decodedAi) {
          updateAi.run(encryptSecret(aiItem.value, this.dataKey, 'api_hash'), nowIso, aiItem.key);
        }
      });
      this.decryptedRowCache.clear();
      this.flush();
    }

    return { decrypted: decoded.length, skipped };
  }

  // ---------------- CONTACT GROUPS & BROADCAST CAMPAIGNS ----------------

  public createContactGroup(name: string, description = ''): ContactGroupDTO {
    this.ensureOpen();
    const cleanName = String(name || '').trim();
    if (!cleanName) {
      throw new Error('Group name cannot be empty.');
    }
    const existing = this.getContactGroup(cleanName);
    if (existing) {
      throw new Error(`Contact group "${existing.name}" already exists.`);
    }
    const now = new Date().toISOString();
    const res = this.db
      .prepare('INSERT INTO contact_groups (name, description, created_at) VALUES (?, ?, ?)')
      .run(cleanName, String(description || '').trim(), now);
    this.flush();
    return {
      id: Number(res.lastInsertRowid),
      name: cleanName,
      description: String(description || '').trim(),
      created_at: now,
      member_count: 0,
    };
  }

  public getContactGroup(nameOrId: string | number): ContactGroupDTO | null {
    this.ensureOpen();
    let row: Record<string, unknown> | undefined;
    if (typeof nameOrId === 'number' || /^\d+$/.test(String(nameOrId).trim())) {
      row = this.db
        .prepare(
          `SELECT g.id, g.name, g.description, g.created_at, COUNT(m.user_id) AS member_count
           FROM contact_groups g
           LEFT JOIN contact_group_members m ON m.group_id = g.id
           WHERE g.id = ?
           GROUP BY g.id`
        )
        .get(Number(nameOrId));
    }
    if (!row) {
      const cleanName = String(nameOrId || '').trim();
      row = this.db
        .prepare(
          `SELECT g.id, g.name, g.description, g.created_at, COUNT(m.user_id) AS member_count
           FROM contact_groups g
           LEFT JOIN contact_group_members m ON m.group_id = g.id
           WHERE g.name = ?
           GROUP BY g.id`
        )
        .get(cleanName);
      if (!row && cleanName) {
        row = this.db
          .prepare(
            `SELECT g.id, g.name, g.description, g.created_at, COUNT(m.user_id) AS member_count
             FROM contact_groups g
             LEFT JOIN contact_group_members m ON m.group_id = g.id
             WHERE LOWER(g.name) = LOWER(?)
             GROUP BY g.id`
          )
          .get(cleanName);
      }
    }
    if (!row) return null;
    return {
      id: Number(row.id),
      name: String(row.name),
      description: String(row.description || ''),
      created_at: String(row.created_at),
      member_count: Number(row.member_count || 0),
    };
  }

  public getOrCreateContactGroup(
    name: string,
    description = ''
  ): { group: ContactGroupDTO; created: boolean } {
    const existing = this.getContactGroup(name);
    if (existing) {
      return { group: existing, created: false };
    }
    return { group: this.createContactGroup(name, description), created: true };
  }

  public listContactGroups(): ContactGroupDTO[] {
    this.ensureOpen();
    const rows = this.db
      .prepare(
        `SELECT g.id, g.name, g.description, g.created_at, COUNT(m.user_id) AS member_count
         FROM contact_groups g
         LEFT JOIN contact_group_members m ON m.group_id = g.id
         GROUP BY g.id
         ORDER BY g.name COLLATE NOCASE ASC`
      )
      .all();
    return rows.map((row) => ({
      id: Number(row.id),
      name: String(row.name),
      description: String(row.description || ''),
      created_at: String(row.created_at),
      member_count: Number(row.member_count || 0),
    }));
  }

  public deleteContactGroup(nameOrId: string | number): boolean {
    this.ensureOpen();
    const group = this.getContactGroup(nameOrId);
    if (!group) return false;
    this.runInTransaction(() => {
      this.db.prepare('DELETE FROM contact_group_members WHERE group_id = ?').run(group.id);
      this.db.prepare('DELETE FROM contact_groups WHERE id = ?').run(group.id);
    });
    this.flush();
    return true;
  }

  public upsertContactGroupMembers(
    groupId: number,
    members: Array<{
      user_id: string | number | bigint;
      username?: string | null;
      first_name?: string | null;
      last_name?: string | null;
      phone?: string | null;
      is_mutual?: boolean | number;
    }>
  ): { added: number; updated: number } {
    this.ensureOpen();
    const now = new Date().toISOString();
    let added = 0;
    let updated = 0;

    this.runInTransaction(() => {
      const checkStmt = this.db.prepare(
        'SELECT user_id FROM contact_group_members WHERE group_id = ? AND user_id = ? LIMIT 1'
      );
      const upsertStmt = this.db.prepare(`
        INSERT INTO contact_group_members (
          group_id, user_id, username, first_name, last_name, phone, is_mutual, added_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(group_id, user_id) DO UPDATE SET
          username = COALESCE(excluded.username, contact_group_members.username),
          first_name = COALESCE(excluded.first_name, contact_group_members.first_name),
          last_name = COALESCE(excluded.last_name, contact_group_members.last_name),
          phone = COALESCE(excluded.phone, contact_group_members.phone),
          is_mutual = excluded.is_mutual
      `);

      for (const m of members) {
        const userId = String(m.user_id).trim();
        if (!userId) continue;
        const exists = checkStmt.get(groupId, userId);
        const cleanUsername = m.username ? String(m.username).trim().replace(/^@+/, '') : null;
        upsertStmt.run(
          groupId,
          userId,
          cleanUsername || null,
          m.first_name ? String(m.first_name).trim() : null,
          m.last_name ? String(m.last_name).trim() : null,
          m.phone ? normalizePhoneNumber(m.phone) : null,
          m.is_mutual ? 1 : 0,
          now
        );
        if (exists) {
          updated++;
        } else {
          added++;
        }
      }
    });

    this.flush();
    return { added, updated };
  }

  public listContactGroupMembers(groupId: number): ContactGroupMemberDTO[] {
    this.ensureOpen();
    const rows = this.db
      .prepare(
        `SELECT group_id, user_id, username, first_name, last_name, phone, is_mutual, added_at
         FROM contact_group_members
         WHERE group_id = ?
         ORDER BY COALESCE(first_name, username, user_id) COLLATE NOCASE ASC`
      )
      .all(groupId);
    return rows.map((row) => ({
      group_id: Number(row.group_id),
      user_id: String(row.user_id),
      username: row.username ? String(row.username) : null,
      first_name: row.first_name ? String(row.first_name) : null,
      last_name: row.last_name ? String(row.last_name) : null,
      phone: row.phone ? String(row.phone) : null,
      is_mutual: Number(row.is_mutual || 0),
      added_at: String(row.added_at),
    }));
  }

  public removeContactGroupMembers(
    groupId: number,
    queries: string[]
  ): { removed: number; remaining: number } {
    this.ensureOpen();
    const members = this.listContactGroupMembers(groupId);
    const toDeleteIds = new Set<string>();

    for (const q of queries) {
      const trimmed = String(q || '').trim();
      if (!trimmed) continue;
      const lowerNoAt = trimmed.toLowerCase().replace(/^@+/, '');
      const normalizedPhone = normalizePhoneNumber(trimmed);

      for (const m of members) {
        if (
          m.user_id === trimmed ||
          (m.username && m.username.toLowerCase() === lowerNoAt) ||
          (m.phone && normalizedPhone && m.phone === normalizedPhone)
        ) {
          toDeleteIds.add(m.user_id);
        }
      }
    }

    if (toDeleteIds.size > 0) {
      this.runInTransaction(() => {
        const delStmt = this.db.prepare(
          'DELETE FROM contact_group_members WHERE group_id = ? AND user_id = ?'
        );
        for (const uid of toDeleteIds) {
          delStmt.run(groupId, uid);
        }
      });
      this.flush();
    }

    const remainingRow = this.db
      .prepare('SELECT COUNT(*) AS c FROM contact_group_members WHERE group_id = ?')
      .get(groupId) as { c: number };
    return {
      removed: toDeleteIds.size,
      remaining: Number(remainingRow?.c || 0),
    };
  }

  public getDeduplicatedMembersForGroups(groupNames: string[]): {
    groups: ContactGroupDTO[];
    members: ContactGroupMemberDTO[];
    missingGroups: string[];
  } {
    this.ensureOpen();
    const groups: ContactGroupDTO[] = [];
    const seenGroupIds = new Set<number>();
    const missingGroups: string[] = [];
    const byUserId = new Map<string, ContactGroupMemberDTO>();

    for (const rawName of groupNames) {
      const name = String(rawName || '').trim();
      if (!name) continue;
      const group = this.getContactGroup(name);
      if (!group) {
        missingGroups.push(name);
        continue;
      }
      if (!seenGroupIds.has(group.id)) {
        seenGroupIds.add(group.id);
        groups.push(group);
        for (const member of this.listContactGroupMembers(group.id)) {
          const prev = byUserId.get(member.user_id);
          if (!prev) {
            byUserId.set(member.user_id, member);
          } else {
            byUserId.set(member.user_id, {
              ...prev,
              username: prev.username || member.username,
              first_name: prev.first_name || member.first_name,
              last_name: prev.last_name || member.last_name,
              phone: prev.phone || member.phone,
              is_mutual: prev.is_mutual || member.is_mutual,
            });
          }
        }
      }
    }

    return {
      groups,
      members: Array.from(byUserId.values()),
      missingGroups,
    };
  }

  public createBroadcastCampaign(params: {
    name?: string | null;
    target_summary: string;
    message_template: string;
    media_path?: string | null;
    status?: string;
    recipients: Array<{
      user_id: string | number | bigint;
      display_name?: string | null;
      username?: string | null;
      first_name?: string | null;
      last_name?: string | null;
    }>;
  }): BroadcastCampaignDTO {
    this.ensureOpen();
    const now = new Date().toISOString();
    const status = params.status || 'running';

    // Deduplicate recipients before persisting
    const dedup = new Map<
      string,
      {
        user_id: string;
        display_name: string | null;
        username: string | null;
        first_name: string | null;
        last_name: string | null;
      }
    >();
    for (const r of params.recipients) {
      const uid = String(r.user_id).trim();
      if (!uid || dedup.has(uid)) continue;
      dedup.set(uid, {
        user_id: uid,
        display_name: r.display_name ? String(r.display_name).trim() : null,
        username: r.username ? String(r.username).trim().replace(/^@+/, '') : null,
        first_name: r.first_name ? String(r.first_name).trim() : null,
        last_name: r.last_name ? String(r.last_name).trim() : null,
      });
    }

    let campaignId = 0;
    this.runInTransaction(() => {
      const insertCampaign = this.db.prepare(`
        INSERT INTO broadcast_campaigns (
          name, target_summary, message_template, media_path, status,
          total_count, sent_count, skipped_count, failed_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)
      `);
      const res = insertCampaign.run(
        params.name ? String(params.name).trim() : null,
        params.target_summary,
        params.message_template,
        params.media_path || null,
        status,
        dedup.size,
        now,
        now
      );
      campaignId = Number(res.lastInsertRowid);

      const insertRecipient = this.db.prepare(`
        INSERT INTO broadcast_recipients (
          campaign_id, user_id, display_name, username, first_name, last_name, status, error_reason, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?)
      `);
      for (const r of dedup.values()) {
        insertRecipient.run(
          campaignId,
          r.user_id,
          r.display_name,
          r.username,
          r.first_name,
          r.last_name,
          now
        );
      }
    });

    this.flush();
    return this.getBroadcastCampaign(campaignId)!;
  }

  public getBroadcastCampaign(id: number): BroadcastCampaignDTO | null {
    this.ensureOpen();
    const row = this.db
      .prepare('SELECT * FROM broadcast_campaigns WHERE id = ? LIMIT 1')
      .get(Number(id));
    if (!row) return null;
    return {
      id: Number(row.id),
      name: row.name ? String(row.name) : null,
      target_summary: String(row.target_summary),
      message_template: String(row.message_template),
      media_path: row.media_path ? String(row.media_path) : null,
      status: String(row.status),
      total_count: Number(row.total_count || 0),
      sent_count: Number(row.sent_count || 0),
      skipped_count: Number(row.skipped_count || 0),
      failed_count: Number(row.failed_count || 0),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  public listBroadcastCampaigns(limit = 50): BroadcastCampaignDTO[] {
    this.ensureOpen();
    const rows = this.db
      .prepare('SELECT * FROM broadcast_campaigns ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.min(500, Math.floor(limit))));
    return rows.map((row) => ({
      id: Number(row.id),
      name: row.name ? String(row.name) : null,
      target_summary: String(row.target_summary),
      message_template: String(row.message_template),
      media_path: row.media_path ? String(row.media_path) : null,
      status: String(row.status),
      total_count: Number(row.total_count || 0),
      sent_count: Number(row.sent_count || 0),
      skipped_count: Number(row.skipped_count || 0),
      failed_count: Number(row.failed_count || 0),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    }));
  }

  public listBroadcastRecipients(
    campaignId: number,
    statusFilter?: BroadcastRecipientDTO['status']
  ): BroadcastRecipientDTO[] {
    this.ensureOpen();
    const rows = statusFilter
      ? this.db
          .prepare(
            `SELECT campaign_id, user_id, display_name, username, first_name, last_name, status, error_reason, updated_at
             FROM broadcast_recipients
             WHERE campaign_id = ? AND status = ?
             ORDER BY rowid ASC`
          )
          .all(Number(campaignId), statusFilter)
      : this.db
          .prepare(
            `SELECT campaign_id, user_id, display_name, username, first_name, last_name, status, error_reason, updated_at
             FROM broadcast_recipients
             WHERE campaign_id = ?
             ORDER BY rowid ASC`
          )
          .all(Number(campaignId));

    return rows.map((row) => ({
      campaign_id: Number(row.campaign_id),
      user_id: String(row.user_id),
      display_name: row.display_name ? String(row.display_name) : null,
      username: row.username ? String(row.username) : null,
      first_name: row.first_name ? String(row.first_name) : null,
      last_name: row.last_name ? String(row.last_name) : null,
      status: String(row.status) as BroadcastRecipientDTO['status'],
      error_reason: row.error_reason ? String(row.error_reason) : null,
      updated_at: String(row.updated_at),
    }));
  }

  public updateBroadcastRecipientStatus(
    campaignId: number,
    userId: string,
    status: BroadcastRecipientDTO['status'],
    errorReason: string | null = null
  ): void {
    this.ensureOpen();
    const now = new Date().toISOString();
    this.runInTransaction(() => {
      this.db
        .prepare(
          `UPDATE broadcast_recipients
           SET status = ?, error_reason = ?, updated_at = ?
           WHERE campaign_id = ? AND user_id = ?`
        )
        .run(status, errorReason, now, Number(campaignId), String(userId));

      const counts = this.db
        .prepare(
          `SELECT
             SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent_c,
             SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END) AS skipped_c,
             SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed_c,
             COUNT(*) AS total_c
           FROM broadcast_recipients
           WHERE campaign_id = ?`
        )
        .get(Number(campaignId)) as {
        sent_c: number | null;
        skipped_c: number | null;
        failed_c: number | null;
        total_c: number | null;
      };

      this.db
        .prepare(
          `UPDATE broadcast_campaigns
           SET total_count = ?, sent_count = ?, skipped_count = ?, failed_count = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          Number(counts?.total_c || 0),
          Number(counts?.sent_c || 0),
          Number(counts?.skipped_c || 0),
          Number(counts?.failed_c || 0),
          now,
          Number(campaignId)
        );
    });
    this.flush();
  }

  public updateBroadcastCampaignStatus(campaignId: number, status: string): void {
    this.ensureOpen();
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE broadcast_campaigns SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, now, Number(campaignId));
    this.flush();
  }

  // ---------------- CLEAN DELETED ACCOUNTS IN GROUPS ----------------

  public removeUsersFromAllContactGroups(userIds: string[]): {
    removed_rows: number;
    affected_groups: number;
  } {
    this.ensureOpen();
    const uniqueIds = Array.from(
      new Set(userIds.map((u) => String(u || '').trim()).filter(Boolean))
    );
    if (uniqueIds.length === 0) {
      return { removed_rows: 0, affected_groups: 0 };
    }

    let removedRows = 0;
    const affectedGroups = new Set<number>();

    this.runInTransaction(() => {
      const findStmt = this.db.prepare(
        'SELECT group_id FROM contact_group_members WHERE user_id = ?'
      );
      const delStmt = this.db.prepare(
        'DELETE FROM contact_group_members WHERE user_id = ?'
      );
      for (const uid of uniqueIds) {
        const rows = findStmt.all(uid) as Array<{ group_id: number }>;
        for (const row of rows) {
          affectedGroups.add(Number(row.group_id));
        }
        const res = delStmt.run(uid);
        removedRows += Number(res.changes || 0);
      }
    });

    if (removedRows > 0) {
      this.flush();
    }
    return {
      removed_rows: removedRows,
      affected_groups: affectedGroups.size,
    };
  }

  // ---------------- AWAY COOLDOWNS & LOGS ----------------

  public getAwayCooldown(userId: string): AwayCooldownDTO | null {
    this.ensureOpen();
    const uid = String(userId || '').trim();
    if (!uid) return null;
    const row = this.db
      .prepare(
        'SELECT user_id, display_name, last_replied_at, reply_count FROM away_cooldowns WHERE user_id = ? LIMIT 1'
      )
      .get(uid);
    if (!row) return null;
    return {
      user_id: String(row.user_id),
      display_name: row.display_name ? String(row.display_name) : null,
      last_replied_at: String(row.last_replied_at),
      reply_count: Number(row.reply_count || 1),
    };
  }

  public recordAwayReply(params: {
    user_id: string;
    display_name?: string | null;
    incoming_preview?: string | null;
    replied_at?: string;
  }): { cooldown: AwayCooldownDTO; log: AwayLogDTO } {
    this.ensureOpen();
    const uid = String(params.user_id).trim();
    const displayName = params.display_name ? String(params.display_name).trim() : null;
    const incomingPreview = params.incoming_preview
      ? String(params.incoming_preview).slice(0, 300)
      : null;
    const repliedAt = params.replied_at || new Date().toISOString();

    let logId = 0;
    this.runInTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO away_cooldowns (user_id, display_name, last_replied_at, reply_count)
           VALUES (?, ?, ?, 1)
           ON CONFLICT(user_id) DO UPDATE SET
             display_name = COALESCE(excluded.display_name, away_cooldowns.display_name),
             last_replied_at = excluded.last_replied_at,
             reply_count = away_cooldowns.reply_count + 1`
        )
        .run(uid, displayName, repliedAt);

      const logRes = this.db
        .prepare(
          `INSERT INTO away_log (user_id, display_name, incoming_preview, replied_at)
           VALUES (?, ?, ?, ?)`
        )
        .run(uid, displayName, incomingPreview, repliedAt);
      logId = Number(logRes.lastInsertRowid);
    });

    this.flush();
    return {
      cooldown: this.getAwayCooldown(uid)!,
      log: {
        id: logId,
        user_id: uid,
        display_name: displayName,
        incoming_preview: incomingPreview,
        replied_at: repliedAt,
      },
    };
  }

  public listAwayCooldowns(): AwayCooldownDTO[] {
    this.ensureOpen();
    const rows = this.db
      .prepare(
        'SELECT user_id, display_name, last_replied_at, reply_count FROM away_cooldowns ORDER BY last_replied_at DESC'
      )
      .all();
    return rows.map((row) => ({
      user_id: String(row.user_id),
      display_name: row.display_name ? String(row.display_name) : null,
      last_replied_at: String(row.last_replied_at),
      reply_count: Number(row.reply_count || 1),
    }));
  }

  public listAwayLogs(limit = 50): AwayLogDTO[] {
    this.ensureOpen();
    const rows = this.db
      .prepare(
        'SELECT id, user_id, display_name, incoming_preview, replied_at FROM away_log ORDER BY id DESC LIMIT ?'
      )
      .all(Math.max(1, Math.min(500, Math.floor(limit))));
    return rows.map((row) => ({
      id: Number(row.id),
      user_id: String(row.user_id),
      display_name: row.display_name ? String(row.display_name) : null,
      incoming_preview: row.incoming_preview ? String(row.incoming_preview) : null,
      replied_at: String(row.replied_at),
    }));
  }

  public clearAwayCooldowns(): number {
    this.ensureOpen();
    const res = this.db.prepare('DELETE FROM away_cooldowns').run();
    this.flush();
    return Number(res.changes || 0);
  }

  // ---------------- AI SETTINGS, TRANSCRIPTS & ARCHIVE INDEX ----------------

  public hasFts5(): boolean {
    this.ensureOpen();
    return this.fts5Available;
  }

  private isAiSecretKey(key: string): boolean {
    return key === 'ai.api_key' || key === 'ai.stt_key' || key === 'tg.api_hash';
  }

  private isVaultEnabledAnywhere(): boolean {
    if (this.getVaultStatus().vault_encrypted > 0) return true;
    const aiRows = this.db
      .prepare('SELECT value FROM ai_settings')
      .all() as Array<{ value: string }>;
    return aiRows.some((r) => isVaultEncrypted(r.value));
  }

  public setAiSetting(
    key: string,
    value: string,
    options?: { secret?: boolean; passphrase?: string }
  ): void {
    this.ensureOpen();
    this.refreshDataKeyIfRestored();
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return;
    const rawVal = String(value ?? '');
    const isSecret = options?.secret ?? this.isAiSecretKey(cleanKey);

    let stored = rawVal;
    if (isSecret && rawVal) {
      registerActiveSecretForRedaction(rawVal);
      const vaultPass = options?.passphrase || getMasterKeyFromEnv();
      const vaultActive = this.isVaultEnabledAnywhere();
      if (options?.passphrase) {
        stored = encryptVaultValue(rawVal, options.passphrase, 'ai_secret');
      } else if (vaultActive) {
        if (!vaultPass) {
          throw new Error(
            'MirrorGram vault is locked (enc:v1:). Set MIRRORGRAM_MASTER_KEY to store new AI keys encrypted in the vault.'
          );
        }
        stored = encryptVaultValue(rawVal, vaultPass, 'ai_secret');
      } else {
        stored = encryptSecret(rawVal, this.dataKey, 'api_hash');
      }
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO ai_settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(cleanKey, stored, now);
    this.flush();
  }

  public getAiSetting(key: string, passphrase?: string): string | null {
    this.ensureOpen();
    this.refreshDataKeyIfRestored();
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return null;
    const row = this.db
      .prepare('SELECT value FROM ai_settings WHERE key = ? LIMIT 1')
      .get(cleanKey) as { value?: string } | undefined;
    if (!row || row.value === undefined || row.value === null) return null;
    const stored = String(row.value);
    if (!stored) return '';

    if (isVaultEncrypted(stored)) {
      const vaultKey = passphrase || getMasterKeyFromEnv();
      if (!vaultKey) {
        throw new Error(
          `Stored AI setting "${cleanKey}" is locked with the MirrorGram vault (enc:v1:). Set MIRRORGRAM_MASTER_KEY or run \`mirrorgram auth vault --decrypt\`.`
        );
      }
      const decrypted = decryptVaultValue(stored, vaultKey, 'ai_secret');
      registerActiveSecretForRedaction(decrypted);
      return decrypted;
    }

    if (isEncryptedSecret(stored)) {
      const decrypted = decryptSecret(stored, this.dataKey, 'api_hash');
      registerActiveSecretForRedaction(decrypted);
      return decrypted;
    }

    if (this.isAiSecretKey(cleanKey)) {
      registerActiveSecretForRedaction(stored);
    }
    return stored;
  }

  public getAiSettingRaw(key: string): string | null {
    this.ensureOpen();
    const cleanKey = String(key || '').trim();
    if (!cleanKey) return null;
    const row = this.db
      .prepare('SELECT value FROM ai_settings WHERE key = ? LIMIT 1')
      .get(cleanKey) as { value?: string } | undefined;
    return row?.value !== undefined && row?.value !== null ? String(row.value) : null;
  }

  public getAllAiSettings(): Record<string, string> {
    this.ensureOpen();
    const rows = this.db
      .prepare("SELECT key FROM ai_settings WHERE key NOT LIKE 'tg.%' ORDER BY key ASC")
      .all() as Array<{ key: string }>;
    const out: Record<string, string> = {};
    for (const row of rows) {
      try {
        const val = this.getAiSetting(row.key);
        if (val !== null) out[row.key] = val;
      } catch {
        const raw = this.getAiSettingRaw(row.key);
        if (raw !== null) out[row.key] = '<VAULT_LOCKED>';
      }
    }
    return out;
  }

  public clearAiSettings(): number {
    this.ensureOpen();
    const res = this.db.prepare("DELETE FROM ai_settings WHERE key NOT LIKE 'tg.%'").run();
    this.db.prepare('DELETE FROM ai_model_health').run();
    this.flush();
    return Number(res.changes || 0);
  }

  public saveTelegramApiCredentials(
    apiId: number,
    apiHash: string,
    options?: { passphrase?: string }
  ): void {
    const numericId = Number(apiId);
    const cleanHash = String(apiHash || '').trim();
    if (!Number.isInteger(numericId) || numericId <= 0) {
      throw new Error('Telegram API ID must be a positive integer.');
    }
    if (!cleanHash) {
      throw new Error('Telegram API Hash cannot be empty.');
    }
    this.setAiSetting('tg.api_id', String(numericId), { secret: false });
    this.setAiSetting('tg.api_hash', cleanHash, { secret: true, passphrase: options?.passphrase });
  }

  public getSavedTelegramApiCredentials(passphrase?: string): {
    apiId: number;
    apiHash: string;
  } | null {
    const rawId = this.getAiSetting('tg.api_id', passphrase);
    if (!rawId) return null;
    const apiId = Number(rawId.trim());
    if (!Number.isInteger(apiId) || apiId <= 0) return null;
    const rawHash = this.getAiSetting('tg.api_hash', passphrase);
    if (!rawHash || !rawHash.trim()) return null;
    return { apiId, apiHash: rawHash.trim() };
  }

  public clearSavedTelegramApiCredentials(): void {
    this.ensureOpen();
    this.db.prepare("DELETE FROM ai_settings WHERE key IN ('tg.api_id', 'tg.api_hash')").run();
    this.flush();
  }

  public getAiModelHealth(modelId: string): {
    model_id: string;
    status: string;
    cooldown_until: string | null;
    last_error_code: string | null;
    avg_latency_ms: number | null;
    last_success_at: string | null;
    updated_at: string;
  } | null {
    this.ensureOpen();
    const clean = String(modelId || '').trim().replace(/^models\//, '');
    if (!clean) return null;
    const row = this.db
      .prepare(
        `SELECT model_id, status, cooldown_until, last_error_code, avg_latency_ms, last_success_at, updated_at
         FROM ai_model_health WHERE model_id = ? LIMIT 1`
      )
      .get(clean) as
      | {
          model_id: string;
          status: string;
          cooldown_until: string | null;
          last_error_code: string | null;
          avg_latency_ms: number | null;
          last_success_at: string | null;
          updated_at: string;
        }
      | undefined;
    return row ?? null;
  }

  public listAiModelHealth(): Array<{
    model_id: string;
    status: string;
    cooldown_until: string | null;
    last_error_code: string | null;
    avg_latency_ms: number | null;
    last_success_at: string | null;
    updated_at: string;
  }> {
    this.ensureOpen();
    return this.db
      .prepare(
        `SELECT model_id, status, cooldown_until, last_error_code, avg_latency_ms, last_success_at, updated_at
         FROM ai_model_health ORDER BY model_id ASC`
      )
      .all() as Array<{
      model_id: string;
      status: string;
      cooldown_until: string | null;
      last_error_code: string | null;
      avg_latency_ms: number | null;
      last_success_at: string | null;
      updated_at: string;
    }>;
  }

  public upsertAiModelHealth(entry: {
    model_id: string;
    status: string;
    cooldown_until?: string | null;
    last_error_code?: string | null;
    avg_latency_ms?: number | null;
    last_success_at?: string | null;
    updated_at?: string;
  }): void {
    this.ensureOpen();
    const modelId = String(entry.model_id || '').trim().replace(/^models\//, '');
    if (!modelId) return;
    const now = entry.updated_at || new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO ai_model_health (model_id, status, cooldown_until, last_error_code, avg_latency_ms, last_success_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(model_id) DO UPDATE SET
           status = excluded.status,
           cooldown_until = excluded.cooldown_until,
           last_error_code = excluded.last_error_code,
           avg_latency_ms = excluded.avg_latency_ms,
           last_success_at = excluded.last_success_at,
           updated_at = excluded.updated_at`
      )
      .run(
        modelId,
        entry.status,
        entry.cooldown_until ?? null,
        entry.last_error_code ?? null,
        typeof entry.avg_latency_ms === 'number' && Number.isFinite(entry.avg_latency_ms)
          ? Math.max(0, Math.round(entry.avg_latency_ms))
          : null,
        entry.last_success_at ?? null,
        now
      );
    this.flush();
  }

  public resetAiModelHealth(): number {
    this.ensureOpen();
    const res = this.db.prepare('DELETE FROM ai_model_health').run();
    this.flush();
    return Number(res.changes || 0);
  }

  public recordAiUsage(entry: {
    modelId: string;
    dateKey?: string;
    requests?: number;
    promptTokens?: number;
    outputTokens?: number;
    thoughtTokens?: number;
    localSavedRequests?: number;
  }): void {
    this.ensureOpen();
    const dateKey = entry.dateKey || new Date().toISOString().slice(0, 10);
    const modelId = String(entry.modelId || 'local').trim().replace(/^models\//, '') || 'local';
    const requests = Math.max(0, Math.round(Number(entry.requests || 0)));
    const promptTokens = Math.max(0, Math.round(Number(entry.promptTokens || 0)));
    const outputTokens = Math.max(0, Math.round(Number(entry.outputTokens || 0)));
    const thoughtTokens = Math.max(0, Math.round(Number(entry.thoughtTokens || 0)));
    const localSavedRequests = Math.max(0, Math.round(Number(entry.localSavedRequests || 0)));

    this.db
      .prepare(
        `INSERT INTO ai_usage_stats (date_key, model_id, requests, prompt_tokens, output_tokens, thought_tokens, local_saved_requests)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(date_key, model_id) DO UPDATE SET
           requests = ai_usage_stats.requests + excluded.requests,
           prompt_tokens = ai_usage_stats.prompt_tokens + excluded.prompt_tokens,
           output_tokens = ai_usage_stats.output_tokens + excluded.output_tokens,
           thought_tokens = ai_usage_stats.thought_tokens + excluded.thought_tokens,
           local_saved_requests = ai_usage_stats.local_saved_requests + excluded.local_saved_requests`
      )
      .run(dateKey, modelId, requests, promptTokens, outputTokens, thoughtTokens, localSavedRequests);
    this.flush();
  }

  public getAiUsageSummary(dateKey?: string): {
    date_key: string;
    requests: number;
    prompt_tokens: number;
    output_tokens: number;
    thought_tokens: number;
    local_saved_requests: number;
    total_tokens: number;
    by_model: Array<{
      model_id: string;
      requests: number;
      prompt_tokens: number;
      output_tokens: number;
      thought_tokens: number;
      local_saved_requests: number;
    }>;
  } {
    this.ensureOpen();
    const key = dateKey || new Date().toISOString().slice(0, 10);
    const rows = this.db
      .prepare(
        `SELECT model_id, requests, prompt_tokens, output_tokens, thought_tokens, local_saved_requests
         FROM ai_usage_stats WHERE date_key = ? ORDER BY requests DESC, local_saved_requests DESC, model_id ASC`
      )
      .all(key) as Array<{
      model_id: string;
      requests: number;
      prompt_tokens: number;
      output_tokens: number;
      thought_tokens: number;
      local_saved_requests: number;
    }>;

    let requests = 0;
    let prompt_tokens = 0;
    let output_tokens = 0;
    let thought_tokens = 0;
    let local_saved_requests = 0;

    for (const r of rows) {
      requests += Number(r.requests || 0);
      prompt_tokens += Number(r.prompt_tokens || 0);
      output_tokens += Number(r.output_tokens || 0);
      thought_tokens += Number(r.thought_tokens || 0);
      local_saved_requests += Number(r.local_saved_requests || 0);
    }

    return {
      date_key: key,
      requests,
      prompt_tokens,
      output_tokens,
      thought_tokens,
      local_saved_requests,
      total_tokens: prompt_tokens + output_tokens + thought_tokens,
      by_model: rows,
    };
  }

  /**
   * Stores a single non-sensitive, secret-redacted user prompt in `assistant_prompt_history`
   * (max 30 rows). Never stores AI replies, OTP/login codes, empty strings, or `/clear`/`/exit`.
   */
  public addPromptHistory(rawPrompt: string): boolean {
    this.ensureOpen();
    const trimmed = String(rawPrompt || '').replace(/\r\n?/g, '\n').trim();
    if (!trimmed) return false;
    const lower = trimmed.toLowerCase();
    if (lower === '/clear' || lower === '/exit' || lower === '/quit' || lower === '/clear-history') {
      return false;
    }
    // Skip OTP / login-code / verification-code lines entirely
    if (
      /\b(?:otp|login\s*code|verification\s*code|2fa\s*(?:code|pass(?:word)?))\b/i.test(trimmed) ||
      (/\b(?:code|verify|signin|sign\s*in|login)\b/i.test(trimmed) && /\b\d{5,6}\b/.test(trimmed))
    ) {
      return false;
    }

    const sanitized = redactText(trimmed).slice(0, 600).trim();
    if (!sanitized) return false;

    const latest = this.db
      .prepare('SELECT prompt FROM assistant_prompt_history ORDER BY id DESC LIMIT 1')
      .get() as { prompt: string } | undefined;
    if (latest && latest.prompt === sanitized) {
      return false;
    }

    this.db
      .prepare('INSERT INTO assistant_prompt_history (prompt, created_at) VALUES (?, ?)')
      .run(sanitized, new Date().toISOString());
    this.db
      .prepare(
        `DELETE FROM assistant_prompt_history
         WHERE id NOT IN (SELECT id FROM assistant_prompt_history ORDER BY id DESC LIMIT 30)`
      )
      .run();
    this.flush();
    return true;
  }

  /**
   * Returns saved non-sensitive user prompts oldest-to-newest for Up/Down recall.
   */
  public listPromptHistory(limit = 30): string[] {
    this.ensureOpen();
    const maxRows = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT prompt FROM (
           SELECT id, prompt FROM assistant_prompt_history ORDER BY id DESC LIMIT ?
         ) ORDER BY id ASC`
      )
      .all(maxRows) as Array<{ prompt: string }>;
    return rows.map((r) => String(r.prompt || '')).filter(Boolean);
  }

  public clearPromptHistory(): number {
    this.ensureOpen();
    const res = this.db.prepare('DELETE FROM assistant_prompt_history').run();
    this.flush();
    return Number(res.changes || 0);
  }

  /**
   * Fast, local-only check for an interrupted download or backup job (zero network calls).
   */
  public getResumableJobHint(): {
    label: string;
    done: number;
    total: number;
    channel?: string;
    command?: string;
  } | null {
    this.ensureOpen();
    try {
      const dlRow = this.db
        .prepare(
          `SELECT d.channel_id,
                  COALESCE(c.title, d.channel_id) AS title,
                  SUM(CASE WHEN d.status IN ('completed', 'done') THEN 1 ELSE 0 END) AS done_cnt,
                  COUNT(*) AS total_cnt
           FROM downloads d
           LEFT JOIN channels c ON c.channel_id = d.channel_id
           GROUP BY d.channel_id
           HAVING SUM(CASE WHEN d.status NOT IN ('completed', 'done') THEN 1 ELSE 0 END) > 0
           ORDER BY MAX(COALESCE(d.updated_at, d.created_at, '')) DESC
           LIMIT 1`
        )
        .get() as
        | { channel_id: string; title: string; done_cnt: number; total_cnt: number }
        | undefined;
      if (dlRow && Number(dlRow.total_cnt || 0) > 0) {
        const done = Number(dlRow.done_cnt || 0);
        const total = Number(dlRow.total_cnt || 0);
        const title = String(dlRow.title || dlRow.channel_id).slice(0, 48);
        return {
          label: `${title} (${done}/${total})`,
          done,
          total,
          channel: String(dlRow.channel_id),
          command: 'mirrorgram download run',
        };
      }
    } catch {
      // Fallback below if schema columns differ on legacy DBs
    }

    // Bounded local scan for incomplete .part files inside DOWNLOADS_DIR (depth <= 2)
    try {
      if (fs.existsSync(DOWNLOADS_DIR)) {
        let partCount = 0;
        const queue: Array<{ dir: string; depth: number }> = [{ dir: DOWNLOADS_DIR, depth: 0 }];
        let scanned = 0;
        while (queue.length > 0 && scanned < 200) {
          const cur = queue.shift()!;
          let entries: fs.Dirent[] = [];
          try {
            entries = fs.readdirSync(cur.dir, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const ent of entries) {
            scanned++;
            if (scanned > 200) break;
            if (ent.isFile() && ent.name.endsWith('.part')) {
              partCount++;
            } else if (ent.isDirectory() && cur.depth < 2) {
              queue.push({ dir: path.join(cur.dir, ent.name), depth: cur.depth + 1 });
            }
          }
        }
        if (partCount > 0) {
          return {
            label: `${partCount} partial .part file${partCount === 1 ? '' : 's'} in Downloads`,
            done: 0,
            total: partCount,
            command: 'mirrorgram download run',
          };
        }
      }
    } catch {
      // Ignore filesystem errors
    }

    return null;
  }

  public upsertAiTranscript(record: AiTranscriptDTO): void {
    this.ensureOpen();
    this.db
      .prepare(
        `INSERT INTO ai_transcripts (chat_id, msg_id, source_type, language, model, transcript, duration_sec, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, msg_id) DO UPDATE SET
           source_type = excluded.source_type,
           language = excluded.language,
           model = excluded.model,
           transcript = excluded.transcript,
           duration_sec = excluded.duration_sec,
           created_at = excluded.created_at`
      )
      .run(
        String(record.chat_id),
        Number(record.msg_id),
        String(record.source_type || 'voice'),
        record.language ?? null,
        record.model ?? null,
        String(record.transcript || ''),
        record.duration_sec ?? null,
        record.created_at || new Date().toISOString()
      );
    this.flush();
  }

  public getAiTranscript(chatId: string, msgId: number): AiTranscriptDTO | null {
    this.ensureOpen();
    const row = this.db
      .prepare(
        `SELECT chat_id, msg_id, source_type, language, model, transcript, duration_sec, created_at
         FROM ai_transcripts
         WHERE chat_id = ? AND msg_id = ?
         LIMIT 1`
      )
      .get(String(chatId), Number(msgId));
    if (!row) return null;
    return {
      chat_id: String(row.chat_id),
      msg_id: Number(row.msg_id),
      source_type: String(row.source_type),
      language: row.language ? String(row.language) : null,
      model: row.model ? String(row.model) : null,
      transcript: String(row.transcript || ''),
      duration_sec: row.duration_sec !== null && row.duration_sec !== undefined ? Number(row.duration_sec) : null,
      created_at: String(row.created_at),
    };
  }

  public listAiTranscripts(chatId?: string, limit = 50): AiTranscriptDTO[] {
    this.ensureOpen();
    const lim = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = chatId
      ? this.db
          .prepare(
            `SELECT chat_id, msg_id, source_type, language, model, transcript, duration_sec, created_at
             FROM ai_transcripts
             WHERE chat_id = ?
             ORDER BY msg_id DESC
             LIMIT ?`
          )
          .all(String(chatId), lim)
      : this.db
          .prepare(
            `SELECT chat_id, msg_id, source_type, language, model, transcript, duration_sec, created_at
             FROM ai_transcripts
             ORDER BY created_at DESC
             LIMIT ?`
          )
          .all(lim);

    return rows.map((row) => ({
      chat_id: String(row.chat_id),
      msg_id: Number(row.msg_id),
      source_type: String(row.source_type),
      language: row.language ? String(row.language) : null,
      model: row.model ? String(row.model) : null,
      transcript: String(row.transcript || ''),
      duration_sec: row.duration_sec !== null && row.duration_sec !== undefined ? Number(row.duration_sec) : null,
      created_at: String(row.created_at),
    }));
  }

  public upsertAiArchiveMessages(messages: AiArchiveMessageDTO[]): number {
    this.ensureOpen();
    if (!messages || messages.length === 0) return 0;

    let count = 0;
    this.runInTransaction(() => {
      const upsertStmt = this.db.prepare(
        `INSERT INTO ai_archive_messages (chat_id, chat_title, msg_id, date_iso, sender_name, text_content, media_type, link)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, msg_id) DO UPDATE SET
           chat_title = excluded.chat_title,
           date_iso = excluded.date_iso,
           sender_name = excluded.sender_name,
           text_content = excluded.text_content,
           media_type = excluded.media_type,
           link = excluded.link`
      );
      const delFtsStmt = this.fts5Available
        ? this.db.prepare('DELETE FROM ai_archive_fts WHERE chat_id = ? AND msg_id = ?')
        : null;
      const insFtsStmt = this.fts5Available
        ? this.db.prepare(
            'INSERT INTO ai_archive_fts (text_content, chat_title, sender_name, chat_id, msg_id) VALUES (?, ?, ?, ?, ?)'
          )
        : null;

      for (const m of messages) {
        const textContent = String(m.text_content || '').trim();
        if (!textContent) continue;
        const chatId = String(m.chat_id);
        const msgId = Number(m.msg_id);
        const chatTitle = m.chat_title ? String(m.chat_title) : null;
        const senderName = m.sender_name ? String(m.sender_name) : null;
        upsertStmt.run(
          chatId,
          chatTitle,
          msgId,
          String(m.date_iso || new Date().toISOString()),
          senderName,
          textContent,
          m.media_type ? String(m.media_type) : null,
          m.link ? String(m.link) : null
        );
        if (delFtsStmt && insFtsStmt) {
          delFtsStmt.run(chatId, msgId);
          insFtsStmt.run(textContent, chatTitle || '', senderName || '', chatId, msgId);
        }
        count++;
      }
    });
    this.flush();
    return count;
  }

  public getAiArchiveStats(chatId?: string): {
    indexed_messages: number;
    transcripts: number;
    chats: number;
    fts5_enabled: boolean;
  } {
    this.ensureOpen();
    const msgRow = chatId
      ? (this.db
          .prepare('SELECT COUNT(*) AS c FROM ai_archive_messages WHERE chat_id = ?')
          .get(String(chatId)) as { c?: number } | undefined)
      : (this.db.prepare('SELECT COUNT(*) AS c FROM ai_archive_messages').get() as { c?: number } | undefined);
    const trRow = chatId
      ? (this.db
          .prepare('SELECT COUNT(*) AS c FROM ai_transcripts WHERE chat_id = ?')
          .get(String(chatId)) as { c?: number } | undefined)
      : (this.db.prepare('SELECT COUNT(*) AS c FROM ai_transcripts').get() as { c?: number } | undefined);
    const chatRow = this.db
      .prepare('SELECT COUNT(DISTINCT chat_id) AS c FROM ai_archive_messages')
      .get() as { c?: number } | undefined;

    return {
      indexed_messages: Number(msgRow?.c || 0),
      transcripts: Number(trRow?.c || 0),
      chats: Number(chatRow?.c || 0),
      fts5_enabled: this.fts5Available,
    };
  }

  public getRecentAiArchiveMessages(chatId: string, limit = 30): AiArchiveMessageDTO[] {
    this.ensureOpen();
    const lim = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT chat_id, chat_title, msg_id, date_iso, sender_name, text_content, media_type, link
         FROM ai_archive_messages
         WHERE chat_id = ?
         ORDER BY msg_id DESC
         LIMIT ?`
      )
      .all(String(chatId), lim);

    return rows.map((row) => ({
      chat_id: String(row.chat_id),
      chat_title: row.chat_title ? String(row.chat_title) : null,
      msg_id: Number(row.msg_id),
      date_iso: String(row.date_iso),
      sender_name: row.sender_name ? String(row.sender_name) : null,
      text_content: String(row.text_content),
      media_type: row.media_type ? String(row.media_type) : null,
      link: row.link ? String(row.link) : null,
    }));
  }

  public searchAiArchive(
    query: string,
    options?: { chatId?: string; limit?: number }
  ): AiSearchHitDTO[] {
    this.ensureOpen();
    const rawQuery = String(query || '').trim();
    const limit = Math.max(1, Math.min(100, Math.floor(options?.limit ?? 15)));
    const chatIdFilter = options?.chatId ? String(options.chatId) : null;

    const terms = Array.from(
      new Set(
        rawQuery
          .toLowerCase()
          .replace(/[^\p{L}\p{N}_-]+/gu, ' ')
          .split(/\s+/)
          .map((t) => t.trim())
          .filter((t) => t.length >= 2)
      )
    );

    const hits: AiSearchHitDTO[] = [];
    const seenKeys = new Set<string>();

    // 1. Try FTS5 BM25 first when available and we have search terms
    if (this.fts5Available && terms.length > 0) {
      const ftsQuery = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
      try {
        const sql = chatIdFilter
          ? `SELECT m.chat_id, m.chat_title, m.msg_id, m.date_iso, m.sender_name, m.text_content, m.media_type, m.link, bm25(ai_archive_fts) AS rank
             FROM ai_archive_fts f
             JOIN ai_archive_messages m ON m.chat_id = f.chat_id AND m.msg_id = f.msg_id
             WHERE ai_archive_fts MATCH ? AND m.chat_id = ?
             ORDER BY rank ASC, m.date_iso DESC
             LIMIT ?`
          : `SELECT m.chat_id, m.chat_title, m.msg_id, m.date_iso, m.sender_name, m.text_content, m.media_type, m.link, bm25(ai_archive_fts) AS rank
             FROM ai_archive_fts f
             JOIN ai_archive_messages m ON m.chat_id = f.chat_id AND m.msg_id = f.msg_id
             WHERE ai_archive_fts MATCH ?
             ORDER BY rank ASC, m.date_iso DESC
             LIMIT ?`;
        const rows = chatIdFilter
          ? this.db.prepare(sql).all(ftsQuery, chatIdFilter, limit)
          : this.db.prepare(sql).all(ftsQuery, limit);

        for (const row of rows) {
          const cid = String(row.chat_id);
          const mid = Number(row.msg_id);
          seenKeys.add(`archive:${cid}:${mid}`);
          const bm = typeof row.rank === 'number' ? Math.abs(row.rank) : 1;
          hits.push({
            source: 'archive',
            chat_id: cid,
            chat_title: row.chat_title ? String(row.chat_title) : null,
            msg_id: mid,
            date_iso: String(row.date_iso),
            sender_name: row.sender_name ? String(row.sender_name) : null,
            text_content: String(row.text_content),
            media_type: row.media_type ? String(row.media_type) : null,
            link: row.link ? String(row.link) : null,
            score: Number((100 / (1 + bm)).toFixed(4)),
          });
        }
      } catch {
        // Fallback cleanly to LIKE/keyword scoring if FTS query syntax fails on edge punctuation
      }
    }

    // 2. Fallback keyword/LIKE + recency scoring (used when FTS5 is unavailable, or returned fewer hits)
    if (hits.length < limit) {
      const candidatesSql = chatIdFilter
        ? `SELECT chat_id, chat_title, msg_id, date_iso, sender_name, text_content, media_type, link
           FROM ai_archive_messages
           WHERE chat_id = ?
           ORDER BY date_iso DESC, msg_id DESC
           LIMIT 1500`
        : `SELECT chat_id, chat_title, msg_id, date_iso, sender_name, text_content, media_type, link
           FROM ai_archive_messages
           ORDER BY date_iso DESC, msg_id DESC
           LIMIT 1500`;
      const rows = chatIdFilter
        ? this.db.prepare(candidatesSql).all(chatIdFilter)
        : this.db.prepare(candidatesSql).all();

      const scored: AiSearchHitDTO[] = [];
      for (const row of rows) {
        const cid = String(row.chat_id);
        const mid = Number(row.msg_id);
        if (seenKeys.has(`archive:${cid}:${mid}`)) continue;
        const haystack = `${row.text_content || ''} ${row.chat_title || ''} ${row.sender_name || ''}`.toLowerCase();
        let matchCount = 0;
        if (rawQuery && haystack.includes(rawQuery.toLowerCase())) {
          matchCount += terms.length + 2;
        }
        for (const t of terms) {
          if (haystack.includes(t)) matchCount++;
        }
        if (terms.length > 0 && matchCount === 0) continue;
        scored.push({
          source: 'archive',
          chat_id: cid,
          chat_title: row.chat_title ? String(row.chat_title) : null,
          msg_id: mid,
          date_iso: String(row.date_iso),
          sender_name: row.sender_name ? String(row.sender_name) : null,
          text_content: String(row.text_content),
          media_type: row.media_type ? String(row.media_type) : null,
          link: row.link ? String(row.link) : null,
          score: Number((matchCount * 10 + 0.1).toFixed(4)),
        });
      }
      scored.sort((a, b) => b.score - a.score || b.date_iso.localeCompare(a.date_iso));
      for (const item of scored) {
        if (hits.length >= limit) break;
        hits.push(item);
        seenKeys.add(`archive:${item.chat_id}:${item.msg_id}`);
      }
    }

    // 3. Also search saved ai_transcripts so voice-note facts are cited cleanly
    const transcriptSql = chatIdFilter
      ? `SELECT chat_id, msg_id, source_type, transcript, created_at
         FROM ai_transcripts
         WHERE chat_id = ?
         ORDER BY created_at DESC
         LIMIT 500`
      : `SELECT chat_id, msg_id, source_type, transcript, created_at
         FROM ai_transcripts
         ORDER BY created_at DESC
         LIMIT 500`;
    const tRows = chatIdFilter
      ? this.db.prepare(transcriptSql).all(chatIdFilter)
      : this.db.prepare(transcriptSql).all();

    for (const row of tRows) {
      const text = String(row.transcript || '');
      const lower = text.toLowerCase();
      let matchCount = 0;
      if (rawQuery && lower.includes(rawQuery.toLowerCase())) {
        matchCount += terms.length + 2;
      }
      for (const t of terms) {
        if (lower.includes(t)) matchCount++;
      }
      if (terms.length > 0 && matchCount === 0) continue;
      const cid = String(row.chat_id);
      const mid = Number(row.msg_id);
      hits.push({
        source: 'transcript',
        chat_id: cid,
        chat_title: `Transcript (${String(row.source_type || 'voice')})`,
        msg_id: mid,
        date_iso: String(row.created_at),
        sender_name: 'Voice Transcript',
        text_content: text,
        media_type: String(row.source_type || 'voice'),
        link: null,
        score: Number((matchCount * 11 + 0.2).toFixed(4)),
      });
    }

    hits.sort((a, b) => b.score - a.score || b.date_iso.localeCompare(a.date_iso));
    return hits.slice(0, limit);
  }
}

export const db = new TeleManagerDatabase();
