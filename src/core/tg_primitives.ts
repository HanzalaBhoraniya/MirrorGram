import fs from 'fs';
import path from 'path';
import { Api, type TelegramClient } from 'telegram';
import { redactText } from '../../server/paths.ts';
import { toBigIntArg } from '../../server/telegramClient.ts';
import { connectAccountClient } from './broadcaster.ts';
import { db } from './db.ts';
import {
  aggregateRangeStats,
  measureMessageMedia,
  type LargestMediaItem,
  type MeasuredMessageMedia,
  type SizeByTypeBytes,
} from './download_preflight.ts';
import { extractFilterableFromTelegramMessage } from './filters.ts';
import { CliExitError } from './output.ts';
import {
  formatEntityLabel,
  normalizeDialogItem,
  resolveCliActiveAccount,
  resolveTelegramChatPeer,
  type DialogCategory,
  type NormalizedDialogItem,
  type PeerHistoryKind,
  type RawDialogLike,
} from './qol.ts';

export type ResolvedPeerType = 'user' | 'group' | 'channel' | 'me';

export interface ResolvedPeerResult {
  peer: string;
  peerId: string;
  accessHashCached: boolean;
  title: string;
  username: string | null;
  type: ResolvedPeerType;
  peerKind: PeerHistoryKind;
  inputPeer: Api.TypeEntityLike;
  entity: unknown;
}

export interface CompactMessageSummary {
  id: number;
  date: string;
  timestamp?: string;
  type: string;
  sizeMB?: number;
  filename?: string;
  stickerAlt?: string;
  stickerPack?: string;
  groupedId?: string;
  preview: string;
}

export interface ScanBoundaryCandidate {
  id: number;
  reasons: Array<'sticker' | 'done_marker' | 'title_change' | 'gap' | 'empty'>;
  marker: string;
  lastMediaBefore: {
    id: number;
    type: string;
    filename?: string;
    sizeMB?: number;
    preview: string;
  } | null;
}

export interface ScanMessageRangeResult {
  peer: string;
  title: string;
  scannedRange: {
    fromId: number;
    toId: number;
    direction: 'forward' | 'backward';
    totalFetched: number;
    deletedOrSkipped: number;
  };
  countsByType: Record<string, number>;
  totalSizeBytes: string;
  totalSizeBinary: string;
  totalSizeDecimal: string;
  sizeByType: SizeByTypeBytes;
  sizeByTypeSummary: string;
  mediaCount: number;
  deletedOrEmptyCount: number;
  unknownSizeCount: number;
  largestItems: LargestMediaItem[];
  boundaryCandidates: ScanBoundaryCandidate[];
  headItems: CompactMessageSummary[];
  tailItems: CompactMessageSummary[];
  summaryLines: string[];
}

export function selectDeleteMessagesKind(
  peerKindOrType: PeerHistoryKind | ResolvedPeerType
): 'channel' | 'user_or_chat' {
  if (peerKindOrType === 'channel') return 'channel';
  return 'user_or_chat';
}

export async function getOrConnectClient(
  pool: Map<string, TelegramClient>,
  accountQuery?: string,
  interactive = false
): Promise<{ client: TelegramClient; accountPhone: string }> {
  const account = await resolveCliActiveAccount(accountQuery, interactive, 'Select a Telegram account:');
  const existing = pool.get(account.phone);
  if (existing) {
    return { client: existing, accountPhone: account.phone };
  }
  const { client } = await connectAccountClient(account);
  pool.set(account.phone, client);
  return { client, accountPhone: account.phone };
}

function classifyEntityType(entity: unknown, isMe: boolean): ResolvedPeerType {
  if (isMe) return 'me';
  const e = entity as {
    className?: string;
    megagroup?: boolean;
    broadcast?: boolean;
  } | null;
  if (!e || typeof e !== 'object') return 'user';
  if (e.className === 'Channel') {
    return e.megagroup && !e.broadcast ? 'group' : 'channel';
  }
  if (e.className === 'Chat' || e.className === 'ChatForbidden') {
    return 'group';
  }
  return 'user';
}

function extractNumericPeerId(entity: unknown, isMe: boolean, fallback: string): string {
  if (isMe) return 'me';
  const e = entity as { id?: unknown; className?: string } | null;
  if (e && e.id !== undefined && e.id !== null) {
    const raw = String(e.id).trim();
    if (raw) {
      if (e.className === 'Channel' && !raw.startsWith('-100')) {
        return `-100${raw.replace(/^-+/, '')}`;
      }
      if (e.className === 'Chat' && !raw.startsWith('-')) {
        return `-${raw}`;
      }
      return raw;
    }
  }
  return fallback;
}

function extractUsername(entity: unknown): string | null {
  const e = entity as { username?: string | null } | null;
  if (e && typeof e.username === 'string' && e.username.trim()) {
    return `@${e.username.trim().replace(/^@+/, '')}`;
  }
  return null;
}

function hasCachedAccessHash(entity: unknown): boolean {
  const e = entity as { accessHash?: unknown } | null;
  return Boolean(e && e.accessHash !== undefined && e.accessHash !== null && String(e.accessHash) !== '0');
}

function compactTextPreview(raw: string, maxLen = 60): string {
  const clean = redactText(String(raw || '')).replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;
}

const DONE_MARKER_RE =
  /\b(?:done|completed?|finished|end\s+of\s+(?:course|series|section|batch)|the\s+end|that(?:'s|\s+is)\s+all)\b/i;

function extractStickerMeta(msg: unknown): { isSticker: boolean; alt?: string; pack?: string } {
  if (!msg || typeof msg !== 'object') return { isSticker: false };
  const m = msg as {
    document?: { attributes?: unknown[]; mimeType?: string } | null;
    media?: { document?: { attributes?: unknown[]; mimeType?: string } | null } | null;
  };
  const doc = m.document ?? m.media?.document;
  if (!doc || typeof doc !== 'object') return { isSticker: false };
  const attrs = Array.isArray(doc.attributes) ? doc.attributes : [];
  const mime = String(doc.mimeType || '').toLowerCase();
  let isSticker = mime === 'application/x-tgsticker';
  let alt: string | undefined;
  let pack: string | undefined;
  for (const attr of attrs) {
    if (!attr || typeof attr !== 'object') continue;
    const a = attr as {
      className?: string;
      alt?: string;
      stickerset?: { shortName?: string };
    };
    const isStickerAttr =
      attr instanceof Api.DocumentAttributeSticker || a.className === 'DocumentAttributeSticker';
    if (isStickerAttr) {
      isSticker = true;
      if (typeof a.alt === 'string' && a.alt.trim()) {
        alt = a.alt.trim();
      }
      if (a.stickerset && typeof a.stickerset.shortName === 'string' && a.stickerset.shortName.trim()) {
        pack = a.stickerset.shortName.trim();
      }
    }
  }
  return { isSticker, alt, pack };
}

function extractRealFilename(msg: unknown): string | undefined {
  if (!msg || typeof msg !== 'object') return undefined;
  const m = msg as {
    document?: { attributes?: unknown[] } | null;
    media?: { document?: { attributes?: unknown[] } | null } | null;
  };
  const doc = m.document ?? m.media?.document;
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
      return compactTextPreview(a.fileName.trim(), 72);
    }
  }
  return undefined;
}

