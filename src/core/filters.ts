import type { Command } from 'commander';
import path from 'path';
import { Api } from 'telegram';
import { CliExitError } from './output.ts';

export type MediaType =
  | 'photo'
  | 'video'
  | 'doc'
  | 'audio'
  | 'voice'
  | 'animation'
  | 'text';

export const VALID_MEDIA_TYPES: readonly MediaType[] = [
  'photo',
  'video',
  'doc',
  'audio',
  'voice',
  'animation',
  'text',
];

const MEDIA_TYPE_ALIASES: Record<string, MediaType> = {
  photo: 'photo',
  photos: 'photo',
  image: 'photo',
  images: 'photo',
  img: 'photo',
  video: 'video',
  videos: 'video',
  vid: 'video',
  doc: 'doc',
  docs: 'doc',
  document: 'doc',
  documents: 'doc',
  file: 'doc',
  files: 'doc',
  audio: 'audio',
  music: 'audio',
  voice: 'voice',
  voicenote: 'voice',
  animation: 'animation',
  animations: 'animation',
  gif: 'animation',
  gifs: 'animation',
  text: 'text',
  txt: 'text',
};

export interface FilterCliOptions {
  types?: string;
  ext?: string;
  minSize?: string;
  maxSize?: string;
  after?: string;
  before?: string;
  match?: string;
  excludeMatch?: string;
}

export interface CompiledMessageFilter {
  types: Set<MediaType> | null;
  extensions: Set<string> | null;
  minSizeBytes: number | null;
  maxSizeBytes: number | null;
  afterEpochSec: number | null;
  beforeEpochSec: number | null;
  matchRegex: RegExp | null;
  excludeMatchRegex: RegExp | null;
  raw: FilterCliOptions;
  isActive: boolean;
}

export interface FilterableMessage {
  id: number;
  type: MediaType;
  filename: string | null;
  ext: string | null;
  sizeBytes: number;
  dateEpochSec: number;
  caption: string;
}

const SIZE_UNIT_MULTIPLIERS: Record<string, number> = {
  '': 1,
  b: 1,
  k: 1024,
  kb: 1024,
  kib: 1024,
  m: 1024 ** 2,
  mb: 1024 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1024 ** 3,
  gib: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1024 ** 4,
  tib: 1024 ** 4,
};

/**
 * Parses human-readable byte sizes such as `500KB`, `10MB`, `1.5GB`, `2G`, or raw byte counts (`4096`).
 */
export function parseHumanSize(raw: string, flagName = 'size'): number {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new CliExitError(`Invalid ${flagName}: value cannot be empty.`, 2);
  }
  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*([a-zA-Z]*)$/);
  if (!match) {
    throw new CliExitError(
      `Invalid ${flagName} "${raw}". Examples: 500KB, 10MB, 1.5GB, or raw bytes like 4096.`,
      2
    );
  }
  const num = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multiplier = SIZE_UNIT_MULTIPLIERS[unit];
  if (!Number.isFinite(num) || num < 0 || multiplier === undefined) {
    throw new CliExitError(
      `Unsupported size unit "${match[2]}" in "${raw}". Use B, KB, MB, GB, or TB.`,
      2
    );
  }
  return Math.round(num * multiplier);
}

/**
 * Formats a byte count into a concise human-readable string (e.g. `12.4 MB`).
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(2)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

/**
 * Parses an ISO date (`YYYY-MM-DD`) into an inclusive UTC epoch boundary in seconds.
 */
export function parseIsoDateBoundary(raw: string, bound: 'after' | 'before'): number {
  const trimmed = String(raw || '').trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) {
    throw new CliExitError(
      `Invalid --${bound} date "${raw}". Expected ISO format YYYY-MM-DD (e.g. 2025-03-15).`,
      2
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new CliExitError(`Invalid calendar date in --${bound}: "${raw}".`, 2);
  }
  if (bound === 'after') {
    return Math.floor(Date.UTC(year, month - 1, day, 0, 0, 0) / 1000);
  }
  return Math.floor(Date.UTC(year, month - 1, day, 23, 59, 59) / 1000);
}

export function normalizeTypesList(raw: string): Set<MediaType> {
  const tokens = String(raw || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new CliExitError(
      `--types cannot be empty. Valid values: ${VALID_MEDIA_TYPES.join(', ')}.`,
      2
    );
  }
  const out = new Set<MediaType>();
  for (const token of tokens) {
    const mapped = MEDIA_TYPE_ALIASES[token];
    if (!mapped) {
      throw new CliExitError(
        `Unknown media type "${token}" in --types. Valid values: ${VALID_MEDIA_TYPES.join(', ')}.`,
        2
      );
    }
    out.add(mapped);
  }
  return out;
}

export function normalizeExtList(raw: string): Set<string> {
  const tokens = String(raw || '')
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/^\.+/, ''))
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new CliExitError('--ext cannot be empty. Example: --ext .pdf,.mkv,zip', 2);
  }
  return new Set(tokens);
}

