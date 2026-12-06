import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const DATA_KEY = Buffer.alloc(32, 11).toString('base64');
const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);
const supportsNodeSqlite = major > 22 || (major === 22 && minor >= 13);

test(
  'database accessors encrypt account credentials at rest and migrate legacy rows',
  { skip: supportsNodeSqlite ? false : 'node:sqlite requires Node 22.13+' },
  async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirrorgram-db-'));
    const dbPath = path.join(dataDir, 'tele_manager.db');

    // Simulate an older MirrorGram/Python database with plaintext credentials.
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE accounts (
        phone TEXT PRIMARY KEY,
        api_id INTEGER NOT NULL,
        api_hash TEXT NOT NULL,
        session_string TEXT NOT NULL DEFAULT ''
      );
    `);
    legacy
      .prepare('INSERT INTO accounts (phone, api_id, api_hash, session_string) VALUES (?, ?, ?, ?)')
      .run('+15550001111', 12345, 'legacy-api-hash-secret', 'legacy-session-secret');
    legacy.close();

    // A pre-encryption safety backup must not remain a plaintext bypass.
    const backupDir = path.join(dataDir, 'db_backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const backupPath = path.join(backupDir, 'tele_manager_manual_legacy.db');
    const backup = new DatabaseSync(backupPath);
    backup.exec(`
      CREATE TABLE accounts (
        phone TEXT PRIMARY KEY,
        api_id INTEGER NOT NULL,
        api_hash TEXT NOT NULL,
        session_string TEXT NOT NULL DEFAULT ''
      );
    `);
    backup
      .prepare('INSERT INTO accounts (phone, api_id, api_hash, session_string) VALUES (?, ?, ?, ?)')
      .run('+15550003333', 24680, 'legacy-backup-hash', 'legacy-backup-session');
    backup.close();

    const previousDataDir = process.env.TELEGRAM_STUDIO_DATA_DIR;
    const previousDataKey = process.env.MIRRORGRAM_DATA_KEY;
    process.env.TELEGRAM_STUDIO_DATA_DIR = dataDir;
    process.env.MIRRORGRAM_DATA_KEY = DATA_KEY;

    try {
      const { db } = await import('../server/db.ts');
      const account = db.getAccountRaw('+15550001111');
      assert.equal(account?.api_hash, 'legacy-api-hash-secret');
      assert.equal(account?.session_string, 'legacy-session-secret');

      db.upsertAccount({
        phone: '+15550002222',
        api_id: 67890,
        api_hash: 'new-api-hash-secret',
        session_string: 'new-session-secret',
        username: 'new_user',
        first_name: 'New',
      });
      assert.equal(db.getAccountRaw('+15550002222')?.api_hash, 'new-api-hash-secret');
      assert.equal(
        db.listAccountsRaw().find((row) => row.phone === '+15550002222')?.session_string,
        'new-session-secret'
      );

      const raw = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = raw
          .prepare('SELECT phone, api_hash, session_string FROM accounts ORDER BY phone')
          .all() as Array<{ phone: string; api_hash: string; session_string: string }>;
        assert.equal(rows.length, 2);
        for (const row of rows) {
          assert.match(row.api_hash, /^mgenc:v1:/);
          assert.match(row.session_string, /^mgenc:v1:/);
          assert.ok(!row.api_hash.includes('api-hash-secret'));
          assert.ok(!row.session_string.includes('session-secret'));
        }
      } finally {
        raw.close();
      }

      // Migration rebuilds the SQLite file so stale plaintext pages are not
      // left behind after legacy credentials are encrypted.
      const bytes = fs.readFileSync(dbPath);
      assert.equal(bytes.includes(Buffer.from('legacy-api-hash-secret')), false);
      assert.equal(bytes.includes(Buffer.from('legacy-session-secret')), false);

      const migratedBackup = new DatabaseSync(backupPath, { readOnly: true });
      try {
        const row = migratedBackup
          .prepare('SELECT api_hash, session_string FROM accounts WHERE phone = ?')
          .get('+15550003333') as { api_hash: string; session_string: string };
        assert.match(row.api_hash, /^mgenc:v1:/);
        assert.match(row.session_string, /^mgenc:v1:/);
      } finally {
        migratedBackup.close();
      }
    } finally {
      if (previousDataDir === undefined) delete process.env.TELEGRAM_STUDIO_DATA_DIR;
      else process.env.TELEGRAM_STUDIO_DATA_DIR = previousDataDir;
      if (previousDataKey === undefined) delete process.env.MIRRORGRAM_DATA_KEY;
      else process.env.MIRRORGRAM_DATA_KEY = previousDataKey;
      try {
        fs.rmSync(dataDir, { recursive: true, force: true });
      } catch {
        // SQLite can keep the file open on Windows until process teardown.
      }
    }
  }
);