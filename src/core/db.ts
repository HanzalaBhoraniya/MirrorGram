import { db, normalizeChannelId } from '../../server/db.ts';
import { ensureWorkspaceDirs } from '../../server/paths.ts';
import { initSqliteEngine } from '../../server/sqliteAdapter.ts';

export interface StorageInitResult {
  sqliteEngine: string;
}

/**
 * Ensures local data directories exist, initializes the SQLite backend
 * (native `node:sqlite` or `sql.js` fallback), and opens `tele_manager.db`.
 */
export async function initializeCoreStorage(): Promise<StorageInitResult> {
  ensureWorkspaceDirs();
  const sqliteEngine = await initSqliteEngine();
  db.ensureOpen();
  return { sqliteEngine };
}

export { db, initSqliteEngine, normalizeChannelId };