function compileRegexFlag(raw: string, flagName: string): RegExp {
  try {
    return new RegExp(raw, 'i');
  } catch (err) {
    throw new CliExitError(
      `Invalid regex for ${flagName} ("${raw}"): ${err instanceof Error ? err.message : String(err)}`,
      2
    );
  }
}

export function compileMessageFilter(opts: FilterCliOptions = {}): CompiledMessageFilter {
  const types = opts.types !== undefined && opts.types.trim() ? normalizeTypesList(opts.types) : null;
  const extensions = opts.ext !== undefined && opts.ext.trim() ? normalizeExtList(opts.ext) : null;
  const minSizeBytes =
    opts.minSize !== undefined && opts.minSize.trim()
      ? parseHumanSize(opts.minSize, '--min-size')
      : null;
  const maxSizeBytes =
    opts.maxSize !== undefined && opts.maxSize.trim()
      ? parseHumanSize(opts.maxSize, '--max-size')
      : null;
  const afterEpochSec =
    opts.after !== undefined && opts.after.trim()
      ? parseIsoDateBoundary(opts.after, 'after')
      : null;
  const beforeEpochSec =
    opts.before !== undefined && opts.before.trim()
      ? parseIsoDateBoundary(opts.before, 'before')
      : null;
  const matchRegex =
    opts.match !== undefined && opts.match.trim()
      ? compileRegexFlag(opts.match, '--match')
      : null;
  const excludeMatchRegex =
    opts.excludeMatch !== undefined && opts.excludeMatch.trim()
      ? compileRegexFlag(opts.excludeMatch, '--exclude-match')
      : null;

  if (minSizeBytes !== null && maxSizeBytes !== null && minSizeBytes > maxSizeBytes) {
    throw new CliExitError(
      `--min-size (${formatBytes(minSizeBytes)}) cannot be greater than --max-size (${formatBytes(maxSizeBytes)}).`,
      2
    );
  }
  if (afterEpochSec !== null && beforeEpochSec !== null && afterEpochSec > beforeEpochSec) {
    throw new CliExitError(
      `--after (${opts.after}) cannot be later than --before (${opts.before}).`,
      2
    );
  }

  const isActive = Boolean(
    types ||
      extensions ||
      minSizeBytes !== null ||
      maxSizeBytes !== null ||
      afterEpochSec !== null ||
      beforeEpochSec !== null ||
      matchRegex ||
      excludeMatchRegex
  );

  return {
    types,
    extensions,
    minSizeBytes,
    maxSizeBytes,
    afterEpochSec,
    beforeEpochSec,
    matchRegex,
    excludeMatchRegex,
    raw: opts,
    isActive,
  };
}

function guessExtensionFromMime(mimeType: string | undefined, fallback: string): string {
  const mime = String(mimeType || '').toLowerCase().split(';')[0].trim();
  const known: Record<string, string> = {
    'video/mp4': 'mp4',
    'video/x-matroska': 'mkv',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'video/x-msvideo': 'avi',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/ogg': 'ogg',
    'audio/flac': 'flac',
    'audio/wav': 'wav',
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'application/pdf': 'pdf',
    'application/zip': 'zip',
    'application/x-rar-compressed': 'rar',
    'application/x-7z-compressed': '7z',
    'application/vnd.android.package-archive': 'apk',
    'text/plain': 'txt',
  };
  if (known[mime]) return known[mime];
  const sub = mime.split('/')[1]?.replace(/[^a-z0-9]/g, '');
  return sub || fallback;
}

export function estimatePhotoSizeBytes(photo: Api.Photo): number {
  let largest = 0;
  for (const s of photo.sizes || []) {
    const anySize = s as { size?: number; sizes?: number[]; bytes?: Buffer };
    if (typeof anySize.size === 'number' && anySize.size > largest) {
      largest = anySize.size;
    } else if (Array.isArray(anySize.sizes) && anySize.sizes.length > 0) {
      const top = Number(anySize.sizes[anySize.sizes.length - 1] || 0);
      if (top > largest) largest = top;
    } else if (anySize.bytes && Buffer.isBuffer(anySize.bytes) && anySize.bytes.length > largest) {
      largest = anySize.bytes.length;
    }
  }
  return largest;
}

/**
 * Extracts normalized metadata from a GramJS `Api.Message` for filtering and templating.
 */
