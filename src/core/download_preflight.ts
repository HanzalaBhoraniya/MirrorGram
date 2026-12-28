import fs from 'fs';
import path from 'path';
import { Api } from 'telegram';
import { formatBytes, type MediaType } from './filters.ts';
import { CliExitError, type Colorizer } from './output.ts';
import { sanitizePathSegment } from './templates.ts';

export const DEFAULT_LOW_DISK_BUFFER_BYTES = 100 * 1024 * 1024; // 100 MiB safety margin
export const MAX_CAPTION_PREVIEW_CHARS = 80;

export interface ParsedMessageEndpoint {
  id: number;
  channelLocator?: string;
  raw: string;
}

export interface NormalizedEndpointRange {
  startId: number;
  endId: number;
  wasReversed: boolean;
  originalFrom: number;
  originalTo: number;
}

export interface FolderInspectionResult {
  targetDir: string;
  resolvedDir: string;
  exists: boolean;
  writable: boolean;
  freeBytes: number | null;
  freeSizeHuman: string;
  statfsSupported: boolean;
  checkedPath: string;
  error?: string;
}

export interface PreflightItem {
  id: number;
  type: MediaType;
  sizeBytes: number | bigint;
  sizeKnown?: boolean;
  dateEpochSec: number;
  filename: string | null;
  caption: string;
  durationSec?: number | null;
}

export type MeasuredMediaKind =
  | 'video'
  | 'doc'
  | 'photo'
  | 'audio'
  | 'voice'
  | 'animation'
  | 'sticker'
  | 'text'
  | 'service'
  | 'empty';

export interface MeasuredMessageMedia {
  id: number;
  hasMedia: boolean;
  isDeletedOrEmpty: boolean;
  isService: boolean;
  type: MeasuredMediaKind;
  sizeBytes: bigint;
  sizeKnown: boolean;
  filename?: string;
}

export interface SizeByTypeBytes {
  videoBytes: string;
  docBytes: string;
  photoBytes: string;
  audioBytes: string;
  otherBytes: string;
}

export interface LargestMediaItem {
  id: number;
  filename: string;
  sizeMB: number;
}

export interface RangeByteStats {
  totalSizeBytes: string;
  totalSizeBinary: string;
  totalSizeDecimal: string;
  sizeByType: SizeByTypeBytes;
  sizeByTypeSummary: string;
  mediaCount: number;
  deletedOrEmptyCount: number;
  unknownSizeCount: number;
  largestItems: LargestMediaItem[];
}

export interface CompactVideoMetadata {
  id: number;
  date: string;
  durationSec: number | null;
  duration: string;
  sizeMB: number;
  sizeHuman: string;
  filename: string;
  captionPreview: string;
}

export interface PreflightChannelInfo {
  id: string;
  title: string;
  username?: string | null;
  accessible: boolean;
  accessError?: string | null;
}

export interface DownloadPreflightCounts {
  total: number;
  videos: number;
  nonVideos: number;
  photos: number;
  docs: number;
  audio: number;
  voice: number;
  animations: number;
  text: number;
}

export interface DownloadPreflightResult {
  channel: PreflightChannelInfo;
  range: {
    startId: number | null;
    endId: number | null;
    wasReversed: boolean;
    missingEndpoints: {
      startMissing: boolean;
      endMissing: boolean;
    };
  };
  counts: DownloadPreflightCounts;
  estimatedTotalBytes: number;
  estimatedTotalHuman: string;
  totalSizeBytes: string;
  totalSizeBinary: string;
  totalSizeDecimal: string;
  sizeByType: SizeByTypeBytes;
  sizeByTypeSummary: string;
  mediaCount: number;
  deletedOrEmptyCount: number;
  unknownSizeCount: number;
  largestItems: LargestMediaItem[];
  folder: FolderInspectionResult;
  lowDiskSpace: boolean;
  warnings: string[];
  startVideo?: CompactVideoMetadata | null;
  endVideo?: CompactVideoMetadata | null;
}

/**
 * Extracts a positive numeric Telegram message ID from either a raw ID (`42`, `#42`)
 * or a `t.me` post link (`https://t.me/c/123456/42`, `https://t.me/channel/42`, `https://t.me/s/channel/42`).
 */
