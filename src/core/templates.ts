import fs from 'fs';
import path from 'path';
import { db } from './db.ts';

export const DEFAULT_OUTPUT_TEMPLATE = './Downloads/%(channel)s/%(date)s_%(id)s.%(ext)s';
export const DEFAULT_PRESERVE_OUTPUT_TEMPLATE = './Downloads/%(channel)s/%(id)s_%(title)s.%(ext)s';

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export interface TemplateVariables {
  channel: string;
  channel_id: string | number;
  id: number;
  date: string | number; // YYYY-MM-DD or Unix epoch seconds
  filename: string; // original filename (with or without ext)
  title?: string; // optional explicit title (falls back to real filename -> caption first line -> id)
  caption?: string; // optional message caption text
  ext: string;
  type: string;
}

const SYNTHETIC_FILENAME_RE = /^(?:msg|photo|video|audio|voice|doc|document|animation|file|sticker)_\d+$/i;

/**
 * Formats a Unix epoch timestamp (in seconds) or date string as `YYYY-MM-DD` (UTC).
 */
export function formatIsoDateUtc(input: string | number): string {
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.trim())) {
    return input.trim();
  }
  const sec = Number(input);
  const d = Number.isFinite(sec) && sec > 0 ? new Date(sec * 1000) : new Date();
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Sanitizes a single filename or directory segment by stripping OS-illegal characters
 * (`<>:"/\|?*` + ASCII control characters), preventing traversal (`..`), and guarding
 * Windows reserved device names.
 */