export function summarizeMessage(msg: Api.Message | Record<string, unknown>): CompactMessageSummary {
  const raw = msg as {
    id?: number;
    date?: number;
    message?: string;
    groupedId?: unknown;
    className?: string;
    action?: unknown;
    photo?: unknown;
    document?: { size?: unknown; mimeType?: string; attributes?: unknown[] } | null;
    media?: { className?: string; photo?: unknown; document?: { size?: unknown; mimeType?: string; attributes?: unknown[] } | null } | null;
  };
  const id = Number(raw.id || 0);
  const fullTimestamp =
    typeof raw.date === 'number' && raw.date > 0
      ? new Date(raw.date * 1000).toISOString()
      : '';
  const dateIso = fullTimestamp ? fullTimestamp.slice(0, 10) : '';

  if (msg instanceof Api.MessageEmpty || raw.className === 'MessageEmpty') {
    return fullTimestamp
      ? { id, date: dateIso, timestamp: fullTimestamp, type: 'empty', preview: '[empty]' }
      : { id, date: dateIso, type: 'empty', preview: '[empty]' };
  }
  if (msg instanceof Api.MessageService || raw.className === 'MessageService' || raw.action) {
    return fullTimestamp
      ? { id, date: dateIso, timestamp: fullTimestamp, type: 'service', preview: '[service]' }
      : { id, date: dateIso, type: 'service', preview: '[service]' };
  }

  const sticker = extractStickerMeta(msg);
  if (sticker.isSticker) {
    const label = sticker.alt
      ? `[sticker] ${sticker.alt}`
      : sticker.pack
        ? `[sticker] ${sticker.pack}`
        : '[sticker]';
    const out: CompactMessageSummary = {
      id,
      date: dateIso,
      type: 'sticker',
      preview: compactTextPreview(label, 60),
    };
    if (fullTimestamp) out.timestamp = fullTimestamp;
    if (sticker.alt) out.stickerAlt = sticker.alt;
    if (sticker.pack) out.stickerPack = sticker.pack;
    return out;
  }

  const realFilename = extractRealFilename(msg);
  let type = 'text';
  let sizeMB: number | undefined;
  let caption = String(raw.message || '');

  if (msg instanceof Api.Message) {
    const meta = extractFilterableFromTelegramMessage(msg);
    type = meta.type || 'text';
    if (typeof meta.sizeBytes === 'number' && meta.sizeBytes > 0) {
      sizeMB = Math.round((meta.sizeBytes / (1024 * 1024)) * 10) / 10;
    }
    caption = meta.caption || msg.message || '';
  } else {
    const doc = raw.document ?? raw.media?.document;
    if (raw.photo || raw.media?.photo || raw.media?.className === 'MessageMediaPhoto') {
      type = 'photo';
    } else if (doc) {
      const mime = String(doc.mimeType || '').toLowerCase();
      const attrs = Array.isArray(doc.attributes) ? doc.attributes : [];
      const hasVideo = attrs.some((a) => (a as { className?: string })?.className === 'DocumentAttributeVideo');
      const hasAudio = attrs.some((a) => (a as { className?: string })?.className === 'DocumentAttributeAudio');
      type = hasVideo || mime.startsWith('video/')
        ? 'video'
        : hasAudio || mime.startsWith('audio/')
          ? 'audio'
          : 'doc';
      const bytes = doc.size !== undefined && doc.size !== null ? Number(String(doc.size)) : 0;
      if (Number.isFinite(bytes) && bytes > 0) {
        sizeMB = Math.round((bytes / (1024 * 1024)) * 10) / 10;
      }
    }
  }

  const out: CompactMessageSummary = {
    id,
    date: dateIso,
    type,
    preview: compactTextPreview(caption || realFilename || '', 60),
  };
  if (fullTimestamp) out.timestamp = fullTimestamp;
  if (sizeMB !== undefined) out.sizeMB = sizeMB;
  if (realFilename) out.filename = realFilename;
  if (raw.groupedId !== undefined && raw.groupedId !== null) {
    out.groupedId = String(raw.groupedId);
  }
  return out;
}

export function formatScanRow(item: CompactMessageSummary): string {
  const sizePart = item.sizeMB !== undefined ? ` ${item.sizeMB.toFixed(1)}MB` : '';
  const body =
    item.type === 'sticker'
      ? item.stickerAlt || item.stickerPack || 'sticker'
      : item.filename || item.preview || '';
  return `#${item.id} [${item.type}${sizePart}]${body ? ` ${body}` : ''}`;
}