export function parseMessageEndpoint(rawInput: string, flagName = 'endpoint'): ParsedMessageEndpoint {
  const raw = String(rawInput ?? '').trim();
  if (!raw) {
    throw new CliExitError(`Invalid ${flagName}: value cannot be empty.`, 2);
  }

  // Raw numeric ID with optional leading #
  const numMatch = raw.match(/^#?(\d+)$/);
  if (numMatch) {
    const id = Number(numMatch[1]);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new CliExitError(`Invalid ${flagName} "${raw}": message ID must be >= 1.`, 2);
    }
    return { id, raw };
  }

  // Private link: https://t.me/c/<rawChannelId>/<msgId>
  const privateLink = raw.match(
    /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/c\/(\d+)\/(\d+)(?:[/?#].*)?$/i
  );
  if (privateLink) {
    const id = Number(privateLink[2]);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new CliExitError(`Invalid message ID in ${flagName} "${raw}".`, 2);
    }
    return {
      id,
      channelLocator: `-100${privateLink[1]}`,
      raw,
    };
  }

  // Public link: https://t.me/(s/)?<username>/<msgId>
  const publicLink = raw.match(
    /^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(?:s\/)?([A-Za-z0-9_]{3,})\/(\d+)(?:[/?#].*)?$/i
  );
  if (publicLink) {
    const id = Number(publicLink[2]);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new CliExitError(`Invalid message ID in ${flagName} "${raw}".`, 2);
    }
    return {
      id,
      channelLocator: `@${publicLink[1]}`,
      raw,
    };
  }

  throw new CliExitError(
    `Invalid ${flagName} "${raw}". Pass a positive message ID (e.g. 120) or a t.me post link (e.g. https://t.me/c/123456/120).`,
    2
  );
}

/**
 * Parses start and end range endpoints (IDs or `t.me/...` links), detecting reversed ranges.
 */
export function normalizeRangeEndpoints(
  fromRaw: string | number,
  toRaw: string | number
): NormalizedEndpointRange {
  const parsedFrom =
    typeof fromRaw === 'number'
      ? { id: fromRaw, raw: String(fromRaw) }
      : parseMessageEndpoint(fromRaw, '--from');
  const parsedTo =
    typeof toRaw === 'number'
      ? { id: toRaw, raw: String(toRaw) }
      : parseMessageEndpoint(toRaw, '--to');

  if (!Number.isSafeInteger(parsedFrom.id) || parsedFrom.id < 1) {
    throw new CliExitError(`Invalid --from message ID: ${fromRaw}`, 2);
  }
  if (!Number.isSafeInteger(parsedTo.id) || parsedTo.id < 1) {
    throw new CliExitError(`Invalid --to message ID: ${toRaw}`, 2);
  }

  const wasReversed = parsedFrom.id > parsedTo.id;
  return {
    startId: wasReversed ? parsedTo.id : parsedFrom.id,
    endId: wasReversed ? parsedFrom.id : parsedTo.id,
    wasReversed,
    originalFrom: parsedFrom.id,
    originalTo: parsedTo.id,
  };
}

/**
 * Builds a flat output template inside a user-selected directory (no extra channel subfolder).
 */
export function buildDirOutputTemplate(targetDir: string, preserveNames = false): string {
  const resolved = path.resolve(targetDir);
  return path.join(resolved, preserveNames ? '%(id)s_%(title)s.%(ext)s' : '%(date)s_%(id)s.%(ext)s');
}

/**
 * Builds a default download directory path for a given channel title.
 */
export function defaultDownloadDirForChannel(channelTitle: string, cwd: string = process.cwd()): string {
  return path.resolve(cwd, 'Downloads', sanitizePathSegment(channelTitle, 'channel'));
}

function findNearestExistingParent(targetPath: string): string {
  let current = path.resolve(targetPath);
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return path.resolve('.');
}

/**
 * Inspects whether a destination folder exists, is writable, and how much free disk space
 * is available on its drive via `fs.statfsSync` (with safe fallback).
 */
export function inspectFolderAccess(
  folderPath: string,
  options: { freeBytesOverride?: number | null } = {}
): FolderInspectionResult {
  const targetDir = String(folderPath || '').trim() || '.';
  const resolvedDir = path.resolve(targetDir);

  let exists = false;
  let isFileCollision = false;
  try {
    if (fs.existsSync(resolvedDir)) {
      const st = fs.statSync(resolvedDir);
      exists = st.isDirectory();
      isFileCollision = !st.isDirectory();
    }
  } catch {
    exists = false;
  }

  const checkedPath = exists ? resolvedDir : findNearestExistingParent(resolvedDir);
  let writable = false;
  let error: string | undefined;

  if (isFileCollision) {
    writable = false;
    error = `Path "${resolvedDir}" already exists and is a file, not a directory.`;
  } else {
    try {
      fs.accessSync(checkedPath, fs.constants.W_OK);
      writable = true;
    } catch (err) {
      writable = false;
      const code = (err as { code?: string })?.code;
      error = code
        ? `Folder parent "${checkedPath}" is not writable (${code}).`
        : `Folder parent "${checkedPath}" is not writable.`;
    }
  }

  let freeBytes: number | null = null;
  let statfsSupported = false;

  if (options.freeBytesOverride !== undefined) {
    freeBytes = options.freeBytesOverride;
    statfsSupported = freeBytes !== null;
  } else if (typeof fs.statfsSync === 'function') {
    try {
      const stats = fs.statfsSync(checkedPath);
      const bavail = Number(stats.bavail);
      const bsize = Number(stats.bsize);
      if (Number.isFinite(bavail) && Number.isFinite(bsize) && bavail >= 0 && bsize > 0) {
        freeBytes = bavail * bsize;
        statfsSupported = true;
      }
    } catch {
      freeBytes = null;
      statfsSupported = false;
    }
  }

  return {
    targetDir,
    resolvedDir,
    exists,
    writable,
    freeBytes,
    freeSizeHuman: freeBytes !== null ? formatBytes(freeBytes) : 'unknown',
    statfsSupported,
    checkedPath,
    error,
  };
}

/**
 * Extracts video duration in seconds from a GramJS `Api.Message` document attribute.
 */
export function extractVideoDurationSec(msg: Api.Message): number | null {
  if (!(msg.document instanceof Api.Document)) return null;
  for (const attr of msg.document.attributes || []) {
    if (attr instanceof Api.DocumentAttributeVideo) {
      const dur = Number((attr as { duration?: number }).duration);
      if (Number.isFinite(dur) && dur >= 0) {
        return Math.round(dur);
      }
    }
  }
  return null;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
    return '--:--';
  }
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function formatDateShort(epochSec: number): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return 'unknown';
  const d = new Date(epochSec * 1000);
  return d.toISOString().slice(0, 10);
}

function parseByteSizeBigInt(raw: unknown): bigint | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'bigint') {
    return raw >= 0n ? raw : null;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    return BigInt(Math.trunc(raw));
  }
  if (typeof raw === 'string') {
    const clean = raw.trim();
    if (!/^\d+$/.test(clean)) return null;
    return BigInt(clean);
  }
  if (typeof raw === 'object' && typeof (raw as { toString?: () => string }).toString === 'function') {
    const s = String((raw as { toString: () => string }).toString()).trim();
    if (/^\d+$/.test(s)) return BigInt(s);
  }
  return null;
}

