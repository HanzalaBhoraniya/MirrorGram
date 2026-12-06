import fs from 'fs';
import path from 'path';
import type {
  AccountDTO,
  BackupPairSummaryDTO,
  ChannelAccessRow,
  ChannelDTO,
  DbBackupFile,
  UncertainRecordDTO,
} from '../src/types.ts';
import {
  DB_BACKUP_DIR,
  DB_PATH,
  appendDiagnosticLog,
  ensureWorkspaceDirs,
  maskPhone,
  restrictPathMode,
} from './paths.ts';
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  resolveDataKey,
  type SecretPurpose,
} from './secretStore.ts';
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
}

export interface RawChannelRecord {
  channel_id: number;
  title: string;
  channel_type: 'source' | 'destination';
  username: string | null;
  active: number;
  is_completed: number;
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

class TeleManagerDatabase {
  private db!: SqliteConnection;
  private dataKey!: Buffer;
  private opened = false;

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

  private openAndInit(): void {
    this.dataKey = resolveDataKey();
    this.db = openSqliteDatabase(DB_PATH);
    restrictPathMode(DB_PATH, 0o600);
    this.db.exec('PRAGMA busy_timeout = 30000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA journal_mode = DELETE;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
    this.migratePlaintextAccountSecrets();
    this.migrateLegacyBackupCredentials();
    this.db.flush();
  }

  private decryptAccountSecret(
    value: string | null | undefined,
    purpose: SecretPurpose
  ): string {
    return decryptSecret(value, this.dataKey, purpose);
  }

  private decryptAccountRow(row: AccountRecord): AccountRecord {
    return {
      ...row,
      api_hash: this.decryptAccountSecret(row.api_hash, 'api_hash'),
      session_string: this.decryptAccountSecret(row.session_string, 'session_string'),
    };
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
          (!row.api_hash || isEncryptedSecret(row.api_hash)) &&
          (!row.session_string || isEncryptedSecret(row.session_string))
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
   */
  public migrateLegacyBackupCredentials(): void {
    ensureWorkspaceDirs();
    for (const filename of fs.readdirSync(DB_BACKUP_DIR)) {
      if (!filename.endsWith('.db')) continue;
      const fullPath = path.join(DB_BACKUP_DIR, filename);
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
        // Ignore malformed/unrelated SQLite files; they are never served as
        // trusted backups without an explicit download.
      } finally {
        try {
          backup?.close();
        } catch {
          // ignore close errors
        }
      }
    }
  }

  private runInTransaction<T>(fn: () => T): T {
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
      CREATE INDEX IF NOT EXISTS idx_transfer_lookup ON transfer_history (source_id, dest_id, status);
      CREATE INDEX IF NOT EXISTS idx_transfer_method ON transfer_history (source_id, dest_id, method);
      CREATE INDEX IF NOT EXISTS idx_channel_links_source ON channel_links (source_id, relation);
    `);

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

    this.ensureColumn('channels', 'username', 'TEXT');
    this.ensureColumn('channels', 'active', 'INTEGER NOT NULL DEFAULT 1');
    this.ensureColumn('channels', 'is_completed', 'INTEGER NOT NULL DEFAULT 0');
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
  }

  public createSafetyBackup(label = 'manual'): DbBackupFile {
    ensureWorkspaceDirs();
    this.flush();
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const filename = `tele_manager_${label}_${stamp}.db`;
    const target = path.join(DB_BACKUP_DIR, filename);
    fs.copyFileSync(DB_PATH, target);
    restrictPathMode(target, 0o600);

    // Keep most recent 25 backups like Python script
    const files = this.listBackups();
    for (const old of files.slice(25)) {
      try {
        fs.unlinkSync(path.join(DB_BACKUP_DIR, old.filename));
      } catch {
        // ignore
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
        return { filename, size_bytes: st.size, created_at: Math.floor(st.mtimeMs / 1000) };
      })
      .sort((a, b) => b.created_at - a.created_at);
  }

  public runIntegrityAndRepair(): { ok: boolean; detail: string } {
    this.createSafetyBackup('before_repair');
    this.db.exec('REINDEX;');
    this.db.exec('VACUUM;');
    const rows = this.db.prepare('PRAGMA integrity_check;').all() as Array<{ integrity_check: string }>;
    const detail = rows.map((r) => r.integrity_check).join(' | ');
    const ok = detail.trim().toLowerCase() === 'ok';
    appendDiagnosticLog('INFO', 'db_integrity_check', { ok, detail });
    return { ok, detail };
  }

  /**
   * Validates an uploaded SQLite database, creates a backup of the current DB, swaps it in,
   * and runs schema migrations so legacy tele_manager.db files work seamlessly.
   */
  public importDatabaseFile(tempUploadPath: string): { accounts: number; channels: number; history: number } {
    // Verify SQLite header & integrity on the uploaded file first
    const probe = openSqliteDatabase(tempUploadPath, { readOnly: true });
    try {
      const check = probe.prepare('PRAGMA integrity_check;').all() as Array<{ integrity_check: string }>;
      const status = check.map((r) => r.integrity_check).join(' | ');
      if (status.trim().toLowerCase() !== 'ok') {
        throw new Error(`Uploaded database failed integrity check: ${status}`);
      }
    } finally {
      probe.close();
    }

    this.createSafetyBackup('before_import');
    this.db.close();
    try {
      fs.copyFileSync(tempUploadPath, DB_PATH);
      restrictPathMode(DB_PATH, 0o600);
      this.openAndInit();
    } catch (err) {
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
    const count = (table: string) =>
      Number((this.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number })?.c || 0);
    const check = this.db.prepare('PRAGMA quick_check;').all() as Array<{ quick_check: string }>;
    const integrity = check.map((r) => r.quick_check).join(' | ');
    const size_bytes = fs.existsSync(DB_PATH) ? fs.statSync(DB_PATH).size : 0;
    return {
      path: DB_PATH,
      size_bytes,
      accounts: count('accounts'),
      channels: count('channels'),
      channel_access: count('channel_access'),
      transfer_history: count('transfer_history'),
      cursors: count('cursors'),
      integrity,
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
    const row = this.db.prepare('SELECT * FROM accounts WHERE phone = ? LIMIT 1').get(phone) as
      | AccountRecord
      | undefined;
    return row ? this.decryptAccountRow(row) : null;
  }

  public listAccountsDTO(): AccountDTO[] {
    return this.listAccountsRaw().map((a) => ({
      phone: a.phone,
      masked_phone: maskPhone(a.phone),
      api_id: a.api_id,
      username: a.username,
      first_name: a.first_name,
      account_status: (a.account_status as AccountDTO['account_status']) || 'unknown',
      status_detail: a.status_detail,
      last_checked_at: a.last_checked_at,
      premium: a.premium || 0,
      created_at: a.created_at || 0,
      updated_at: a.updated_at || 0,
      has_session: Boolean(a.session_string && a.session_string.trim().length > 0),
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
  }): void {
    const now = Date.now() / 1000;
    const encryptedApiHash = encryptSecret(params.api_hash, this.dataKey, 'api_hash');
    const encryptedSession = encryptSecret(
      params.session_string,
      this.dataKey,
      'session_string'
    );
    this.db
      .prepare(
        `INSERT OR IGNORE INTO accounts
          (phone, api_id, api_hash, session_string, username, first_name, account_status, status_detail, last_checked_at, premium, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', '', ?, ?, ?, ?)`
      )
      .run(
        params.phone,
        params.api_id,
        encryptedApiHash,
        encryptedSession,
        params.username || null,
        params.first_name || null,
        now,
        params.premium ? 1 : 0,
        now,
        now
      );
    this.db
      .prepare(
        `UPDATE accounts
         SET api_id = ?, api_hash = ?, session_string = ?, username = ?, first_name = ?,
             account_status = 'active', status_detail = '', last_checked_at = ?, premium = ?, updated_at = ?
         WHERE phone = ?`
      )
      .run(
        params.api_id,
        encryptedApiHash,
        encryptedSession,
        params.username || null,
        params.first_name || null,
        now,
        params.premium ? 1 : 0,
        now,
        params.phone
      );
  }

  public updateAccountHealth(
    phone: string,
    status: 'active' | 'logged_out' | 'unreachable',
    detail: string,
    premium = false,
    profile?: { username?: string | null; first_name?: string | null }
  ): void {
    const now = Date.now() / 1000;
    if (profile) {
      this.db
        .prepare(
          `UPDATE accounts
           SET account_status = ?, status_detail = ?, last_checked_at = ?, premium = ?,
               username = COALESCE(?, username), first_name = COALESCE(?, first_name), updated_at = ?
           WHERE phone = ?`
        )
        .run(
          status,
          detail.slice(0, 500),
          now,
          premium ? 1 : 0,
          profile.username ?? null,
          profile.first_name ?? null,
          now,
          phone
        );
    } else {
      this.db
        .prepare(
          `UPDATE accounts
           SET account_status = ?, status_detail = ?, last_checked_at = ?, premium = ?, updated_at = ?
           WHERE phone = ?`
        )
        .run(status, detail.slice(0, 500), now, premium ? 1 : 0, now, phone);
    }
  }

  public deleteAccount(phone: string): void {
    this.db.prepare('DELETE FROM accounts WHERE phone = ?').run(phone);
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
        `INSERT OR IGNORE INTO channels (channel_id, title, channel_type, username, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`
      )
      .run(channelId, title || 'Untitled Channel', channelType, username || null, now, now);
    this.db
      .prepare(
        `UPDATE channels
         SET title = ?, username = COALESCE(?, username), active = 1, updated_at = ?
         WHERE channel_id = ? AND channel_type = ?`
      )
      .run(title || 'Untitled Channel', username || null, now, channelId, channelType);
  }

