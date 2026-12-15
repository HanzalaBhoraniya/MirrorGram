import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import type { BindParams, Database as SqlJsDatabase, SqlJsStatic } from 'sql.js';
import { restrictPathMode } from './paths.ts';

export type SqliteEngineName = 'bun:sqlite' | 'node:sqlite' | 'sql.js';

export interface SqliteRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface SqliteStatement {
  run(...params: unknown[]): SqliteRunResult;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
}

export interface SqliteConnection {
  readonly engine: SqliteEngineName;
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  flush(): void;
  close(): void;
}

type NodeSqliteCtor = new (
  location: string,
  options?: { readOnly?: boolean }
) => {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): SqliteRunResult;
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Array<Record<string, unknown>>;
  };
  close(): void;
};

type BunSqliteCtor = new (
  filename: string,
  options?: { readonly?: boolean; create?: boolean }
) => {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes?: number | bigint; lastInsertRowid?: number | bigint } | undefined;
    get(...params: unknown[]): Record<string, unknown> | null | undefined;
    all(...params: unknown[]): Array<Record<string, unknown>>;
  };
  close(): void;
};

let initialized = false;
let activeEngine: SqliteEngineName = 'node:sqlite';
let bunSqliteCtor: BunSqliteCtor | null = null;
let nodeSqliteCtor: NodeSqliteCtor | null = null;
let sqlJsModule: SqlJsStatic | null = null;

export function isBunRuntime(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
}