function formatScaledBigIntBytes(
  rawBytes: bigint | number,
  base: 1024n | 1000n,
  units: readonly string[]
): string {
  const bytes = parseByteSizeBigInt(rawBytes) ?? 0n;
  if (bytes < base) return `${bytes.toString()} B`;
  let unitIdx = 0;
  let divisor = 1n;
  while (unitIdx < units.length - 1 && bytes >= divisor * base) {
    divisor *= base;
    unitIdx++;
  }
  // Pure BigInt fixed-point rounding to 2 decimal places (zero float drift)
  const scaledHundredths = (bytes * 100n + divisor / 2n) / divisor;
  const whole = scaledHundredths / 100n;
  const frac = (scaledHundredths % 100n).toString().padStart(2, '0');
  return `${whole.toString()}.${frac} ${units[unitIdx]}`;
}

export function formatBinaryBytes(bytes: bigint | number): string {
  return formatScaledBigIntBytes(bytes, 1024n, ['B', 'KiB', 'MiB', 'GiB', 'TiB']);
}

export function formatDecimalBytes(bytes: bigint | number): string {
  return formatScaledBigIntBytes(bytes, 1000n, ['B', 'KB', 'MB', 'GB', 'TB']);
}

function bigintToRoundedMB(bytes: bigint): number {
  const mb = 1024n * 1024n;
  const hundredths = (bytes * 100n + mb / 2n) / mb;
  return Number(hundredths) / 100;
}