  public getChannel(channelId: number, channelType?: 'source' | 'destination'): RawChannelRecord | null {
    if (channelType) {
      const row = this.db
        .prepare('SELECT * FROM channels WHERE channel_id = ? AND channel_type = ? LIMIT 1')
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
    const cursorRows = this.db
      .prepare('SELECT dest_id FROM cursors WHERE source_id = ?')
      .all(sourceId) as Array<{ dest_id: number }>;
    for (const row of cursorRows) {
      if (byId.has(row.dest_id)) continue;
      const channel = this.getChannel(row.dest_id, 'destination');
      if (channel) byId.set(channel.channel_id, channel);
    }
    return [...byId.values()];
  }

  public setChannelCompleted(channelId: number, isCompleted: boolean): void {
    this.db
      .prepare(
        `UPDATE channels SET is_completed = ?, updated_at = ?
         WHERE channel_id = ? AND channel_type = 'destination'`
      )
      .run(isCompleted ? 1 : 0, Date.now() / 1000, channelId);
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
    const accessHashStr = BigInt(params.access_hash || 0).toString();
    const state = params.access_state || 'verified';
    const detailStr =
      typeof params.permission_detail === 'string'
        ? params.permission_detail
        : JSON.stringify(params.permission_detail || {});

    this.db
      .prepare(
        `INSERT OR IGNORE INTO channel_access
          (account_phone, channel_id, channel_type, access_hash, title, username, can_read, can_post,
           is_admin, is_owner, access_state, permission_detail, verify_error, last_verified_at, updated_at)
         VALUES (?, ?, ?, CAST(? AS INTEGER), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        params.account_phone,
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

    this.db
      .prepare(
        `UPDATE channel_access
         SET access_hash = CAST(? AS INTEGER), title = ?, username = COALESCE(?, username), can_read = ?, can_post = ?,
             is_admin = ?, is_owner = ?, access_state = ?, permission_detail = ?, verify_error = ?,
             last_verified_at = ?, updated_at = ?
         WHERE account_phone = ? AND channel_id = ? AND channel_type = ?`
      )
      .run(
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
        now,
        params.account_phone,
        params.channel_id,
        params.channel_type
      );
  }

  public getChannelAccess(
    accountPhone: string,
    channelId: number,
    channelType?: 'source' | 'destination'
  ): RawChannelAccessRecord | null {
    if (channelType) {
      const row = this.db
        .prepare(
          `SELECT account_phone, channel_id, channel_type, CAST(access_hash AS TEXT) AS access_hash_str,
                  title, username, can_read, can_post, is_admin, is_owner, access_state,
                  permission_detail, verify_error, last_verified_at, updated_at
           FROM channel_access
           WHERE account_phone = ? AND channel_id = ? AND channel_type = ? LIMIT 1`
        )
        .get(accountPhone, channelId, channelType) as RawChannelAccessRecord | undefined;
      if (row) return row;
    }
    const fallback = this.db
      .prepare(
        `SELECT account_phone, channel_id, channel_type, CAST(access_hash AS TEXT) AS access_hash_str,
                title, username, can_read, can_post, is_admin, is_owner, access_state,
                permission_detail, verify_error, last_verified_at, updated_at
         FROM channel_access
         WHERE account_phone = ? AND channel_id = ? LIMIT 1`
      )
      .get(accountPhone, channelId) as RawChannelAccessRecord | undefined;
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
    const accounts = this.listAccountsRaw();
    const accNames = new Map<string, string>();
    for (const a of accounts) {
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
        is_list: isListChannelTitle(c.title),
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
    this.db.prepare('DELETE FROM transfer_history WHERE source_id = ? AND dest_id = ?').run(sourceId, destId);
    this.db.prepare('DELETE FROM cursors WHERE source_id = ? AND dest_id = ?').run(sourceId, destId);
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
        `INSERT OR IGNORE INTO cursors (source_id, dest_id, last_scanned_id, updated_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(sourceId, destId, lastId, now);
    this.db
      .prepare(
        `UPDATE cursors SET last_scanned_id = MAX(last_scanned_id, ?), updated_at = ?
         WHERE source_id = ? AND dest_id = ?`
      )
      .run(lastId, now, sourceId, destId);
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
        `UPDATE cursors SET last_scanned_id = MIN(last_scanned_id, ?), updated_at = ?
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
        `INSERT OR IGNORE INTO transfer_history
          (source_id, dest_id, msg_id, status, detail, timestamp, dest_msg_id, method,
           account_phone, source_fingerprint, dest_fingerprint, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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

    this.db
      .prepare(
        `UPDATE transfer_history
         SET status = ?, detail = ?, timestamp = ?,
             dest_msg_id = COALESCE(?, dest_msg_id),
             method = COALESCE(?, method),
             account_phone = COALESCE(?, account_phone),
             source_fingerprint = COALESCE(?, source_fingerprint),
             dest_fingerprint = COALESCE(?, dest_fingerprint),
             verified_at = ?
         WHERE source_id = ? AND dest_id = ? AND msg_id = ?`
      )
      .run(
        params.status,
        params.detail || '',
        now,
        params.dest_msg_id ?? null,
        params.method ?? null,
        params.account_phone ?? null,
        params.source_fingerprint ?? null,
        params.dest_fingerprint ?? null,
        params.verified ? now : null,
        params.source_id,
        params.dest_id,
        params.msg_id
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
      this.db
        .prepare('DELETE FROM transfer_history WHERE source_id = ? AND dest_id = ? AND msg_id = ?')
        .run(sourceId, destId, msgId);
      this.rewindCursor(sourceId, destId, msgId - 1);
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

    const cursorRows = this.db
      .prepare('SELECT * FROM cursors ORDER BY updated_at DESC')
      .all() as Array<{
      source_id: number;
      dest_id: number;
      last_scanned_id: number;
      last_verified_id: number | null;
      updated_at: number;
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
      const destChan = channelMap.get(`${cur.dest_id}:destination`);
      if (destChan && isListChannelTitle(destChan.title)) continue; // skip list index cursors here
      const tally = tallyStmt.get(cur.source_id, cur.dest_id) as {
        completed_count: number | null;
        relayed_count: number | null;
        uncertain_count: number | null;
        skipped_count: number | null;
      };
      const destTitle = destChan?.title || titleById.get(cur.dest_id) || `Channel ${cur.dest_id}`;
      const assocList = this.findAssociatedListChannel(cur.dest_id, destTitle);
      out.push({
        source_id: String(cur.source_id),
        dest_id: String(cur.dest_id),
        source_title: titleById.get(cur.source_id) || `Channel ${cur.source_id}`,
        dest_title: destTitle,
        dest_completed: Boolean(destChan?.is_completed),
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
}

export const db = new TeleManagerDatabase();