function normalizeStringListParam(val: unknown): string[] {
  if (!val) return [];
  if (Array.isArray(val)) {
    return val.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
  }
  return String(val)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function normalizeIdsParam(val: unknown): number[] {
  const out: number[] = [];
  const rawList = Array.isArray(val) ? val : typeof val === 'string' ? val.split(',') : [val];
  for (const item of rawList) {
    const n = Number(String(item ?? '').trim().replace(/^#/, ''));
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) {
      out.push(n);
    }
  }
  return out;
}

export function parseStrictMessageIds(val: unknown, maxCount = 25): number[] {
  const rawList = Array.isArray(val)
    ? val.map((item) => String(item ?? '').trim())
    : String(val ?? '')
        .split(',')
        .map((item) => item.trim());

  if (rawList.length === 0 || (rawList.length === 1 && rawList[0] === '')) {
    throw new CliExitError('Invalid --ids value: provide one or more positive integer message IDs.', 2);
  }

  const out: number[] = [];
  for (const token of rawList) {
    if (!/^#?\d+$/.test(token)) {
      throw new CliExitError(
        `Invalid message ID "${token}" in --ids. Expected positive integer IDs (comma-separated, max ${maxCount}).`,
        2
      );
    }
    const n = Number(token.replace(/^#/, ''));
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new CliExitError(
        `Invalid message ID "${token}" in --ids. Expected positive integer IDs (comma-separated, max ${maxCount}).`,
        2
      );
    }
    if (!out.includes(n)) {
      out.push(n);
    }
  }

  if (out.length === 0) {
    throw new CliExitError('Invalid --ids value: provide one or more positive integer message IDs.', 2);
  }
  if (out.length > maxCount) {
    throw new CliExitError(
      `Too many message IDs in --ids (${out.length}). Maximum allowed is ${maxCount}.`,
      2
    );
  }
  return out;
}

function pickSearchFilter(types: string[]): Api.TypeMessagesFilter {
  if (types.length === 1) {
    const t = types[0];
    if (t === 'doc' || t === 'document' || t === 'file' || t === 'pdf') {
      return new Api.InputMessagesFilterDocument();
    }
    if (t === 'photo' || t === 'image') return new Api.InputMessagesFilterPhotos();
    if (t === 'video') return new Api.InputMessagesFilterVideo();
    if (t === 'audio' || t === 'music') return new Api.InputMessagesFilterMusic();
    if (t === 'voice') return new Api.InputMessagesFilterVoice();
    if (t === 'gif' || t === 'animation') return new Api.InputMessagesFilterGif();
  }
  return new Api.InputMessagesFilterEmpty();
}

export async function resolvePeerRecord(
  query: string,
  pool: Map<string, TelegramClient>,
  opts: { account?: string; interactive?: boolean } = {}
): Promise<ResolvedPeerResult & { client: TelegramClient }> {
  const { client } = await getOrConnectClient(pool, opts.account, opts.interactive);
  const resolved = await resolveTelegramChatPeer(client, query);
  const type = classifyEntityType(resolved.entity, resolved.isMe);
  const peerId = extractNumericPeerId(resolved.entity, resolved.isMe, query);
  const username = extractUsername(resolved.entity);
  const accessHashCached = hasCachedAccessHash(resolved.entity);

  // Cache channel peers in tele_manager.db when access hash is present
  if (type === 'channel' && !resolved.isMe && peerId.startsWith('-100')) {
    try {
      const entityObj = resolved.entity as { accessHash?: unknown; title?: string; username?: string | null };
      const existing = db.listChannelsRaw().find((c) => String(c.channel_id) === peerId);
      if (!existing && entityObj?.accessHash !== undefined) {
        db.addChannel(
          Number(peerId),
          resolved.displayLabel,
          'source',
          username ? username.replace(/^@+/, '') : null
        );
      }
    } catch {
      // Non-fatal caching error
    }
  }

  return {
    peer: peerId,
    peerId,
    accessHashCached,
    title: resolved.displayLabel || formatEntityLabel(resolved.entity, query),
    username,
    type,
    peerKind: resolved.peerKind,
    inputPeer: resolved.inputPeer,
    entity: resolved.entity,
    client,
  };
}

export async function searchMessagesInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>
): Promise<{
  peer: string;
  title: string;
  count: number;
  ids: number[];
  messages: CompactMessageSummary[];
}> {
  const peerQuery = String(params.peer || 'me');
  const q = typeof params.q === 'string' ? params.q.trim() : '';
  const types = normalizeStringListParam(params.types);
  const exts = normalizeStringListParam(params.ext).map((e) => e.replace(/^\.+/, ''));
  const limit = Math.max(1, Math.min(50, Number(params.limit || 20)));
  const afterMs = typeof params.after === 'string' ? Date.parse(params.after) : NaN;
  const beforeMs = typeof params.before === 'string' ? Date.parse(params.before) : NaN;

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });

  let fromId: Api.TypeInputPeer | undefined;
  if (typeof params.from === 'string' && params.from.trim()) {
    const sender = await resolveTelegramChatPeer(target.client, params.from.trim());
    fromId = sender.inputPeer as Api.TypeInputPeer;
  }

  const filter = pickSearchFilter(types);
  const raw = await target.client.invoke(
    new Api.messages.Search({
      peer: target.inputPeer as Api.TypeInputPeer,
      q,
      fromId,
      filter,
      minDate: Number.isFinite(afterMs) ? Math.floor(afterMs / 1000) : 0,
      maxDate: Number.isFinite(beforeMs) ? Math.floor(beforeMs / 1000) : 0,
      offsetId: 0,
      addOffset: 0,
      limit: Math.min(100, limit * 2),
      maxId: 0,
      minId: 0,
      hash: toBigIntArg(0),
    })
  );

  const rawMessages =
    raw && typeof raw === 'object' && 'messages' in raw && Array.isArray((raw as { messages?: unknown[] }).messages)
      ? (raw as { messages: unknown[] }).messages
      : [];

  const matched: CompactMessageSummary[] = [];
  for (const m of rawMessages) {
    if (!(m instanceof Api.Message)) continue;
    const meta = extractFilterableFromTelegramMessage(m);
    if (types.length > 0 && !types.some((t) => meta.type === t || (t === 'document' && meta.type === 'doc') || (t === 'pdf' && meta.type === 'doc'))) {
      continue;
    }
    if (exts.length > 0) {
      const fnExt = meta.filename ? path.extname(meta.filename).toLowerCase().replace(/^\.+/, '') : '';
      if (!fnExt || !exts.includes(fnExt)) continue;
    }
    matched.push(summarizeMessage(m));
    if (matched.length >= limit) break;
  }

  return {
    peer: target.peer,
    title: target.title,
    count: matched.length,
    ids: matched.map((m) => m.id),
    messages: matched,
  };
}

export async function readMessagesInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>
): Promise<{
  peer: string;
  title: string;
  count: number;
  ids: number[];
  nowUtc: string;
  messages: CompactMessageSummary[];
}> {
  const peerQuery = String(params.peer || 'me');
  const ids = params.ids !== undefined ? parseStrictMessageIds(params.ids, 25) : [];
  const rawFromId = params.fromId !== undefined ? Number(params.fromId) : 0;
  const fromId = Number.isInteger(rawFromId) && rawFromId > 0 ? rawFromId : 0;
  const limit = Math.max(1, Math.min(25, Number(params.limit || 10)));

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });

  const fetched =
    ids.length > 0
      ? await target.client.getMessages(target.inputPeer, { ids: ids.slice(0, 25) })
      : fromId > 0
        ? await target.client.getMessages(target.inputPeer, {
            minId: Math.max(0, fromId - 1),
            limit,
            reverse: true,
          })
        : await target.client.getMessages(target.inputPeer, { limit });

  const messages: CompactMessageSummary[] = [];
  for (const m of fetched) {
    if (m && typeof m === 'object' && 'id' in m) {
      const summarized = summarizeMessage(m as Api.Message);
      if (summarized.id > 0 && summarized.type !== 'empty') {
        messages.push(summarized);
      }
    }
  }

  return {
    peer: target.peer,
    title: target.title,
    count: messages.length,
    ids: messages.map((m) => m.id),
    nowUtc: new Date().toISOString(),
    messages,
  };
}

/**
 * Pure deterministic scanner over an ordered list of raw Telegram message objects.
 * Computes compact type counts, boundary candidates (stickers, DONE markers, date/ID gaps,
 * header changes, empty slots), head/tail slices, and compact 1-line summary rows.
 */