function measurePhotoMaxBytes(photo: unknown): bigint {
  if (!photo || typeof photo !== 'object') return 0n;
  const sizes = (photo as { sizes?: unknown[] }).sizes;
  if (!Array.isArray(sizes)) return 0n;
  let largest = 0n;
  for (const s of sizes) {
    if (!s || typeof s !== 'object') continue;
    const rec = s as { size?: unknown; sizes?: unknown[]; bytes?: unknown };
    const direct = parseByteSizeBigInt(rec.size);
    if (direct !== null) {
      if (direct > largest) largest = direct;
      continue;
    }
    if (Array.isArray(rec.sizes) && rec.sizes.length > 0) {
      // photoSizeProgressive: scan backwards for the last valid byte count (never NaN)
      for (let i = rec.sizes.length - 1; i >= 0; i--) {
        const prog = parseByteSizeBigInt(rec.sizes[i]);
        if (prog !== null) {
          if (prog > largest) largest = prog;
          break;
        }
      }
      continue;
    }
    if (rec.bytes && (Buffer.isBuffer(rec.bytes) || rec.bytes instanceof Uint8Array)) {
      const blen = BigInt((rec.bytes as Uint8Array).byteLength);
      if (blen > largest) largest = blen;
    }
  }
  return largest;
}

function extractFilenameFromDocument(doc: { attributes?: unknown[] } | null | undefined): string | undefined {
  if (!doc || typeof doc !== 'object') return undefined;
  const attrs = Array.isArray(doc.attributes) ? doc.attributes : [];
  for (const attr of attrs) {
    if (!attr || typeof attr !== 'object') continue;
    const a = attr as { className?: string; fileName?: string };
    if (
      (attr instanceof Api.DocumentAttributeFilename || a.className === 'DocumentAttributeFilename') &&
      typeof a.fileName === 'string' &&
      a.fileName.trim()
    ) {
      return a.fileName.trim();
    }
  }
  return undefined;
}

/**
 * Shared exact-byte media inspector for both real GramJS `Api.Message` instances
 * and mocked plain message objects. Uses BigInt arithmetic so 2 GB+ / 4 GB+ files never drift.
 */
