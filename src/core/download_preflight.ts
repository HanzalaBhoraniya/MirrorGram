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
  sizeBytes: number;
  dateEpochSec: number;
  filename: string | null;
  caption: string;
  durationSec?: number | null;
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
export function buildDirOutputTemplate(targetDir: string): string {
  const resolved = path.resolve(targetDir);
  return path.join(resolved, '%(date)s_%(id)s.%(ext)s');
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

/**
 * Compacts message metadata for safe low-token LLM prompts and clean picker labels.
 */
export function compactVideoSummary(item: PreflightItem): CompactVideoMetadata {
  const rawCaption = String(item.caption || '').replace(/\s+/g, ' ').trim();
  const captionPreview =
    rawCaption.length > MAX_CAPTION_PREVIEW_CHARS
      ? `${rawCaption.slice(0, MAX_CAPTION_PREVIEW_CHARS - 1)}…`
      : rawCaption;
  const sizeMB = Number((Math.max(0, item.sizeBytes) / (1024 * 1024)).toFixed(2));
  return {
    id: item.id,
    date: formatDateShort(item.dateEpochSec),
    durationSec: item.durationSec ?? null,
    duration: formatDuration(item.durationSec),
    sizeMB,
    sizeHuman: formatBytes(item.sizeBytes),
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

  let totalBytesAll = 0;
  let totalBytesVideos = 0;
  let startItem: PreflightItem | null = null;
  let endItem: PreflightItem | null = null;

  for (const item of inRange) {
    if (item.id === startId) startItem = item;
    if (item.id === endId) endItem = item;
    const sz = Math.max(0, Number(item.sizeBytes) || 0);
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
  }

  const estimatedTotalBytes = params.videosOnlyEstimate ? totalBytesVideos : totalBytesAll;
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