function resolveSqlWasmPath(): string {
  const candidates = [
    process.env.MIRRORGRAM_SQL_WASM_PATH || '',
    typeof __dirname !== 'undefined' ? path.join(__dirname, 'sql-wasm.wasm') : '',
    path.resolve(process.cwd(), 'sql-wasm.wasm'),
    path.resolve(process.cwd(), 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Could not locate sql-wasm.wasm. Checked: ${candidates.join(', ')}`
  );
}

/**
 * Initialize the SQLite engine once at startup.
 * - Uses built-in `bun:sqlite` automatically inside Bun / compiled standalone binaries
 *   so cross-compiled Windows/Linux/macOS/ARM64 executables need zero native `.node` or `.wasm` files.
 * - Uses built-in Node 22+ `node:sqlite` on Node.js runtimes.
 * - Falls back to WebAssembly `sql.js` on older Node runtimes (e.g. Node 20) or when MIRRORGRAM_USE_SQLJS=1.
 */
export async function initSqliteEngine(): Promise<SqliteEngineName> {
  if (initialized) return activeEngine;

  const forceSqlJs = process.env.MIRRORGRAM_USE_SQLJS === '1';

  if (!forceSqlJs && isBunRuntime()) {
    try {
      const bunSpecifier = 'bun' + ':sqlite';
      const mod = (await import(/* @vite-ignore */ bunSpecifier)) as {
        Database?: BunSqliteCtor;
      };
      if (mod && typeof mod.Database === 'function') {
        bunSqliteCtor = mod.Database;
        activeEngine = 'bun:sqlite';
        initialized = true;
        return activeEngine;
      }
    } catch {
      // Fall through to node:sqlite / sql.js if bun:sqlite is unavailable
    }
  }

  if (!forceSqlJs) {
    try {
      // Dynamic specifier prevents bundlers targeting older runtimes from failing on node:sqlite
      const specifier = 'node' + ':sqlite';
      const mod = (await import(/* @vite-ignore */ specifier)) as {
        DatabaseSync?: NodeSqliteCtor;
      };
      if (mod && typeof mod.DatabaseSync === 'function') {
        nodeSqliteCtor = mod.DatabaseSync;
        activeEngine = 'node:sqlite';
        initialized = true;
        return activeEngine;
      }
    } catch {
      // Fall through to sql.js on Node <22.13
    }
  }

  const sqlJsImport = await import('sql.js');
  const initSqlJs = (sqlJsImport.default || sqlJsImport) as unknown as (config?: {
    wasmBinary?: Uint8Array;
    locateFile?: (file: string) => string;
  }) => Promise<SqlJsStatic>;

  const wasmPath = resolveSqlWasmPath();
  const wasmBinary = fs.readFileSync(wasmPath);
  sqlJsModule = await initSqlJs({ wasmBinary });
  activeEngine = 'sql.js';
  initialized = true;
  return activeEngine;
}

export function tryInitNodeSqliteSync(): boolean {
  if (initialized) return activeEngine === 'bun:sqlite' || activeEngine === 'node:sqlite';
  if (process.env.MIRRORGRAM_USE_SQLJS === '1') return false;

  if (isBunRuntime()) {
    try {
      const req = createRequire(import.meta.url);
      const bunSpecifier = 'bun' + ':sqlite';
      const mod = req(bunSpecifier) as { Database?: BunSqliteCtor };
      if (mod && typeof mod.Database === 'function') {
        bunSqliteCtor = mod.Database;
        activeEngine = 'bun:sqlite';
        initialized = true;
        return true;
      }
    } catch {
      // Fall through to node:sqlite
    }
  }

  try {
    const req = createRequire(import.meta.url);
    const specifier = 'node' + ':sqlite';
    const mod = req(specifier) as { DatabaseSync?: NodeSqliteCtor };
    if (mod && typeof mod.DatabaseSync === 'function') {
      nodeSqliteCtor = mod.DatabaseSync;
      activeEngine = 'node:sqlite';
      initialized = true;
      return true;
    }
  } catch {
    // Not available on Node <22.13
  }
  return false;
}

export function getActiveSqliteEngine(): SqliteEngineName {
  return activeEngine;
}

function normalizeBunParams(params: unknown[]): unknown[] {
  if (params.length === 0) return [];
  return params.map((p) => {
    if (p === undefined || p === null) return null;
    if (typeof p === 'boolean') return p ? 1 : 0;
    return p;
  });
}

function normalizeSqlJsParams(params: unknown[]): BindParams {
  if (params.length === 0) return [];
  return params.map((p) => {
    if (p === undefined || p === null) return null;
    if (typeof p === 'bigint') return p.toString();
    if (typeof p === 'boolean') return p ? 1 : 0;
    if (p instanceof Buffer) return new Uint8Array(p);
    if (p instanceof Uint8Array) return p;
    if (typeof p === 'number' || typeof p === 'string') return p;
    return String(p);
  });
}

function isMutatingSql(sql: string): boolean {
  const trimmed = sql.trim().replace(/^\/\*[\s\S]*?\*\/\s*/g, '');
  return /^(INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|REINDEX|VACUUM)\b/i.test(trimmed);
}

class BunSqliteConnection implements SqliteConnection {
  public readonly engine = 'bun:sqlite' as const;
  private raw: InstanceType<BunSqliteCtor>;
  private closed = false;

  constructor(filePath: string, options?: { readOnly?: boolean }) {
    if (!bunSqliteCtor) {
      throw new Error('bun:sqlite is not initialized.');
    }
    const readOnly = Boolean(options?.readOnly);
    this.raw = new bunSqliteCtor(
      filePath,
      readOnly ? { readonly: true, create: false } : { create: true }
    );
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  prepare(sql: string): SqliteStatement {
    const stmt = this.raw.prepare(sql);
    return {
      run: (...params: unknown[]): SqliteRunResult => {
        const res = stmt.run(...normalizeBunParams(params));
        return {
          changes: res?.changes ?? 0,
          lastInsertRowid: res?.lastInsertRowid ?? 0,
        };
      },
      get: (...params: unknown[]): Record<string, unknown> | undefined => {
        const row = stmt.get(...normalizeBunParams(params));
        return row === null || row === undefined ? undefined : row;
      },
      all: (...params: unknown[]): Array<Record<string, unknown>> => {
        const rows = stmt.all(...normalizeBunParams(params));
        return Array.isArray(rows) ? rows : [];
      },
    };
  }

  flush(): void {
    // bun:sqlite writes directly to disk
  }

  close(): void {
    if (this.closed) return;
    this.raw.close();
    this.closed = true;
  }
}

class NodeSqliteConnection implements SqliteConnection {
  public readonly engine = 'node:sqlite' as const;
  private raw: InstanceType<NodeSqliteCtor>;
  private closed = false;

  constructor(filePath: string, options?: { readOnly?: boolean }) {
    if (!nodeSqliteCtor) {
      throw new Error('node:sqlite is not initialized.');
    }
    this.raw = options ? new nodeSqliteCtor(filePath, options) : new nodeSqliteCtor(filePath);
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  prepare(sql: string): SqliteStatement {
    const stmt = this.raw.prepare(sql);
    return {
      run: (...params: unknown[]) => stmt.run(...params),
      get: (...params: unknown[]) => stmt.get(...params),
      all: (...params: unknown[]) => stmt.all(...params),
    };
  }

  flush(): void {
    // node:sqlite writes directly to disk
  }

  close(): void {
    if (this.closed) return;
    this.raw.close();
    this.closed = true;
  }
}

class SqlJsConnection implements SqliteConnection {
  public readonly engine = 'sql.js' as const;
  private raw: SqlJsDatabase;
  private readonly filePath: string;
  private readonly readOnly: boolean;
  private inTransaction = false;
  private dirty = false;
  private closed = false;

  constructor(filePath: string, options?: { readOnly?: boolean }) {
    if (!sqlJsModule) {
      throw new Error('sql.js is not initialized. Call initSqliteEngine() first.');
    }
    this.filePath = filePath;
    this.readOnly = Boolean(options?.readOnly);

    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath);
      this.raw = new sqlJsModule.Database(new Uint8Array(data));
    } else if (this.readOnly) {
      throw new Error(`SQLite file not found: ${filePath}`);
    } else {
      this.raw = new sqlJsModule.Database();
      this.dirty = true;
      this.flush();
    }
  }

  exec(sql: string): void {
    const trimmed = sql.trim();
    if (/^PRAGMA\s+(busy_timeout|journal_mode|synchronous)\b/i.test(trimmed)) {
      return;
    }
    if (/^BEGIN\b/i.test(trimmed)) {
      this.raw.run('BEGIN TRANSACTION;');
      this.inTransaction = true;
      return;
    }
    if (/^COMMIT\b/i.test(trimmed)) {
      this.raw.run('COMMIT;');
      this.inTransaction = false;
      if (this.dirty) {
        this.flush();
      }
      return;
    }
    if (/^ROLLBACK\b/i.test(trimmed)) {
      try {
        this.raw.run('ROLLBACK;');
      } finally {
        this.inTransaction = false;
        this.dirty = false;
      }
      return;
    }

    this.raw.exec(sql);
    if (!this.readOnly && isMutatingSql(sql)) {
      this.dirty = true;
      if (!this.inTransaction) {
        this.flush();
      }
    }
  }

  prepare(sql: string): SqliteStatement {
    const conn = this;
    const mutating = isMutatingSql(sql);

    return {
      run(...params: unknown[]): SqliteRunResult {
        const stmt = conn.raw.prepare(sql);
        try {
          stmt.bind(normalizeSqlJsParams(params));
          stmt.step();
        } finally {
          stmt.free();
        }
        const changes = conn.raw.getRowsModified();
        let lastInsertRowid = 0;
        const idStmt = conn.raw.prepare('SELECT last_insert_rowid() AS id');
        try {
          if (idStmt.step()) {
            const row = idStmt.getAsObject() as { id?: number };
            lastInsertRowid = Number(row.id || 0);
          }
        } finally {
          idStmt.free();
        }

        if (!conn.readOnly && mutating) {
          conn.dirty = true;
          if (!conn.inTransaction) {
            conn.flush();
          }
        }
        return { changes, lastInsertRowid };
      },

      get(...params: unknown[]): Record<string, unknown> | undefined {
        const stmt = conn.raw.prepare(sql);
        try {
          stmt.bind(normalizeSqlJsParams(params));
          if (!stmt.step()) return undefined;
          return stmt.getAsObject() as Record<string, unknown>;
        } finally {
          stmt.free();
        }
      },

      all(...params: unknown[]): Array<Record<string, unknown>> {
        const stmt = conn.raw.prepare(sql);
        const rows: Array<Record<string, unknown>> = [];
        try {
          stmt.bind(normalizeSqlJsParams(params));
          while (stmt.step()) {
            rows.push(stmt.getAsObject() as Record<string, unknown>);
          }
        } finally {
          stmt.free();
        }
        return rows;
      },
    };
  }

  flush(): void {
    if (this.readOnly || this.closed) return;
    const data = Buffer.from(this.raw.export());
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    restrictPathMode(tmp, 0o600);
    fs.renameSync(tmp, this.filePath);
    restrictPathMode(this.filePath, 0o600);
    this.dirty = false;
  }

  close(): void {
    if (this.closed) return;
    if (!this.readOnly && this.dirty) {
      try {
        this.flush();
      } catch {
        // ignore flush errors during close
      }
    }
    this.raw.close();
    this.closed = true;
  }
}

export function openSqliteDatabase(
  filePath: string,
  options?: { readOnly?: boolean }
): SqliteConnection {
  if (!initialized && !tryInitNodeSqliteSync()) {
    throw new Error('SQLite engine not initialized. Call await initSqliteEngine() before opening DB.');
  }
  if (activeEngine === 'bun:sqlite') {
    return new BunSqliteConnection(filePath, options);
  }
  if (activeEngine === 'node:sqlite') {
    return new NodeSqliteConnection(filePath, options);
  }
  return new SqlJsConnection(filePath, options);
}