export function measureMessageMedia(msg: unknown): MeasuredMessageMedia {
  if (!msg || typeof msg !== 'object') {
    return {
      id: 0,
      hasMedia: false,
      isDeletedOrEmpty: true,
      isService: false,
      type: 'empty',
      sizeBytes: 0n,
      sizeKnown: true,
    };
  }
  const raw = msg as {
    id?: number;
    className?: string;
    action?: unknown;
    photo?: unknown;
    document?: { size?: unknown; mimeType?: string; attributes?: unknown[] } | null;
    media?: {
      className?: string;
      photo?: unknown;
      document?: { size?: unknown; mimeType?: string; attributes?: unknown[] } | null;
    } | null;
  };
  const id = Number.isInteger(Number(raw.id)) && Number(raw.id) > 0 ? Number(raw.id) : 0;

  if (msg instanceof Api.MessageEmpty || raw.className === 'MessageEmpty') {
    return {
      id,
      hasMedia: false,
      isDeletedOrEmpty: true,
      isService: false,
      type: 'empty',
      sizeBytes: 0n,
      sizeKnown: true,
    };
  }
  if (msg instanceof Api.MessageService || raw.className === 'MessageService' || raw.action) {
    return {
      id,
      hasMedia: false,
      isDeletedOrEmpty: false,
      isService: true,
      type: 'service',
      sizeBytes: 0n,
      sizeKnown: true,
    };
  }

  const doc =
    raw.document && typeof raw.document === 'object'
      ? raw.document
      : raw.media?.document && typeof raw.media.document === 'object'
        ? raw.media.document
        : null;

  if (doc) {
    const attrs = Array.isArray(doc.attributes) ? doc.attributes : [];
    const mime = String(doc.mimeType || '').toLowerCase();
    let isSticker = mime === 'application/x-tgsticker';
    let isAnimated = mime === 'image/gif';
    let isVideo = mime.startsWith('video/');
    let isAudio = mime.startsWith('audio/');
    let isVoice = false;

    for (const attr of attrs) {
      if (!attr || typeof attr !== 'object') continue;
      const a = attr as { className?: string; voice?: boolean };
      if (attr instanceof Api.DocumentAttributeSticker || a.className === 'DocumentAttributeSticker') {
        isSticker = true;
      } else if (attr instanceof Api.DocumentAttributeAnimated || a.className === 'DocumentAttributeAnimated') {
        isAnimated = true;
      } else if (attr instanceof Api.DocumentAttributeVideo || a.className === 'DocumentAttributeVideo') {
        isVideo = true;
      } else if (attr instanceof Api.DocumentAttributeAudio || a.className === 'DocumentAttributeAudio') {
        isAudio = true;
        if (Boolean(a.voice)) isVoice = true;
      }
    }

    const type: MeasuredMediaKind = isSticker
      ? 'sticker'
      : isAnimated
        ? 'animation'
        : isVoice
          ? 'voice'
          : isVideo
            ? 'video'
            : isAudio
              ? 'audio'
              : 'doc';

    const parsedBytes = parseByteSizeBigInt(doc.size);
    const sizeKnown = parsedBytes !== null && parsedBytes > 0n;
    const filename = extractFilenameFromDocument(doc);
    return {
      id,
      hasMedia: true,
      isDeletedOrEmpty: false,
      isService: false,
      type,
      sizeBytes: sizeKnown ? parsedBytes! : 0n,
      sizeKnown,
      ...(filename ? { filename } : {}),
    };
  }

  const photo =
    raw.photo && typeof raw.photo === 'object'
      ? raw.photo
      : raw.media?.photo && typeof raw.media.photo === 'object'
        ? raw.media.photo
        : null;
  const isPhotoMedia = Boolean(photo) || raw.media?.className === 'MessageMediaPhoto';

  if (isPhotoMedia) {
    const maxBytes = measurePhotoMaxBytes(photo);
    const sizeKnown = maxBytes > 0n;
    return {
      id,
      hasMedia: true,
      isDeletedOrEmpty: false,
      isService: false,
      type: 'photo',
      sizeBytes: maxBytes,
      sizeKnown,
      filename: id > 0 ? `photo_${id}.jpg` : undefined,
    };
  }

  return {
    id,
    hasMedia: false,
    isDeletedOrEmpty: false,
    isService: false,
    type: 'text',
    sizeBytes: 0n,
    sizeKnown: true,
  };
}

/**
 * Aggregates exact byte totals, per-type byte buckets, deleted/empty/unknown counts,
 * and top largest files using BigInt math (zero floating-point drift).
 */