export function scanMessagesList(
  rawMessages: ReadonlyArray<unknown>,
  opts: {
    peer: string;
    title: string;
    fromId: number;
    toId?: number;
    direction?: 'forward' | 'backward';
    stopOn?: ReadonlyArray<'sticker' | 'done_marker' | 'title_change' | 'gap' | 'empty'>;
  }
): ScanMessageRangeResult {
  const direction = opts.direction === 'backward' ? 'backward' : 'forward';
  const stopSet = new Set<'sticker' | 'done_marker' | 'title_change' | 'gap' | 'empty'>(
    opts.stopOn && opts.stopOn.length > 0
      ? opts.stopOn
      : ['sticker', 'done_marker', 'title_change', 'gap']
  );

  const items: Array<{ summary: CompactMessageSummary; epochSec: number }> = [];
  const measured: MeasuredMessageMedia[] = [];
  let deletedOrSkipped = 0;
  let explicitDeletedCount = 0;

  for (const raw of rawMessages) {
    if (!raw || typeof raw !== 'object') {
      deletedOrSkipped++;
      explicitDeletedCount++;
      measured.push(measureMessageMedia(raw));
      continue;
    }
    const r = raw as { id?: number; date?: number; className?: string };
    const id = Number(r.id || 0);
    if (!Number.isInteger(id) || id <= 0) {
      deletedOrSkipped++;
      explicitDeletedCount++;
      measured.push(measureMessageMedia(raw));
      continue;
    }
    if (direction === 'forward') {
      if (id < opts.fromId) continue;
      if (opts.toId && id > opts.toId) continue;
    } else {
      if (id > opts.fromId) continue;
      if (opts.toId && id < opts.toId) continue;
    }
    const summary = summarizeMessage(raw as Api.Message);
    if (summary.type === 'empty') {
      deletedOrSkipped++;
      explicitDeletedCount++;
      measured.push(measureMessageMedia(raw));
      continue;
    }
    measured.push(measureMessageMedia(raw));
    items.push({ summary, epochSec: Number(r.date || 0) });
  }

  items.sort((a, b) => (direction === 'forward' ? a.summary.id - b.summary.id : b.summary.id - a.summary.id));

  const countsByType: Record<string, number> = {};
  const boundaryCandidates: ScanBoundaryCandidate[] = [];
  const isMedia = (t: string) => t === 'video' || t === 'doc' || t === 'photo' || t === 'audio';

  let mediaRun = 0;
  let lastMedia: ScanBoundaryCandidate['lastMediaBefore'] = null;
  let prevItem: { summary: CompactMessageSummary; epochSec: number } | null = null;
  let computedDeletedGaps = 0;

  for (const entry of items) {
    const s = entry.summary;
    countsByType[s.type] = (countsByType[s.type] || 0) + 1;

    const reasons: ScanBoundaryCandidate['reasons'] = [];
    if (prevItem) {
      const idGap = Math.abs(s.id - prevItem.summary.id);
      if (idGap > 1) {
        computedDeletedGaps += idGap - 1;
        if (stopSet.has('empty') && idGap >= 2 && mediaRun >= 3) {
          reasons.push('empty');
        }
      }
      if (stopSet.has('gap') && entry.epochSec > 0 && prevItem.epochSec > 0) {
        const dt = Math.abs(entry.epochSec - prevItem.epochSec);
        if (dt > 86_400 && mediaRun >= 1) {
          reasons.push('gap');
        }
      }
    }

    if (stopSet.has('sticker') && s.type === 'sticker') {
      reasons.push('sticker');
    }

    const markerText = `${s.stickerAlt || ''} ${s.stickerPack || ''} ${s.preview || ''}`.trim();
    if (stopSet.has('done_marker') && DONE_MARKER_RE.test(markerText)) {
      reasons.push('done_marker');
    }

    if (
      stopSet.has('title_change') &&
      s.type === 'text' &&
      mediaRun >= 3 &&
      s.preview.trim().length > 0 &&
      !reasons.includes('done_marker')
    ) {
      reasons.push('title_change');
    }

    if (reasons.length > 0 && boundaryCandidates.length < 10) {
      boundaryCandidates.push({
        id: s.id,
        reasons,
        marker: formatScanRow(s),
        lastMediaBefore: lastMedia ? { ...lastMedia } : null,
      });
    }

    if (isMedia(s.type)) {
      mediaRun++;
      lastMedia = {
        id: s.id,
        type: s.type,
        ...(s.filename ? { filename: s.filename } : {}),
        ...(s.sizeMB !== undefined ? { sizeMB: s.sizeMB } : {}),
        preview: s.preview,
      };
    } else if (s.type === 'sticker' || s.type === 'text') {
      mediaRun = 0;
    }
    prevItem = entry;
  }

  const headItems = items.slice(0, 5).map((x) => x.summary);
  const tailItems = items.slice(-10).map((x) => x.summary);
  const firstId = items.length > 0 ? items[0].summary.id : opts.fromId;
  const lastId = items.length > 0 ? items[items.length - 1].summary.id : opts.toId ?? opts.fromId;

  // Build concise deduplicated summary lines: first 3, context around first boundary, and last 5
  const selectedIds = new Set<number>();
  const summaryLines: string[] = [];
  const pushRow = (s: CompactMessageSummary) => {
    if (selectedIds.has(s.id) || summaryLines.length >= 20) return;
    selectedIds.add(s.id);
    summaryLines.push(formatScanRow(s));
  };
  for (const h of headItems.slice(0, 3)) pushRow(h);
  if (boundaryCandidates.length > 0) {
    const bc = boundaryCandidates[0];
    const bcIdx = items.findIndex((x) => x.summary.id === bc.id);
    if (bcIdx >= 0) {
      const start = Math.max(0, bcIdx - 2);
      const end = Math.min(items.length, bcIdx + 2);
      for (let i = start; i < end; i++) {
        pushRow(items[i].summary);
      }
    }
  }
  for (const t of tailItems.slice(-5)) pushRow(t);

  const byteStats = aggregateRangeStats(measured, {
    topN: 5,
    deletedGapCount: Math.max(0, computedDeletedGaps - explicitDeletedCount),
  });

  return {
    peer: opts.peer,
    title: opts.title,
    scannedRange: {
      fromId: firstId,
      toId: lastId,
      direction,
      totalFetched: items.length,
      deletedOrSkipped: Math.max(deletedOrSkipped, computedDeletedGaps),
    },
    countsByType,
    ...byteStats,
    boundaryCandidates,
    headItems,
    tailItems,
    summaryLines,
  };
}

export async function scanMessageRangeInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>
): Promise<ScanMessageRangeResult> {
  const peerQuery = String(params.peer || '');
  const rawFrom = Number(String(params.fromId ?? '').replace(/^#/, ''));
  if (!Number.isInteger(rawFrom) || rawFrom <= 0) {
    throw new CliExitError('msg.scan_range requires a positive integer fromId.', 2);
  }
  const rawTo = params.toId !== undefined && params.toId !== null && params.toId !== ''
    ? Number(String(params.toId).replace(/^#/, ''))
    : undefined;
  const toId = rawTo !== undefined && Number.isInteger(rawTo) && rawTo > 0 ? rawTo : undefined;
  const direction: 'forward' | 'backward' =
    String(params.direction || 'forward').toLowerCase() === 'backward' ? 'backward' : 'forward';
  const maxMessages = Math.max(1, Math.min(500, Number(params.maxMessages || 250)));
  const rawStopOn = Array.isArray(params.stopOn)
    ? params.stopOn.map((v) => String(v).trim().toLowerCase())
    : undefined;
  const validStops = ['sticker', 'done_marker', 'title_change', 'gap', 'empty'] as const;
  const stopOn = rawStopOn
    ? rawStopOn.filter((v): v is (typeof validStops)[number] =>
        (validStops as readonly string[]).includes(v)
      )
    : undefined;

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });

  const collected: unknown[] = [];
  let cursor = rawFrom;
  let remaining = maxMessages;

  while (remaining > 0) {
    const batchSize = Math.min(100, remaining);
    let batch: unknown[] = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        batch =
          direction === 'forward'
            ? await target.client.getMessages(target.inputPeer, {
                minId: Math.max(0, cursor - 1),
                limit: batchSize,
                reverse: true,
              })
            : await target.client.getMessages(target.inputPeer, {
                maxId: cursor + 1,
                limit: batchSize,
              });
        break;
      } catch (err) {
        const floodSec = (err as { seconds?: number })?.seconds;
        if (attempt === 0 && typeof floodSec === 'number' && floodSec > 0 && floodSec <= 20) {
          await new Promise((r) => setTimeout(r, floodSec * 1000));
          continue;
        }
        throw err;
      }
    }

    if (!Array.isArray(batch) || batch.length === 0) break;

    let maxBatchId = 0;
    let minBatchId = Number.MAX_SAFE_INTEGER;
    let reachedBound = false;

    for (const m of batch) {
      const id = Number((m as { id?: number })?.id || 0);
      if (id > 0) {
        if (id > maxBatchId) maxBatchId = id;
        if (id < minBatchId) minBatchId = id;
      }
      if (toId !== undefined) {
        if (direction === 'forward' && id > toId) {
          reachedBound = true;
          continue;
        }
        if (direction === 'backward' && id > 0 && id < toId) {
          reachedBound = true;
          continue;
        }
      }
      collected.push(m);
    }

    remaining -= batch.length;
    if (reachedBound || batch.length < batchSize) break;
    if (direction === 'forward') {
      if (maxBatchId <= 0 || maxBatchId < cursor) break;
      cursor = maxBatchId + 1;
    } else {
      if (minBatchId === Number.MAX_SAFE_INTEGER || minBatchId <= 1 || minBatchId > cursor) break;
      cursor = minBatchId - 1;
    }
  }

  return scanMessagesList(collected, {
    peer: target.peer,
    title: target.title,
    fromId: rawFrom,
    toId,
    direction,
    stopOn,
  });
}

