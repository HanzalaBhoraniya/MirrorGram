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
export const UPLOAD_TEMP_FOLDER = path.join(BASE_DIR, 'temp_uploads');
export const DOWNLOADS_DIR = path.join(BASE_DIR, 'Downloads');
export const EXPORTS_DIR = path.join(BASE_DIR, 'Exports');
export const LOG_PATH = path.join(BASE_DIR, 'backup.log');

const MAX_LOG_FILE_BYTES = 2 * 1024 * 1024;
const KEEP_LOG_FILE_BYTES = 1 * 1024 * 1024;
const MAX_LOG_READ_BYTES = 256 * 1024;

export function restrictPathMode(targetPath: string, mode: number): void {
  if (process.platform === 'win32') return;
  try {
    fs.chmodSync(targetPath, mode);
  } catch {
    // Some network/removable filesystems do not support POSIX modes.
  }
}

export function ensureWorkspaceDirs(): void {
  for (const dir of [
    BASE_DIR,
    DB_BACKUP_DIR,
    RESOURCES_DIR,
    PDF_DIR,
    THUMBNAILS_DIR,
    DOWNLOADS_DIR,
    EXPORTS_DIR,
    TEMP_FOLDER,
    UPLOAD_TEMP_FOLDER,
  ]) {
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

/**
 * Normalizes a phone number into canonical E.164-like form (+<digits>) so
 * "+1 555 123 4567" and "+15551234567" map to the same account record.
 */
export function normalizePhoneNumber(phone: string | null | undefined): string {
  const trimmed = String(phone || '').trim();
  if (!trimmed) return '';
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return trimmed;
  return `+${digits}`;
}

export function maskPhone(phone: string | null | undefined): string {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length < 5) return '***';
  return `***${digits.slice(-4)}`;
}

const SECRET_KEY_RE = /(session|api_hash|api_key|apiKey|password|code|auth_key|token|secret)/i;

const ACTIVE_REDACTION_SECRETS = new Set<string>();

export function registerActiveSecretForRedaction(secret: string | null | undefined): void {
  const val = String(secret || '').trim();
  if (val.length >= 6) {
    ACTIVE_REDACTION_SECRETS.add(val);
  }
}

export function clearRegisteredRedactionSecrets(): void {
  ACTIVE_REDACTION_SECRETS.clear();
}

export function redactText(input: string): string {
  let out = String(input || '')
    .replace(
      /(api[_ -]?hash|api[_ -]?id|api[_ -]?key|session[_ -]?string|password|login[_ -]?code|phone[_ -]?code|bot[_ -]?token|x-goog-api-key)\s*[:=]\s*[^ ,;\n"']+/gi,
      '$1=<REDACTED>'
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}/gi, 'Bearer <REDACTED>')
    .replace(/AIza[A-Za-z0-9_-]{20,}/g, '<AI_KEY_REDACTED>')
    .replace(/\bAQ\.[A-Za-z0-9._-]{16,}/g, '<AI_KEY_REDACTED>')
    .replace(/gsk_[A-Za-z0-9_-]{16,}/g, '<AI_KEY_REDACTED>')
    .replace(/sk-or-(?:v1-)?[A-Za-z0-9_-]{16,}/g, '<AI_KEY_REDACTED>')
    .replace(/sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{16,}/g, '<AI_KEY_REDACTED>')
    .replace(/tg:\/\/login\?token=[^\s"'&)]+/gi, 'tg://login?token=<REDACTED>')
    .replace(/1[A-Za-z0-9+/_-]{90,}={0,2}/g, '<SESSION_REDACTED>');

  for (const secret of ACTIVE_REDACTION_SECRETS) {
    if (secret && out.includes(secret)) {
      out = out.split(secret).join('<REDACTED>');
    }
  }
  return out;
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

function rotateLogIfNeeded(): void {
  try {
    if (!fs.existsSync(LOG_PATH)) return;
    const st = fs.statSync(LOG_PATH);
    if (st.size <= MAX_LOG_FILE_BYTES) return;

    const fd = fs.openSync(LOG_PATH, 'r');
    const keepBytes = Math.min(st.size, KEEP_LOG_FILE_BYTES);
    const buf = Buffer.alloc(keepBytes);
    try {
      fs.readSync(fd, buf, 0, keepBytes, st.size - keepBytes);
    } finally {
      fs.closeSync(fd);
    }
    let sliceText = buf.toString('utf8');
    const firstNewline = sliceText.indexOf('\n');
    if (firstNewline >= 0 && firstNewline < sliceText.length - 1) {
      sliceText = sliceText.slice(firstNewline + 1);
    }
    const tmpPath = `${LOG_PATH}.tmp`;
    fs.writeFileSync(tmpPath, sliceText, { encoding: 'utf8', mode: 0o600 });
    restrictPathMode(tmpPath, 0o600);
    fs.renameSync(tmpPath, LOG_PATH);
    restrictPathMode(LOG_PATH, 0o600);
  } catch {
    // Never interrupt logging on rotation failure
  }
}

export function appendDiagnosticLog(
  level: 'INFO' | 'WARN' | 'ERROR' | 'DEBUG',
  event: string,
  details: Record<string, unknown> = {}
): void {
  try {
    ensureWorkspaceDirs();
    rotateLogIfNeeded();
    const ts = new Date().toISOString();
    const line = `${ts} | ${level.padEnd(5)} | ${event} | ${JSON.stringify(sanitizeLogDetails(details))}\n`;
    fs.appendFileSync(LOG_PATH, line, { encoding: 'utf8', mode: 0o600 });
    restrictPathMode(LOG_PATH, 0o600);
  } catch {
    // Diagnostics must never interrupt application logic.
  }
}

export function readRecentLogs(maxLines = 250): string[] {
  try {
    if (!fs.existsSync(LOG_PATH)) return [];
    const st = fs.statSync(LOG_PATH);
    if (st.size === 0) return [];
    const readBytes = Math.min(st.size, MAX_LOG_READ_BYTES);
    const fd = fs.openSync(LOG_PATH, 'r');
    const buf = Buffer.alloc(readBytes);
    try {
      fs.readSync(fd, buf, 0, readBytes, st.size - readBytes);
    } finally {
      fs.closeSync(fd);
    }
    let content = buf.toString('utf8');
    if (st.size > readBytes) {
      const firstNewline = content.indexOf('\n');
      if (firstNewline >= 0) {
        content = content.slice(firstNewline + 1);
      }
    }
    const lines = content.split(/\r?\n/).filter(Boolean);
    return lines.slice(-maxLines);
  } catch {
    return [];
  }
}

export function cleanupTempDir(): void {
  try {
    if (fs.existsSync(TEMP_FOLDER)) {
      for (const entry of fs.readdirSync(TEMP_FOLDER)) {
        const full = path.join(TEMP_FOLDER, entry);
        fs.rmSync(full, { recursive: true, force: true });
      }
    }
    // Clean only stale files (> 1 hour old) in UPLOAD_TEMP_FOLDER so active uploads are never deleted
    if (fs.existsSync(UPLOAD_TEMP_FOLDER)) {
      const cutoff = Date.now() - 60 * 60 * 1000;
      for (const entry of fs.readdirSync(UPLOAD_TEMP_FOLDER)) {
        const full = path.join(UPLOAD_TEMP_FOLDER, entry);
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs < cutoff) {
            fs.rmSync(full, { recursive: true, force: true });
          }
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // Ignore cleanup errors on temp files
  }
}