export function aggregateRangeStats(
  measured: ReadonlyArray<MeasuredMessageMedia>,
  opts: { topN?: number; deletedGapCount?: number } = {}
): RangeByteStats {
  const topN = Math.max(1, Math.min(5, opts.topN ?? 5));
  let totalBytes = 0n;
  let videoBytes = 0n;
  let docBytes = 0n;
  let photoBytes = 0n;
  let audioBytes = 0n;
  let otherBytes = 0n;
  let mediaCount = 0;
  let deletedOrEmptyCount = Math.max(0, Math.trunc(opts.deletedGapCount ?? 0));
  let unknownSizeCount = 0;

  const sizedItems: Array<{ id: number; filename: string; bytes: bigint }> = [];

  for (const m of measured) {
    if (m.isDeletedOrEmpty) {
      deletedOrEmptyCount++;
      continue;
    }
    if (!m.hasMedia) continue;
    mediaCount++;
    if (!m.sizeKnown) {
      unknownSizeCount++;
      continue;
    }
    const sz = m.sizeBytes >= 0n ? m.sizeBytes : 0n;
    totalBytes += sz;
    if (m.type === 'video') {
      videoBytes += sz;
    } else if (m.type === 'doc') {
      docBytes += sz;
    } else if (m.type === 'photo') {
      photoBytes += sz;
    } else if (m.type === 'audio' || m.type === 'voice') {
      audioBytes += sz;
    } else {
      otherBytes += sz;
    }
    if (sz > 0n && m.id > 0) {
      sizedItems.push({
        id: m.id,
        filename: m.filename ? m.filename.slice(0, 72) : `${m.type}_${m.id}`,
        bytes: sz,
      });
    }
  }

  sizedItems.sort((a, b) => (b.bytes > a.bytes ? 1 : b.bytes < a.bytes ? -1 : a.id - b.id));
  const largestItems: LargestMediaItem[] = sizedItems.slice(0, topN).map((it) => ({
    id: it.id,
    filename: it.filename,
    sizeMB: bigintToRoundedMB(it.bytes),
  }));

  const parts: string[] = [];
  if (videoBytes > 0n) parts.push(`video: ${formatBinaryBytes(videoBytes)}`);
  if (docBytes > 0n) parts.push(`doc: ${formatBinaryBytes(docBytes)}`);
  if (photoBytes > 0n) parts.push(`photo: ${formatBinaryBytes(photoBytes)}`);
  if (audioBytes > 0n) parts.push(`audio: ${formatBinaryBytes(audioBytes)}`);
  if (otherBytes > 0n) parts.push(`other: ${formatBinaryBytes(otherBytes)}`);

  return {
    totalSizeBytes: totalBytes.toString(),
    totalSizeBinary: formatBinaryBytes(totalBytes),
    totalSizeDecimal: formatDecimalBytes(totalBytes),
    sizeByType: {
      videoBytes: videoBytes.toString(),
      docBytes: docBytes.toString(),
      photoBytes: photoBytes.toString(),
      audioBytes: audioBytes.toString(),
      otherBytes: otherBytes.toString(),
    },
    sizeByTypeSummary: parts.length > 0 ? parts.join(', ') : 'none',
    mediaCount,
    deletedOrEmptyCount,
    unknownSizeCount,
    largestItems,
  };
}

/**
 * Compacts message metadata for safe low-token LLM prompts and clean picker labels.
 */
export function compactVideoSummary(item: PreflightItem): CompactVideoMetadata {
  const rawCaption = String(item.caption || '').replace(/\s+/g, ' ').trim();
  const captionPreview =
    rawCaption.length > MAX_CAPTION_PREVIEW_CHARS
      ? `${rawCaption.slice(0, MAX_CAPTION_PREVIEW_CHARS - 1)}…`
      : rawCaption;
  const bytesBig = parseByteSizeBigInt(item.sizeBytes) ?? 0n;
  const sizeMB = bigintToRoundedMB(bytesBig);
  return {
    id: item.id,
    date: formatDateShort(item.dateEpochSec),
    durationSec: item.durationSec ?? null,
    duration: formatDuration(item.durationSec),
    sizeMB,
    sizeHuman: formatBinaryBytes(bytesBig),
    filename: item.filename || `msg_${item.id}`,
    captionPreview,
  };
}

export function formatVideoPickerLabel(item: PreflightItem): string {
  const c = compactVideoSummary(item);
  const durPart = c.duration !== '--:--' ? ` ${c.duration}` : '';
  const desc = c.captionPreview || c.filename;
  const shortDesc = desc.length > 52 ? `${desc.slice(0, 51)}…` : desc;
  return `#${c.id} · ${c.date} ·${durPart} ${c.sizeHuman} · ${shortDesc}`;
}

/**
 * Pure reusable pre-flight evaluator shared by `mirrorgram download --pick`,
 * direct `--from`/`--to`/`--dir` downloads, and BYOK `mirrorgram agent`/`do`.
 */