export async function listMembersInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>
): Promise<{
  peer: string;
  title: string;
  total: number;
  count: number;
  ids: string[];
  members: Array<{ id: string; name: string; username: string | null; bot: boolean }>;
}> {
  const peerQuery = String(params.peer || '');
  const limit = Math.max(1, Math.min(50, Number(params.limit || 25)));
  const q = typeof params.q === 'string' ? params.q.trim() : '';

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });

  const participants = await target.client.getParticipants(target.inputPeer, {
    limit,
    search: q || undefined,
  });
  const total =
    typeof (participants as { total?: number }).total === 'number'
      ? Number((participants as { total?: number }).total)
      : participants.length;

  const members = participants.slice(0, limit).map((u) => {
    const name = [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || u.username || String(u.id);
    return {
      id: String(u.id),
      name: compactTextPreview(name, 48),
      username: u.username ? `@${u.username}` : null,
      bot: Boolean(u.bot),
    };
  });

  return {
    peer: target.peer,
    title: target.title,
    total,
    count: members.length,
    ids: members.map((m) => m.id),
    members,
  };
}

export async function sendMessageToPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; id?: number; peer: string; title: string; username: string | null; preview: string }> {
  const peerQuery = String(params.to || 'me');
  const text = typeof params.text === 'string' ? params.text : '';
  const replyTo = typeof params.reply_to === 'number' ? params.reply_to : undefined;
  const filePath = typeof params.file === 'string' && params.file.trim() ? path.resolve(params.file.trim()) : undefined;

  if (!text && !filePath) {
    throw new Error('msg.send requires either "text" or "file".');
  }
  if (filePath && (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile())) {
    throw new Error(`Attachment file not found: ${filePath}`);
  }

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });

  const preview = compactTextPreview(text || `[file] ${path.basename(filePath || '')}`, 80);
  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      peer: target.peer,
      title: target.title,
      username: target.username,
      preview,
    };
  }

  const sent = await target.client.sendMessage(target.inputPeer, {
    message: text || '',
    replyTo,
    file: filePath,
  });
  return {
    ok: true,
    id: sent.id,
    peer: target.peer,
    title: target.title,
    username: target.username,
    preview,
  };
}

export async function forwardMessagesBetweenPeers(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; from: string; to: string; ids: number[]; count: number; drop_author: boolean }> {
  const fromQuery = String(params.from || '');
  const toQuery = String(params.to || 'me');
  const ids = normalizeIdsParam(params.ids);
  const dropAuthor = Boolean(params.drop_author);

  if (ids.length === 0) {
    throw new Error('msg.forward requires at least one positive message ID in "ids".');
  }

  const src = await resolvePeerRecord(fromQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });
  const dst = await resolvePeerRecord(toQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      from: src.peer,
      to: dst.peer,
      ids,
      count: ids.length,
      drop_author: dropAuthor,
    };
  }

  const randomIds = ids.map(() =>
    toBigIntArg(BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000000)))
  );
  await src.client.invoke(
    new Api.messages.ForwardMessages({
      fromPeer: src.inputPeer as Api.TypeInputPeer,
      id: ids,
      randomId: randomIds,
      toPeer: dst.inputPeer as Api.TypeInputPeer,
      dropAuthor,
    })
  );

  return {
    ok: true,
    from: src.peer,
    to: dst.peer,
    ids,
    count: ids.length,
    drop_author: dropAuthor,
  };
}

export async function editMessageInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; peer: string; id: number; preview: string }> {
  const peerQuery = String(params.peer || 'me');
  const id = Number(params.id);
  const text = String(params.text || '');
  if (!Number.isInteger(id) || id <= 0) throw new Error('msg.edit requires a positive integer "id".');
  if (!text) throw new Error('msg.edit requires non-empty "text".');

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });
  const preview = compactTextPreview(text, 80);
  if (dryRun) {
    return { ok: true, dry_run: true, peer: target.peer, id, preview };
  }

  await target.client.invoke(
    new Api.messages.EditMessage({
      peer: target.inputPeer as Api.TypeInputPeer,
      id,
      message: text,
    })
  );
  return { ok: true, peer: target.peer, id, preview };
}

export async function pinMessageInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; peer: string; id: number; unpin: boolean }> {
  const peerQuery = String(params.peer || 'me');
  const id = Number(params.id);
  const unpin = Boolean(params.unpin);
  const silent = params.silent !== false;
  if (!Number.isInteger(id) || id <= 0) throw new Error('msg.pin requires a positive integer "id".');

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });
  if (dryRun) {
    return { ok: true, dry_run: true, peer: target.peer, id, unpin };
  }

  await target.client.invoke(
    new Api.messages.UpdatePinnedMessage({
      peer: target.inputPeer as Api.TypeInputPeer,
      id,
      unpin,
      silent,
    })
  );
  return { ok: true, peer: target.peer, id, unpin };
}

export async function reactToMessageInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; peer: string; id: number; emoji: string }> {
  const peerQuery = String(params.peer || 'me');
  const id = Number(params.id);
  const emoji = String(params.emoji || '').trim();
  if (!Number.isInteger(id) || id <= 0) throw new Error('msg.react requires a positive integer "id".');

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });
  if (dryRun) {
    return { ok: true, dry_run: true, peer: target.peer, id, emoji };
  }

  const reaction = emoji ? [new Api.ReactionEmoji({ emoticon: emoji })] : [];
  await target.client.invoke(
    new Api.messages.SendReaction({
      peer: target.inputPeer as Api.TypeInputPeer,
      msgId: id,
      reaction,
    })
  );
  return { ok: true, peer: target.peer, id, emoji };
}

export async function deleteMessagesInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{
  ok: true;
  dry_run?: boolean;
  peer: string;
  title: string;
  method: 'channels.deleteMessages' | 'messages.deleteMessages';
  ids: number[];
  preview?: CompactMessageSummary[];
}> {
  const peerQuery = String(params.peer || 'me');
  const ids = normalizeIdsParam(params.ids);
  if (ids.length === 0) {
    throw new Error('msg.delete requires at least one positive message ID in "ids".');
  }

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });
  const kind = selectDeleteMessagesKind(target.peerKind);
  const method = kind === 'channel' ? 'channels.deleteMessages' : 'messages.deleteMessages';

  if (dryRun) {
    const fetched = await target.client.getMessages(target.inputPeer, { ids: ids.slice(0, 25) });
    const preview = fetched
      .filter((m): m is Api.Message => m instanceof Api.Message)
      .map(summarizeMessage);
    return {
      ok: true,
      dry_run: true,
      peer: target.peer,
      title: target.title,
      method,
      ids,
      preview,
    };
  }

  if (kind === 'channel') {
    await target.client.invoke(
      new Api.channels.DeleteMessages({
        channel: target.inputPeer as Api.TypeInputChannel,
        id: ids,
      })
    );
  } else {
    await target.client.invoke(
      new Api.messages.DeleteMessages({
        id: ids,
        revoke: true,
      })
    );
  }

  return {
    ok: true,
    peer: target.peer,
    title: target.title,
    method,
    ids,
  };
}