export function sanitizePathSegment(raw: string, fallback = 'untitled', maxBytes = 160): string {
  let cleaned = String(raw || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (!cleaned || cleaned === '.' || cleaned === '..') {
    cleaned = fallback;
  }
  if (WINDOWS_RESERVED_RE.test(cleaned)) {
    cleaned = `_${cleaned}`;
  }

  while (Buffer.byteLength(cleaned, 'utf8') > maxBytes && cleaned.length > 1) {
    cleaned = cleaned.slice(0, -1).trimEnd();
  }

  return cleaned || fallback;
}

function stripExtension(filename: string): string {
  const raw = String(filename || '').trim();
  const match = raw.match(/\.([A-Za-z0-9]{1,16})$/);
  if (match && match.index !== undefined && match.index > 0) {
    return raw.slice(0, match.index);
  }
  return raw;
}

function extractFirstCaptionLine(caption: string | undefined): string {
  if (!caption) return '';
  for (const rawLine of String(caption).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

function sanitizeCaptionSnippet(caption: string | undefined, maxBytes = 100): string {
  if (!caption) return '';
  const flattened = String(caption).replace(/[\r\n]+/g, ' ').trim();
  if (!flattened) return '';
  return sanitizePathSegment(flattened, '', maxBytes);
}

/**
 * Expands a `yt-dlp`-style output template into a safe filesystem path while
 * preserving directory separators from the template itself and sanitizing every
 * placeholder value against OS-illegal characters (`<>:"/\|?*`).
 */
export function expandOutputTemplate(
  template: string | undefined,
  vars: TemplateVariables,
  cwd: string = process.cwd()
): { rendered: string; resolvedPath: string } {
  const tpl = String(template || '').trim() || DEFAULT_OUTPUT_TEMPLATE;
  const dateStr = formatIsoDateUtc(vars.date);
  const safeChannel = sanitizePathSegment(vars.channel, `channel_${vars.channel_id}`);
  const safeChannelId = sanitizePathSegment(String(vars.channel_id), '0');
  const safeId = sanitizePathSegment(String(vars.id), '0');
  const rawBaseName = stripExtension(vars.filename);
  const safeBaseName = sanitizePathSegment(rawBaseName, `msg_${vars.id}`);
  const isRealFilename = Boolean(rawBaseName.trim()) && !SYNTHETIC_FILENAME_RE.test(rawBaseName.trim());
  const firstCaptionLine = extractFirstCaptionLine(vars.caption);
  const rawTitle =
    (typeof vars.title === 'string' && vars.title.trim()) ||
    (isRealFilename ? rawBaseName.trim() : '') ||
    firstCaptionLine ||
    rawBaseName.trim() ||
    safeId;
  const safeTitle = sanitizePathSegment(rawTitle, safeId, 140);
  const safeCaption = sanitizeCaptionSnippet(vars.caption, 100);
  const safeExt = sanitizePathSegment(
    String(vars.ext || '').replace(/^\.+/, '').toLowerCase(),
    'bin',
    24
  );
  const safeType = sanitizePathSegment(vars.type, 'doc', 32);

  const lookup: Record<string, string> = {
    channel: safeChannel,
    channel_id: safeChannelId,
    id: safeId,
    date: dateStr,
    filename: safeBaseName,
    title: safeTitle,
    caption: safeCaption,
    ext: safeExt,
    type: safeType,
  };

  // Replace known %(key)s placeholders
  const replaced = tpl.replace(/%\(([a-zA-Z0-9_]+)\)s/g, (_match, key: string) => {
    const k = key.toLowerCase();
    return Object.prototype.hasOwnProperty.call(lookup, k) ? lookup[k] : '';
  });

  // Preserve template directory separators while sanitizing each non-root segment
  const isAbsPosix = replaced.startsWith('/');
  const winDriveMatch = replaced.match(/^([A-Za-z]:)[\\/]/);
  const rawSegments = replaced.split(/[\\/]+/);
  const sanitizedSegments: string[] = [];

  for (let i = 0; i < rawSegments.length; i++) {
    const seg = rawSegments[i];
    if (!seg) continue;
    if (i === 0 && seg === '.') {
      sanitizedSegments.push('.');
      continue;
    }
    if (i === 0 && winDriveMatch && seg === winDriveMatch[1]) {
      sanitizedSegments.push(seg);
      continue;
    }
    if (seg === '..') {
      // Allow explicit parent navigation in the user's static template prefix only if not from placeholder
      sanitizedSegments.push('..');
      continue;
    }
    sanitizedSegments.push(sanitizePathSegment(seg, 'file', 180));
  }

  const joined = isAbsPosix
    ? `/${sanitizedSegments.join(path.sep)}`
    : sanitizedSegments.join(path.sep) || `${safeId}.${safeExt}`;

  const resolvedPath = path.resolve(cwd, joined);
  return {
    rendered: joined,
    resolvedPath,
  };
}

/**
 * Tracks completed message downloads across both SQLite (`tele_manager.db` `downloads` table)
 * and an optional `yt-dlp`-compatible `--download-archive <file>` text file.
 */
export class DownloadArchiveTracker {
  private readonly archiveFilePath: string | null;
  private readonly fileEntries = new Set<string>();
  private readonly useDb: boolean;

  constructor(options: { archiveFile?: string; useDb?: boolean } = {}) {
    this.archiveFilePath = options.archiveFile ? path.resolve(options.archiveFile) : null;
    this.useDb = options.useDb !== false;

    if (this.archiveFilePath && fs.existsSync(this.archiveFilePath)) {
      const content = fs.readFileSync(this.archiveFilePath, 'utf8');
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#')) continue;
        const parts = line.split(/\s+/);
        if (parts.length >= 3 && parts[0].toLowerCase() === 'telegram') {
          this.fileEntries.add(`${parts[1]}:${parts[2]}`);
        } else if (parts.length === 2) {
          this.fileEntries.add(`${parts[0]}:${parts[1]}`);
        }
      }
    }
  }

  public has(channelId: number, msgId: number): boolean {
    const key = `${channelId}:${msgId}`;
    if (this.fileEntries.has(key)) return true;
    if (this.useDb && db.hasCompletedDownload(channelId, msgId)) return true;
    return false;
  }

  public markCompleted(entry: {
    channelId: number;
    msgId: number;
    filePath: string;
    sizeBytes: number;
    mediaType: string;
  }): void {
    const key = `${entry.channelId}:${entry.msgId}`;
    if (this.useDb) {
      db.upsertDownloadRecord({
        channel_id: entry.channelId,
        msg_id: entry.msgId,
        file_path: entry.filePath,
        size_bytes: entry.sizeBytes,
        media_type: entry.mediaType,
        status: 'completed',
      });
    }
    if (this.archiveFilePath && !this.fileEntries.has(key)) {
      fs.mkdirSync(path.dirname(this.archiveFilePath), { recursive: true });
      fs.appendFileSync(
        this.archiveFilePath,
        `telegram ${entry.channelId} ${entry.msgId}\n`,
        'utf8'
      );
    }
    this.fileEntries.add(key);
  }
}