export function buildDownloadPreflight(params: {
  channel: PreflightChannelInfo;
  fromId?: number | null;
  toId?: number | null;
  wasReversed?: boolean;
  items: PreflightItem[];
  targetDir: string;
  folderOverride?: FolderInspectionResult;
  freeBytesOverride?: number | null;
  lowDiskBufferBytes?: number;
  videosOnlyEstimate?: boolean;
}): DownloadPreflightResult {
  const hasFrom = typeof params.fromId === 'number' && Number.isFinite(params.fromId);
  const hasTo = typeof params.toId === 'number' && Number.isFinite(params.toId);

  let startId: number | null = hasFrom ? Math.trunc(params.fromId!) : null;
  let endId: number | null = hasTo ? Math.trunc(params.toId!) : null;
  let wasReversed = Boolean(params.wasReversed);

  if (startId !== null && endId !== null && startId > endId) {
    wasReversed = true;
    const tmp = startId;
    startId = endId;
    endId = tmp;
  }

  const inRange = params.items.filter((item) => {
    if (startId !== null && item.id < startId) return false;
    if (endId !== null && item.id > endId) return false;
    return true;
  });

  const counts: DownloadPreflightCounts = {
    total: inRange.length,
    videos: 0,
    nonVideos: 0,
    photos: 0,
    docs: 0,
    audio: 0,
    voice: 0,
    animations: 0,
    text: 0,
  };

  let totalBytesAll = 0n;
  let totalBytesVideos = 0n;
  const measuredItems: MeasuredMessageMedia[] = [];
  let startItem: PreflightItem | null = null;
  let endItem: PreflightItem | null = null;

  for (const item of inRange) {
    if (item.id === startId) startItem = item;
    if (item.id === endId) endItem = item;
    const parsedSz = parseByteSizeBigInt(item.sizeBytes);
    const sz = parsedSz ?? 0n;
    const isMediaItem = item.type !== 'text';
    const sizeKnown = isMediaItem ? (item.sizeKnown ?? (parsedSz !== null && parsedSz > 0n)) : true;
    totalBytesAll += sz;
    if (item.type === 'video') {
      counts.videos++;
      totalBytesVideos += sz;
    } else {
      counts.nonVideos++;
      if (item.type === 'photo') counts.photos++;
      else if (item.type === 'doc') counts.docs++;
      else if (item.type === 'audio') counts.audio++;
      else if (item.type === 'voice') counts.voice++;
      else if (item.type === 'animation') counts.animations++;
      else counts.text++;
    }
    measuredItems.push({
      id: item.id,
      hasMedia: isMediaItem,
      isDeletedOrEmpty: false,
      isService: false,
      type: item.type,
      sizeBytes: sz,
      sizeKnown,
      ...(item.filename ? { filename: item.filename } : {}),
    });
  }

  const estimateItems = params.videosOnlyEstimate
    ? measuredItems.filter((m) => m.type === 'video')
    : measuredItems;
  const byteStats = aggregateRangeStats(estimateItems, { topN: 5 });
  const estimatedTotalBig = params.videosOnlyEstimate ? totalBytesVideos : totalBytesAll;
  const estimatedTotalBytes = Number(estimatedTotalBig);
  const folder =
    params.folderOverride ??
    inspectFolderAccess(params.targetDir, { freeBytesOverride: params.freeBytesOverride });

  const buffer = params.lowDiskBufferBytes ?? DEFAULT_LOW_DISK_BUFFER_BYTES;
  const lowDiskSpace =
    folder.freeBytes !== null &&
    estimatedTotalBytes > 0 &&
    (folder.freeBytes < estimatedTotalBytes || folder.freeBytes - estimatedTotalBytes < buffer);

  const startMissing = startId !== null && !inRange.some((i) => i.id === startId);
  const endMissing = endId !== null && !inRange.some((i) => i.id === endId);

  const warnings: string[] = [];
  if (!params.channel.accessible) {
    warnings.push(
      params.channel.accessError || `Channel "${params.channel.title}" is not currently accessible.`
    );
  }
  if (wasReversed) {
    warnings.push(
      `Start message ID was greater than End message ID; normalized range to #${startId}–#${endId}.`
    );
  }
  if (startMissing || endMissing) {
    const missing: string[] = [];
    if (startMissing && startId !== null) missing.push(`#${startId}`);
    if (endMissing && endId !== null && endId !== startId) missing.push(`#${endId}`);
    warnings.push(`Endpoint message(s) not found in scan: ${missing.join(', ')}.`);
  }
  if (counts.videos > 0 && counts.nonVideos > 0) {
    const parts: string[] = [];
    if (counts.docs > 0) parts.push(`${counts.docs} doc/PDF`);
    if (counts.photos > 0) parts.push(`${counts.photos} photo`);
    if (counts.audio > 0) parts.push(`${counts.audio} audio`);
    if (counts.voice > 0) parts.push(`${counts.voice} voice`);
    if (counts.animations > 0) parts.push(`${counts.animations} GIF`);
    if (counts.text > 0) parts.push(`${counts.text} text`);
    warnings.push(
      `Range contains ${counts.nonVideos} non-video item(s) (${parts.join(', ')}) alongside ${counts.videos} video(s).`
    );
  }
  if (!folder.exists) {
    warnings.push(`Target folder does not exist yet: ${folder.resolvedDir}`);
  }
  if (!folder.writable) {
    warnings.push(folder.error || `Target folder is not writable: ${folder.resolvedDir}`);
  }
  if (lowDiskSpace && folder.freeBytes !== null) {
    if (folder.freeBytes < estimatedTotalBytes) {
      warnings.push(
        `Insufficient disk space: need ${formatBytes(estimatedTotalBytes)}, only ${formatBytes(folder.freeBytes)} free.`
      );
    } else {
      warnings.push(
        `Low disk space after download: ${formatBytes(estimatedTotalBytes)} required, ${formatBytes(folder.freeBytes)} free.`
      );
    }
  }

  return {
    channel: params.channel,
    range: {
      startId,
      endId,
      wasReversed,
      missingEndpoints: {
        startMissing,
        endMissing,
      },
    },
    counts,
    estimatedTotalBytes,
    estimatedTotalHuman: formatBytes(estimatedTotalBytes),
    totalSizeBytes: byteStats.totalSizeBytes,
    totalSizeBinary: byteStats.totalSizeBinary,
    totalSizeDecimal: byteStats.totalSizeDecimal,
    sizeByType: byteStats.sizeByType,
    sizeByTypeSummary: byteStats.sizeByTypeSummary,
    mediaCount: byteStats.mediaCount,
    deletedOrEmptyCount: byteStats.deletedOrEmptyCount,
    unknownSizeCount: byteStats.unknownSizeCount,
    largestItems: byteStats.largestItems,
    folder,
    lowDiskSpace,
    warnings,
    startVideo: startItem ? compactVideoSummary(startItem) : null,
    endVideo: endItem ? compactVideoSummary(endItem) : null,
  };
}