export async function setDialogUnreadFlag(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; peer: string; title: string; unread: boolean }> {
  const peerQuery = String(params.peer || '');
  const unread = params.unread !== false;
  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });
  if (dryRun) {
    return { ok: true, dry_run: true, peer: target.peer, title: target.title, unread };
  }

  await target.client.invoke(
    new Api.messages.MarkDialogUnread({
      peer: new Api.InputDialogPeer({ peer: target.inputPeer as Api.TypeInputPeer }),
      unread,
    })
  );
  return { ok: true, peer: target.peer, title: target.title, unread };
}

export async function setPeerFolderId(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; peer: string; title: string; folder_id: number }> {
  const peerQuery = String(params.peer || '');
  const folderId = Number(params.folder_id ?? 1);
  if (!Number.isInteger(folderId) || folderId < 0 || folderId > 255) {
    throw new Error('chat.folder requires integer folder_id between 0 and 255 (0=unarchive, 1=archive).');
  }
  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });
  if (dryRun) {
    return { ok: true, dry_run: true, peer: target.peer, title: target.title, folder_id: folderId };
  }

  await target.client.invoke(
    new Api.folders.EditPeerFolders({
      folderPeers: [
        new Api.InputFolderPeer({
          peer: target.inputPeer as Api.TypeInputPeer,
          folderId,
        }),
      ],
    })
  );
  return { ok: true, peer: target.peer, title: target.title, folder_id: folderId };
}

export async function joinChatOrInvite(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; peer: string; peerId: string; title: string }> {
  const rawTarget = String(params.target || '').trim();
  if (!rawTarget) throw new Error('chat.join requires a @username or invite link/hash.');

  const inviteMatch = rawTarget.match(/(?:t\.me|telegram\.me)\/(?:\+|joinchat\/)([A-Za-z0-9_-]+)/i);
  const hashOnly = /^[A-Za-z0-9_-]{12,}$/.test(rawTarget) && !rawTarget.startsWith('@') && !rawTarget.includes('/');
  const inviteHash = inviteMatch ? inviteMatch[1] : hashOnly ? rawTarget : null;

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      peer: rawTarget,
      peerId: rawTarget,
      title: inviteHash ? `Invite (${inviteHash.slice(0, 6)}...)` : rawTarget,
    };
  }

  const { client } = await getOrConnectClient(
    pool,
    typeof params.account === 'string' ? params.account : undefined
  );

  if (inviteHash) {
    const res = (await client.invoke(new Api.messages.ImportChatInvite({ hash: inviteHash }))) as {
      chats?: Array<{ id?: unknown; title?: string; className?: string }>;
    };
    const chat = res.chats?.[0];
    const pid = chat ? extractNumericPeerId(chat, false, rawTarget) : rawTarget;
    return {
      ok: true,
      peer: pid,
      peerId: pid,
      title: chat?.title || rawTarget,
    };
  }

  const entity = await client.getEntity(rawTarget);
  const inputChannel = await client.getInputEntity(entity);
  await client.invoke(new Api.channels.JoinChannel({ channel: inputChannel as unknown as Api.TypeInputChannel }));
  const pid = extractNumericPeerId(entity, false, rawTarget);
  return {
    ok: true,
    peer: pid,
    peerId: pid,
    title: formatEntityLabel(entity, rawTarget),
  };
}

export async function leaveChatPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{
  ok: true;
  dry_run?: boolean;
  peer: string;
  title: string;
  type: ResolvedPeerType;
  savedInDb?: boolean;
  note?: string;
}> {
  const peerQuery = String(params.peer || '');
  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });

  let savedInDb = false;
  try {
    const saved = db.listChannelsDTO();
    const normTarget = normalizeComparablePeerId(target.peer);
    savedInDb = saved.some((ch) => normalizeComparablePeerId(String(ch.channel_id)) === normTarget);
  } catch {
    savedInDb = false;
  }
  const note = savedInDb
    ? 'This channel is also saved in MirrorGram local DB (tele_manager.db); leaving will NOT delete its local row.'
    : undefined;

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      peer: target.peer,
      title: target.title,
      type: target.type,
      ...(savedInDb ? { savedInDb: true, note } : {}),
    };
  }

  if (target.peerKind === 'channel') {
    await target.client.invoke(
      new Api.channels.LeaveChannel({ channel: target.inputPeer as Api.TypeInputChannel })
    );
  } else if (target.type === 'group') {
    const me = await target.client.getMe();
    const rawChatId = String(target.peer).replace(/^-+/, '');
    await target.client.invoke(
      new Api.messages.DeleteChatUser({
        chatId: toBigIntArg(rawChatId),
        userId: await target.client.getInputEntity(me),
      })
    );
  } else {
    throw new Error(`Cannot leave a "${target.type}" peer.`);
  }

  return {
    ok: true,
    peer: target.peer,
    title: target.title,
    type: target.type,
    ...(savedInDb ? { savedInDb: true, note } : {}),
  };
}

export type AuditDialogFilter = 'all' | 'channels' | 'groups' | 'bots' | 'dms';
export type AuditDialogSortBy = 'noise' | 'unread' | 'activity' | 'inactive';

export interface AuditDialogItem {
  id: string;
  title: string;
  username?: string;
  type: DialogCategory;
  unreadCount: number;
  isMuted: boolean;
  isArchived: boolean;
  folderId?: number;
  lastMessageDate?: string;
  lastMessageAgeDays: number;
  estimatedPostsPerDay?: number;
  isSavedInDb: boolean;
}

export interface AuditDialogsResult {
  totalScanned: number;
  unmutedNoisyCount: number;
  highUnreadCount: number;
  inactiveCount: number;
  archivedCount: number;
  dialogs: AuditDialogItem[];
  summaryLines: string[];
}

const MUTE_FOREVER_UNTIL_SEC = 2147483647;
const HIGH_UNREAD_THRESHOLD = 50;
const INACTIVE_DAYS_THRESHOLD = 30;
const MAX_SAMPLE_CANDIDATES = 6;
const MAX_SAMPLE_MESSAGES = 20;

function normalizeComparablePeerId(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/^-100/, '')
    .replace(/^-/, '');
}

function parsePeerQueriesFromParams(params: Record<string, unknown>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (val: unknown) => {
    const clean = String(val ?? '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  if (Array.isArray(params.peers)) {
    for (const item of params.peers) push(item);
  }
  if (typeof params.peer === 'string' && params.peer.trim()) {
    push(params.peer);
  }
  if (typeof params.chat === 'string' && params.chat.trim()) {
    push(params.chat);
  }
  return out;
}

function matchesAuditFilter(type: DialogCategory, filter: AuditDialogFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'channels') return type === 'channel';
  if (filter === 'groups') return type === 'group';
  if (filter === 'bots') return type === 'bot';
  if (filter === 'dms') return type === 'dm';
  return true;
}