export function extractFilterableFromTelegramMessage(msg: Api.Message): FilterableMessage {
  const caption = String(msg.message || '');
  const dateEpochSec = Number(msg.date || 0);

  if (msg.photo instanceof Api.Photo) {
    return {
      id: msg.id,
      type: 'photo',
      filename: `photo_${msg.id}.jpg`,
      ext: 'jpg',
      sizeBytes: estimatePhotoSizeBytes(msg.photo),
      dateEpochSec,
      caption,
    };
  }

  if (msg.document instanceof Api.Document) {
    const doc = msg.document;
    const attrs = doc.attributes || [];
    const mime = (doc.mimeType || '').toLowerCase();
    const sizeBytes = Number(doc.size?.toString() || 0);

    let origFilename: string | null = null;
    let hasAnimated = false;
    let hasVideo = false;
    let hasAudio = false;
    let isVoice = false;

    for (const attr of attrs) {
      if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
        origFilename = attr.fileName;
      } else if (attr instanceof Api.DocumentAttributeAnimated) {
        hasAnimated = true;
      } else if (attr instanceof Api.DocumentAttributeVideo) {
        hasVideo = true;
      } else if (attr instanceof Api.DocumentAttributeAudio) {
        hasAudio = true;
        if (Boolean((attr as { voice?: boolean }).voice)) {
          isVoice = true;
        }
      }
    }

    let type: MediaType = 'doc';
    let defaultExt = 'bin';
    if (hasAnimated || mime === 'image/gif') {
      type = 'animation';
      defaultExt = mime === 'image/gif' ? 'gif' : 'mp4';
    } else if (isVoice) {
      type = 'voice';
      defaultExt = 'ogg';
    } else if (hasVideo || mime.startsWith('video/')) {
      type = 'video';
      defaultExt = 'mp4';
    } else if (hasAudio || mime.startsWith('audio/')) {
      type = 'audio';
      defaultExt = 'mp3';
    } else {
      type = 'doc';
      defaultExt = 'bin';
    }

    const parsedExt = origFilename ? path.extname(origFilename).replace(/^\.+/, '').toLowerCase() : '';
    const ext = parsedExt || guessExtensionFromMime(mime, defaultExt);

    return {
      id: msg.id,
      type,
      filename: origFilename || `${type}_${msg.id}.${ext}`,
      ext,
      sizeBytes,
      dateEpochSec,
      caption,
    };
  }

  return {
    id: msg.id,
    type: 'text',
    filename: `msg_${msg.id}.txt`,
    ext: 'txt',
    sizeBytes: Buffer.byteLength(caption, 'utf8'),
    dateEpochSec,
    caption,
  };
}

/**
 * Evaluates a normalized message record against a compiled filter.
 */
export function matchesMessageFilter(
  item: FilterableMessage,
  filter: CompiledMessageFilter
): boolean {
  if (!filter.isActive) return true;

  if (filter.types && !filter.types.has(item.type)) {
    return false;
  }

  if (filter.extensions) {
    const extNorm = (item.ext || '').trim().toLowerCase().replace(/^\.+/, '');
    if (!extNorm || !filter.extensions.has(extNorm)) {
      return false;
    }
  }

  if (filter.minSizeBytes !== null && item.sizeBytes < filter.minSizeBytes) {
    return false;
  }

  if (filter.maxSizeBytes !== null && item.sizeBytes > filter.maxSizeBytes) {
    return false;
  }

  if (filter.afterEpochSec !== null && item.dateEpochSec < filter.afterEpochSec) {
    return false;
  }

  if (filter.beforeEpochSec !== null && item.dateEpochSec > filter.beforeEpochSec) {
    return false;
  }

  const searchable = `${item.caption || ''}\n${item.filename || ''}`;
  if (filter.matchRegex && !filter.matchRegex.test(searchable)) {
    return false;
  }

  if (filter.excludeMatchRegex && filter.excludeMatchRegex.test(searchable)) {
    return false;
  }

  return true;
}

export function matchesTelegramMessage(
  msg: Api.Message,
  filter: CompiledMessageFilter
): boolean {
  if (!filter.isActive) return true;
  return matchesMessageFilter(extractFilterableFromTelegramMessage(msg), filter);
}

/**
 * Attaches the shared Smart Filter flags to any Commander subcommand (`download`, `backup run`).
 */
export function attachFilterOptions(cmd: Command): Command {
  return cmd
    .option(
      '--types <list>',
      'Comma-separated media types (photo,video,doc,audio,voice,animation,text)'
    )
    .option('--ext <list>', 'Comma-separated file extensions (e.g. .pdf,.mkv,zip)')
    .option('--min-size <size>', 'Minimum file size (e.g. 500KB, 10MB, 1.5GB)')
    .option('--max-size <size>', 'Maximum file size (e.g. 100MB, 2GB)')
    .option('--after <date>', 'Include messages on or after ISO date (YYYY-MM-DD)')
    .option('--before <date>', 'Include messages on or before ISO date (YYYY-MM-DD)')
    .option('--match <regex>', 'Include only messages whose caption or filename matches regex')
    .option('--exclude-match <regex>', 'Exclude messages whose caption or filename matches regex');
}

export function serializeFilterSummary(filter: CompiledMessageFilter): Record<string, unknown> {
  return {
    active: filter.isActive,
    types: filter.types ? [...filter.types] : null,
    extensions: filter.extensions ? [...filter.extensions] : null,
    min_size_bytes: filter.minSizeBytes,
    max_size_bytes: filter.maxSizeBytes,
    after: filter.raw.after ?? null,
    before: filter.raw.before ?? null,
    match: filter.raw.match ?? null,
    exclude_match: filter.raw.excludeMatch ?? null,
  };
}
