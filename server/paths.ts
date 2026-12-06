import fs from 'fs';
import path from 'path';

export const BASE_DIR = process.env.TELEGRAM_STUDIO_DATA_DIR
  ? path.resolve(process.env.TELEGRAM_STUDIO_DATA_DIR)
  : path.resolve(process.cwd(), 'TelegramBackup');
export const DB_PATH = path.join(BASE_DIR, 'tele_manager.db');
export const DB_BACKUP_DIR = path.join(BASE_DIR, 'db_backups');
export const RESOURCES_DIR = path.join(BASE_DIR, 'Resources');
export const PDF_DIR = path.join(RESOURCES_DIR, 'PDFs');
export const THUMBNAILS_DIR = path.join(RESOURCES_DIR, 'Thumbnails');
export const DEFAULT_THUMBNAIL_PATH = path.join(THUMBNAILS_DIR, 'cover.jpg');
export const REBRAND_RULES_FILE = path.join(RESOURCES_DIR, 'rebrand_rules.json');
export const TEMP_FOLDER = path.join(BASE_DIR, 'temp_relay');
export const LOG_PATH = path.join(BASE_DIR, 'backup.log');

export function restrictPathMode(targetPath: string, mode: number): void {
  if (process.platform === 'win32') return;
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // Some network/removable filesystems do not support POSIX modes.
  }
}

export function ensureWorkspaceDirs(): void {
  for (const dir of [BASE_DIR, DB_BACKUP_DIR, RESOURCES_DIR, PDF_DIR, THUMBNAILS_DIR, TEMP_FOLDER]) {
    fs.mkdirSync(dir, { recursive: true });
    restrictPathMode(dir, 0o700);
  }
}

ensureWorkspaceDirs();

/**
 * Resolve a user-supplied filename strictly inside baseDir, preventing path traversal.
 */
export function resolveSafePath(baseDir: string, targetName: string): string {
  const normalizedBase = path.resolve(baseDir);
  const resolved = path.resolve(normalizedBase, targetName);
  if (!resolved.startsWith(normalizedBase + path.sep)) {
    throw new Error('Invalid file path outside workspace boundary.');
  }
  return resolved;
}

export function maskPhone(phone: string | null | undefined): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 5) return '***';
  return `***${digits.slice(-4)}`;
}

const SECRET_KEY_RE = /(session|api_hash|password|code|auth_key|token|secret)/i;

export function redactText(input: string): string {
  return String(input || '')
    .replace(
      /(api[_ -]?hash|session[_ -]?string|password|login[_ -]?code|phone[_ -]?code|bot[_ -]?token)\s*[:=]\s*[^ ,;\n]+/gi,
      '$1=<REDACTED>'
    )
    .replace(/1[A-Za-z0-9_-]{90,}/g, '<SESSION_REDACTED>');
}

function sanitizeLogDetails(details: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (SECRET_KEY_RE.test(k)) {
      out[k] = '<REDACTED>';
    } else if (k.toLowerCase().includes('phone') && typeof v === 'string') {
      out[k] = maskPhone(v);
    } else if (typeof v === 'string') {
      out[k] = redactText(v).slice(0, 600);
    } else if (v instanceof Error) {
      out[k] = { name: v.name, message: redactText(v.message).slice(0, 400) };
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function appendDiagnosticLog(
  level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG',
  event: string,
  details: Record<string, unknown> = {}
): void {
  try {
    ensureWorkspaceDirs();
    const ts = new Date().toISOString();
    const line = `${ts} | ${level.padEnd(5)} | ${event} | ${JSON.stringify(sanitizeLogDetails(details))}\n`;
    fs.appendFileSync(LOG_PATH, line, 'utf8');
  } catch {
    // Diagnostics must never interrupt application logic.
  }
}

export function readRecentLogs(maxLines = 250): string[] {
  try {
    if (!fs.existsSync(LOG_PATH)) return [];
    const content = fs.readFileSync(LOG_PATH, 'utf8');
    const lines = content.split(/\r?\n/).filter(Boolean);
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}

export function cleanupTempDir(): void {
  try {
    if (!fs.existsSync(TEMP_FOLDER)) return;
    for (const entry of fs.readdirSync(TEMP_FOLDER)) {
      const full = path.join(TEMP_FOLDER, entry);
      fs.rmSync(full, { recursive: true, force: true });
    }
  } catch {
    // Ignore cleanup errors on temp files
  }
}