function computeNoiseScore(item: {
  unreadCount: number;
  isMuted: boolean;
  lastMessageAgeDays: number;
  estimatedPostsPerDay?: number;
}): number {
  const unreadPts = Math.min(item.unreadCount, 5000);
  const velocityPts =
    typeof item.estimatedPostsPerDay === 'number' && Number.isFinite(item.estimatedPostsPerDay)
      ? Math.round(item.estimatedPostsPerDay * 25)
      : 0;
  const recencyPts = item.lastMessageAgeDays <= 1 ? 120 : item.lastMessageAgeDays <= 7 ? 40 : 0;
  const unmutedBonus = item.isMuted ? 0 : 400;
  const muteFactor = item.isMuted ? 0.35 : 1;
  return Math.round((unreadPts + velocityPts + recencyPts) * muteFactor + unmutedBonus);
}

export function formatAuditDialogRow(item: AuditDialogItem, index: number): string {
  const handle = item.username ? ` (@${item.username})` : '';
  const unreadLabel = `${item.unreadCount.toLocaleString('en-US')} unread`;
  const muteLabel = item.isMuted ? 'muted' : 'unmuted';
  const parts = [unreadLabel, muteLabel];
  if (typeof item.estimatedPostsPerDay === 'number' && item.estimatedPostsPerDay > 0) {
    parts.push(`~${item.estimatedPostsPerDay} posts/day`);
  } else if (item.lastMessageAgeDays >= INACTIVE_DAYS_THRESHOLD) {
    parts.push(`inactive ${item.lastMessageAgeDays}d`);
  }
  if (item.isArchived) parts.push('archived');
  if (item.isSavedInDb) parts.push('saved');
  return `${index + 1}. ${item.title}${handle} — ${parts.join(' · ')} [${item.type}]`;
}

/**
 * Pure deterministic dialog hygiene auditor over raw Telegram dialog objects.
 * Returns compact, token-light ranked rows and summary counts (never raw MTProto objects).
 */
export function auditDialogsList(
  rawDialogs: ReadonlyArray<RawDialogLike>,
  opts: {
    nowSec?: number;
    filter?: AuditDialogFilter;
    sortBy?: AuditDialogSortBy;
    includeArchived?: boolean;
    unmutedOnly?: boolean;
    minUnread?: number;
    limit?: number;
    savedChannelIds?: Iterable<string>;
    postsPerDayById?: ReadonlyMap<string, number>;
  } = {}
): AuditDialogsResult {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const filter: AuditDialogFilter = opts.filter ?? 'all';
  const sortBy: AuditDialogSortBy = opts.sortBy ?? 'noise';
  const includeArchived = Boolean(opts.includeArchived);
  const unmutedOnly = Boolean(opts.unmutedOnly);
  const minUnread = Math.max(0, Number(opts.minUnread ?? 0));
  const limit = Math.max(1, Math.min(100, Number(opts.limit ?? 25)));

  const savedSet = new Set<string>();
  if (opts.savedChannelIds) {
    for (const id of opts.savedChannelIds) {
      const norm = normalizeComparablePeerId(id);
      if (norm) savedSet.add(norm);
    }
  }

  const normalized: NormalizedDialogItem[] = [];
  for (const raw of rawDialogs) {
    const item = normalizeDialogItem(raw, nowSec);
    if (!item || item.isSelf) continue;
    normalized.push(item);
  }

  let archivedCount = 0;
  let unmutedNoisyCount = 0;
  let highUnreadCount = 0;
  let inactiveCount = 0;

  const candidates: Array<{ item: AuditDialogItem; score: number; lastDateSec: number }> = [];

  for (const d of normalized) {
    const ageDays =
      d.lastMessageDateSec > 0
        ? Math.max(0, Math.floor((nowSec - d.lastMessageDateSec) / 86400))
        : 9999;
    const estPosts = opts.postsPerDayById?.get(d.id);

    if (d.isArchived) archivedCount++;
    if (d.unreadCount >= HIGH_UNREAD_THRESHOLD) highUnreadCount++;
    if (ageDays >= INACTIVE_DAYS_THRESHOLD) inactiveCount++;
    if (!d.muted && (d.unreadCount >= HIGH_UNREAD_THRESHOLD || (estPosts !== undefined && estPosts >= 5))) {
      unmutedNoisyCount++;
    }

    if (!includeArchived && d.isArchived) continue;
    if (unmutedOnly && d.muted) continue;
    if (d.unreadCount < minUnread) continue;
    if (!matchesAuditFilter(d.type, filter)) continue;

    const cleanTitle = redactText(d.title).replace(/\s+/g, ' ').trim();
    const compactTitle = cleanTitle.length > 52 ? `${cleanTitle.slice(0, 49)}...` : cleanTitle;
    const entry: AuditDialogItem = {
      id: d.id,
      title: compactTitle,
      ...(d.username ? { username: d.username } : {}),
      type: d.type,
      unreadCount: d.unreadCount,
      isMuted: d.muted,
      isArchived: d.isArchived,
      ...(d.folderId > 0 ? { folderId: d.folderId } : {}),
      ...(d.lastMessageDateSec > 0
        ? { lastMessageDate: new Date(d.lastMessageDateSec * 1000).toISOString().slice(0, 10) }
        : {}),
      lastMessageAgeDays: ageDays,
      ...(estPosts !== undefined && estPosts > 0
        ? { estimatedPostsPerDay: Math.round(estPosts * 10) / 10 }
        : {}),
      isSavedInDb: savedSet.has(normalizeComparablePeerId(d.id)),
    };
    const score = computeNoiseScore({
      unreadCount: entry.unreadCount,
      isMuted: entry.isMuted,
      lastMessageAgeDays: entry.lastMessageAgeDays,
      estimatedPostsPerDay: entry.estimatedPostsPerDay,
    });
    candidates.push({ item: entry, score, lastDateSec: d.lastMessageDateSec });
  }

  candidates.sort((a, b) => {
    if (sortBy === 'unread') {
      return b.item.unreadCount - a.item.unreadCount || b.score - a.score;
    }
    if (sortBy === 'activity') {
      const pa = a.item.estimatedPostsPerDay ?? -1;
      const pb = b.item.estimatedPostsPerDay ?? -1;
      return pb - pa || b.lastDateSec - a.lastDateSec || b.item.unreadCount - a.item.unreadCount;
    }
    if (sortBy === 'inactive') {
      return b.item.lastMessageAgeDays - a.item.lastMessageAgeDays || b.item.unreadCount - a.item.unreadCount;
    }
    return b.score - a.score || b.item.unreadCount - a.item.unreadCount;
  });

  const dialogs = candidates.slice(0, limit).map((c) => c.item);
  const summaryLines = dialogs.slice(0, 15).map((item, idx) => formatAuditDialogRow(item, idx));

  return {
    totalScanned: normalized.length,
    unmutedNoisyCount,
    highUnreadCount,
    inactiveCount,
    archivedCount,
    dialogs,
    summaryLines,
  };
}

/**
 * Live account dialog auditor using `messages.getDialogs` and optional bounded activity sampling
 * for the top candidate unmuted/high-unread channels with FloodWait pacing.
 */