export function formatPreflightCard(
  preflight: DownloadPreflightResult,
  c: Colorizer,
  extra?: { equivalentCommand?: string; summary?: string }
): string {
  const lines: string[] = [];
  const handle = preflight.channel.username
    ? ` (${preflight.channel.username.startsWith('@') ? preflight.channel.username : '@' + preflight.channel.username})`
    : '';
  lines.push(c.bold('Pre-Flight Download Summary'));
  lines.push(`  Channel : ${c.cyan(preflight.channel.title)}${handle} [${preflight.channel.id}]`);
  if (extra?.summary) {
    lines.push(`  Plan    : ${extra.summary}`);
  }

  if (preflight.range.startId !== null || preflight.range.endId !== null) {
    const startLabel = preflight.startVideo
      ? `#${preflight.startVideo.id} (${preflight.startVideo.date}, ${preflight.startVideo.filename})`
      : `#${preflight.range.startId ?? '?'}`;
    const endLabel = preflight.endVideo
      ? `#${preflight.endVideo.id} (${preflight.endVideo.date}, ${preflight.endVideo.filename})`
      : `#${preflight.range.endId ?? '?'}`;
    lines.push(`  Range   : ${startLabel} → ${endLabel}`);
  }

  lines.push(
    `  Items   : ${preflight.counts.videos} video(s) · ${preflight.counts.nonVideos} non-video(s) (${preflight.counts.total} total)`
  );
  lines.push(
    `  Size    : ${c.bold(preflight.estimatedTotalHuman)} estimated · ${preflight.folder.freeSizeHuman} free on drive`
  );
  lines.push(
    `  Folder  : ${preflight.folder.resolvedDir} ${
      preflight.folder.exists
        ? preflight.folder.writable
          ? c.green('(exists, writable)')
          : c.red('(exists, not writable)')
        : preflight.folder.writable
          ? c.yellow('(will be created)')
          : c.red('(parent not writable)')
    }`
  );

  if (preflight.warnings.length > 0) {
    lines.push(`  ${c.yellow('Warnings:')}`);
    for (const w of preflight.warnings) {
      lines.push(`    - ${c.yellow(w)}`);
    }
  }

  if (extra?.equivalentCommand) {
    lines.push(`  Command : ${c.dim(extra.equivalentCommand)}`);
  }

  return lines.join('\n');
}
