import { db, normalizeChannelId } from '../../server/db.ts';
import { ensureWorkspaceDirs } from '../../server/paths.ts';
import { loadRebrandRules } from '../../server/rebrand.ts';
import { initSqliteEngine, type SqliteEngineName } from '../../server/sqliteAdapter.ts';

export interface StorageInitResult {
  sqliteEngine: SqliteEngineName;
}

/**
 * Ensures local data directories exist (`db_backups/`, `Resources/PDFs/`, `Downloads/`,
 * `Exports/`, etc.), creates a default `rebrand_rules.json` if missing, initializes the
 * SQLite backend (`bun:sqlite` in compiled Bun binaries, `node:sqlite` on Node 22+, or
 * `sql.js` fallback), and opens `tele_manager.db` cleanly on a fresh machine.
 */
export async function initializeCoreStorage(): Promise<StorageInitResult> {
  ensureWorkspaceDirs();
  loadRebrandRules();
  const sqliteEngine = await initSqliteEngine();
  db.ensureOpen();
  return { sqliteEngine };
}

/**
 * Flushes and closes the active SQLite connection safely (idempotent).
 */
export function closeCoreStorage(): void {
  try {
    db.close();
  } catch {
    // Ignore close errors during process exit
  }
}

export { db, initSqliteEngine, normalizeChannelId };