export async function auditDialogsInAccount(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>
): Promise<AuditDialogsResult> {
  const { client } = await getOrConnectClient(
    pool,
    typeof params.account === 'string' ? params.account : undefined
  );

  const includeArchived = Boolean(params.includeArchived);
  const rawDialogs = (await client.getDialogs({ limit: 500 })) as unknown as RawDialogLike[];
  const byId = new Map<string, RawDialogLike>();
  const nowSec = Math.floor(Date.now() / 1000);
  const dialogEntityById = new Map<string, NormalizedDialogItem>();

  const registerRaw = (list: RawDialogLike[]) => {
    for (const raw of list) {
      const norm = normalizeDialogItem(raw, nowSec);
      if (!norm || norm.isSelf) continue;
      if (!byId.has(norm.id)) {
        byId.set(norm.id, raw);
        dialogEntityById.set(norm.id, norm);
      }
    }
  };
  registerRaw(rawDialogs);

  if (includeArchived) {
    try {
      const archivedDialogs = (await client.getDialogs({
        limit: 200,
        folder: 1,
      })) as unknown as RawDialogLike[];
      registerRaw(archivedDialogs);
    } catch {
      // Non-fatal if archived folder query isn't supported
    }
  }

  let savedChannelIds: string[] = [];
  try {
    savedChannelIds = db.listChannelsDTO().map((ch) => String(ch.channel_id));
  } catch {
    savedChannelIds = [];
  }

  const filterRaw = String(params.filter || 'channels').toLowerCase();
  const filter: AuditDialogFilter =
    filterRaw === 'all' || filterRaw === 'channels' || filterRaw === 'groups' || filterRaw === 'bots' || filterRaw === 'dms'
      ? filterRaw
      : 'channels';
  const sortRaw = String(params.sortBy || 'noise').toLowerCase();
  const sortBy: AuditDialogSortBy =
    sortRaw === 'noise' || sortRaw === 'unread' || sortRaw === 'activity' || sortRaw === 'inactive'
      ? sortRaw
      : 'noise';
  const unmutedOnly = Boolean(params.unmutedOnly);
  const minUnread = params.minUnread !== undefined ? Number(params.minUnread) : 0;
  const limit = params.limit !== undefined ? Number(params.limit) : 25;
  const sampleActivity = params.sampleActivity !== false;

  const allRaw = Array.from(byId.values());
  const initial = auditDialogsList(allRaw, {
    nowSec,
    filter,
    sortBy,
    includeArchived,
    unmutedOnly,
    minUnread,
    limit,
    savedChannelIds,
  });

  if (!sampleActivity || initial.dialogs.length === 0) {
    return initial;
  }

  const sampleCandidates = initial.dialogs
    .filter((d) => (!d.isMuted || d.unreadCount >= HIGH_UNREAD_THRESHOLD) && (d.type === 'channel' || d.type === 'group'))
    .slice(0, MAX_SAMPLE_CANDIDATES);

  const postsPerDayById = new Map<string, number>();
  for (let i = 0; i < sampleCandidates.length; i++) {
    const cand = sampleCandidates[i];
    const norm = dialogEntityById.get(cand.id);
    if (!norm) continue;
    try {
      const msgs = await client.getMessages(norm.inputEntity, { limit: MAX_SAMPLE_MESSAGES });
      const timestamps = msgs
        .map((m) => Number((m as { date?: number })?.date || 0))
        .filter((ts) => ts > 0)
        .sort((a, b) => a - b);
      if (timestamps.length >= 2) {
        const spanDays = Math.max(0.1, (timestamps[timestamps.length - 1] - timestamps[0]) / 86400);
        const rate = (timestamps.length - 1) / spanDays;
        if (Number.isFinite(rate) && rate > 0) {
          postsPerDayById.set(cand.id, Math.min(500, rate));
        }
      }
      if (i + 1 < sampleCandidates.length) {
        await new Promise((r) => setTimeout(r, 150));
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const waitMatch = msg.match(/FLOOD_WAIT_(\d+)/i);
      if (waitMatch) {
        const waitSec = Number(waitMatch[1]);
        if (waitSec > 5) break;
        await new Promise((r) => setTimeout(r, waitSec * 1000));
      }
    }
  }

  if (postsPerDayById.size === 0) {
    return initial;
  }

  return auditDialogsList(allRaw, {
    nowSec,
    filter,
    sortBy,
    includeArchived,
    unmutedOnly,
    minUnread,
    limit,
    savedChannelIds,
    postsPerDayById,
  });
}

export async function setPeersFolderId(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{
  ok: true;
  dry_run?: boolean;
  folder_id: number;
  updated: number;
  peers: Array<{ peer: string; title: string }>;
}> {
  const peerQueries = parsePeerQueriesFromParams(params);
  if (peerQueries.length === 0) {
    throw new CliExitError('Specify at least one valid "peer" or non-empty "peers" array.', 2);
  }
  const folderId = Number(params.folder_id ?? 1);
  if (!Number.isInteger(folderId) || folderId < 0 || folderId > 255) {
    throw new CliExitError('folder_id must be an integer between 0 and 255 (0=unarchive, 1=archive).', 2);
  }

  const account = typeof params.account === 'string' ? params.account : undefined;
  const results: Array<{ peer: string; title: string }> = [];
  const folderPeers: Api.InputFolderPeer[] = [];
  let clientRef: TelegramClient | null = null;

  for (const query of peerQueries) {
    const target = await resolvePeerRecord(query, pool, { account });
    clientRef = target.client;
    results.push({ peer: target.peer, title: target.title });
    folderPeers.push(
      new Api.InputFolderPeer({
        peer: target.inputPeer as Api.TypeInputPeer,
        folderId,
      })
    );
  }

  if (!dryRun && clientRef && folderPeers.length > 0) {
    await clientRef.invoke(new Api.folders.EditPeerFolders({ folderPeers }));
  }

  return {
    ok: true,
    ...(dryRun ? { dry_run: true } : {}),
    folder_id: folderId,
    updated: dryRun ? 0 : results.length,
    peers: results,
  };
}

export function resolveArchiveFolderId(archive: unknown): 0 | 1 {
  return archive === false ? 0 : 1;
}

export async function archivePeersInAccount(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{
  ok: true;
  dry_run?: boolean;
  archived: boolean;
  folder_id: number;
  updated: number;
  peers: Array<{ peer: string; title: string }>;
}> {
  const folderId = resolveArchiveFolderId(params.archive);
  const archived = folderId === 1;
  const res = await setPeersFolderId(
    { ...params, folder_id: folderId },
    pool,
    dryRun
  );
  return {
    ...res,
    archived,
  };
}

export async function mutePeersInAccount(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{
  ok: true;
  dry_run?: boolean;
  action: 'mute' | 'unmute';
  mute_until: number;
  updated: number;
  peers: Array<{ peer: string; title: string }>;
}> {
  const peerQueries = parsePeerQueriesFromParams(params);
  if (peerQueries.length === 0) {
    throw new CliExitError('Specify at least one valid "peer", "chat", or non-empty "peers" array.', 2);
  }
  const unmute = Boolean(params.unmute);
  const muteUntil = unmute ? 0 : MUTE_FOREVER_UNTIL_SEC;
  const account = typeof params.account === 'string' ? params.account : undefined;

  const peers: Array<{ peer: string; title: string }> = [];
  for (const query of peerQueries) {
    const target = await resolvePeerRecord(query, pool, { account });
    peers.push({ peer: target.peer, title: target.title });
    if (!dryRun) {
      await target.client.invoke(
        new Api.account.UpdateNotifySettings({
          peer: new Api.InputNotifyPeer({ peer: target.inputPeer as Api.TypeInputPeer }),
          settings: new Api.InputPeerNotifySettings({
            muteUntil,
            silent: !unmute,
          }),
        })
      );
    }
  }

  return {
    ok: true,
    ...(dryRun ? { dry_run: true } : {}),
    action: unmute ? 'unmute' : 'mute',
    mute_until: muteUntil,
    updated: dryRun ? 0 : peers.length,
    peers,
  };
}
