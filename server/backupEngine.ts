import { messageFingerprint, messageRelayContentFingerprint } from './fingerprint.ts';
import fs from 'fs';
import path from 'path';
import { Api, TelegramClient, helpers } from 'telegram';
import { type AccountRecord, type RawChannelRecord, db } from './db.ts';
import type { RebrandRules } from '../src/types.ts';
import {
  type CompiledMessageFilter,
  matchesTelegramMessage,
} from '../src/core/filters.ts';
import { jobManager } from './jobManager.ts';
import { TEMP_FOLDER } from './paths.ts';
import {
  applyRebrandCaption,
  hasRebrandChanges,
  loadRebrandRules,
  resolveThumbnailPath,
  splitTelegramText,
} from './rebrand.ts';
import {
  accountDisplayName,
  createTelegramClient,
  discoverRolesForPair,
  ensureConnected,
  extractFloodSeconds,
  isChannelInvalidError,
  isFatalTelegramError,
  isTelegramPermissionError,
  resolveChannelForAccount,
} from './telegramClient.ts';
import { populateListChannelFromDestination } from './catalogEngine.ts';

const FLOOD_PAD_SEC = 3;
const FORWARD_BATCH_MIN = 5;
const FORWARD_BATCH_MAX = 50;
const FORWARD_GROW_AFTER = 100;
const UPLOAD_FAILOVER_AFTER_FLOODS = 3;
const UPLOAD_FAILOVER_WINDOW_MS = 120_000;
const UPLOAD_FAILOVER_REST_MS = 180_000;
const MAX_UPLOAD_BYTES = 2000 * 1024 * 1024;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export { messageFingerprint, messageRelayContentFingerprint };

function getMessageFileSize(msg: Api.Message): number {
  if (msg.document && msg.document instanceof Api.Document) {
    return Number(msg.document.size?.toString() || 0);
  }
  if (msg.photo && msg.photo instanceof Api.Photo && Array.isArray(msg.photo.sizes)) {
    let best = 0;
    for (const s of msg.photo.sizes) {
      if ('size' in s && typeof s.size === 'number' && s.size > best) {
        best = s.size;
      } else if ('sizes' in s && Array.isArray(s.sizes) && s.sizes.length > 0) {
        const last = s.sizes[s.sizes.length - 1];
        if (typeof last === 'number' && last > best) best = last;
      } else if ('bytes' in s && s.bytes && typeof (s.bytes as Buffer).length === 'number') {
        const len = (s.bytes as Buffer).length;
        if (len > best) best = len;
      }
    }
    return best;
  }
  return 0;
}

export function sanitizeTelegramFileName(rawName: string, fallbackBase: string, fallbackExt = 'bin'): string {
  const leaf = String(rawName || '')
    .split(/[\\/]+/)
    .filter((segment) => segment && segment !== '.' && segment !== '..')
    .pop() || '';
  const cleaned = leaf
    .replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_')
    .replace(/\.{2,}/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');

  if (!cleaned || cleaned === '.' || cleaned === '..' || WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    return `${fallbackBase}.${fallbackExt}`;
  }

  const ext = path.extname(cleaned);
  const safeExt = ext && ext.length <= 20 ? ext : `.${fallbackExt}`;
  let base = ext ? cleaned.slice(0, -ext.length) : cleaned;
  base = base.replace(/^[.\s]+|[.\s]+$/g, '') || fallbackBase;
  if (WINDOWS_RESERVED_NAME_RE.test(base)) {
    base = `_${base}`;
  }

  const maxBaseBytes = Math.max(32, 180 - Buffer.byteLength(safeExt, 'utf8'));
  while (Buffer.byteLength(base, 'utf8') > maxBaseBytes && base.length > 1) {
    base = base.slice(0, -1);
  }
  return `${base}${safeExt}`;
}

export function getMessageFileName(msg: Api.Message): string {
  const fallbackBase = `msg_${msg.id}`;
  if (msg.document && msg.document instanceof Api.Document) {
    const ext = (msg.document.mimeType?.split('/')[1]?.split(';')[0] || 'bin').replace(/[^a-zA-Z0-9_-]/g, '') || 'bin';
    for (const attr of msg.document.attributes || []) {
      if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
        return sanitizeTelegramFileName(attr.fileName, fallbackBase, ext);
      }
    }
    return `${fallbackBase}.${ext}`;
  }
  if (msg.photo) return `${fallbackBase}.jpg`;
  return `${fallbackBase}.bin`;
}

function isVideoMessage(msg: Api.Message): boolean {
  if (!(msg.document instanceof Api.Document)) return false;
  if (msg.document.mimeType?.startsWith('video/')) return true;
  return (msg.document.attributes || []).some((a) => a instanceof Api.DocumentAttributeVideo);
}

function extractMediaUploadOptions(msg: Api.Message): {
  attributes: Api.TypeDocumentAttribute[] | undefined;
  forceDocument: boolean;
  voiceNote: boolean;
  videoNote: boolean;
  supportsStreaming: boolean;
} {
  if (!(msg.document instanceof Api.Document)) {
    return {
      attributes: undefined,
      forceDocument: false,
      voiceNote: false,
      videoNote: false,
      supportsStreaming: false,
    };
  }
  const attrs = [...(msg.document.attributes || [])];
  const isVideo = isVideoMessage(msg);
  const isAudio = attrs.some((a) => a instanceof Api.DocumentAttributeAudio);
  const isVoice = attrs.some(
    (a) => a instanceof Api.DocumentAttributeAudio && Boolean((a as { voice?: boolean }).voice)
  );
  const isVideoNote = attrs.some(
    (a) => a instanceof Api.DocumentAttributeVideo && Boolean((a as { roundMessage?: boolean }).roundMessage)
  );
  const isAnimated = attrs.some((a) => a instanceof Api.DocumentAttributeAnimated);
  const isSticker = attrs.some((a) => a instanceof Api.DocumentAttributeSticker);
  const forceDocument = !isVideo && !isAudio && !isVoice && !isVideoNote && !isAnimated && !isSticker;

  return {
    attributes: attrs,
    forceDocument,
    voiceNote: isVoice,
    videoNote: isVideoNote,
    supportsStreaming: isVideo && !isVideoNote,
  };
}

function isDownloadableFileMedia(media: Api.TypeMessageMedia | undefined): boolean {
  if (!media) return false;
  return media instanceof Api.MessageMediaPhoto || media instanceof Api.MessageMediaDocument;
}

async function findExistingDestinationCopy(
  client: TelegramClient,
  destPeer: Api.InputPeerChannel,
  sourceMsg: Api.Message,
  sourceId: number,
  destId: number
): Promise<Api.Message | null> {
  const row = db.getTransferRow(sourceId, destId, sourceMsg.id);
  // Only run destination preflight reconciliation when a previous attempt
  // exists for this message (e.g., uncertain recovery or retry_pending).
  if (!row) {
    return null;
  }

  const rules = loadRebrandRules();
  const isMedia = isDownloadableFileMedia(sourceMsg.media);
  const expectedFps = new Set<string>([messageFingerprint(sourceMsg)]);
  const expectedContentFps = new Set<string>([messageRelayContentFingerprint(sourceMsg)]);

  if (row.dest_fingerprint) {
    expectedFps.add(row.dest_fingerprint);
    expectedContentFps.add(row.dest_fingerprint);
  }
  if (rules.enabled) {
    const rewritten = applyRebrandCaption(sourceMsg.message || '', rules, false, isMedia ? 1024 : 4096);
    expectedFps.add(messageFingerprint(sourceMsg, rewritten));
    expectedContentFps.add(messageRelayContentFingerprint(sourceMsg, rewritten));
  }

  const matchesCandidate = (cand: Api.Message): boolean => {
    if (expectedFps.has(messageFingerprint(cand))) return true;
    const contentFp = messageRelayContentFingerprint(cand);
    return expectedContentFps.has(contentFp);
  };

  if (row.dest_msg_id) {
    try {
      const direct = await client.getMessages(destPeer, { ids: [row.dest_msg_id] });
      const candidate = direct[0];
      if (candidate instanceof Api.Message && matchesCandidate(candidate)) {
        return candidate;
      }
    } catch {
      // fall through
    }
  }

  // Only deduplicate media posts by fingerprint to avoid false positives on repeated plain text
  if (!isMedia) {
    return null;
  }

  try {
    const recent = await client.getMessages(destPeer, { limit: 30 });
    const claimed = db.getClaimedDestMsgIds(sourceId, destId, sourceMsg.id);
    for (const cand of recent) {
      if (!(cand instanceof Api.Message)) continue;
      if (claimed.has(cand.id)) continue;
      if (matchesCandidate(cand)) {
        return cand;
      }
    }
  } catch {
    // ignore preflight read failure
  }
  return null;
}

interface UploadRoute {
  account: AccountRecord;
  client: TelegramClient;
  peer: Api.InputPeerChannel;
  label: string;
  floodTimes: number[];
  cooldownUntil: number;
}

class ForwardTuner {
  batchSize = 25;
  delayMinMs = 900;
  delayMaxMs = 1800;
  successStreak = 0;

  onSuccess(count: number) {
    this.successStreak += count;
    if (this.successStreak >= FORWARD_GROW_AFTER) {
      this.successStreak = 0;
      this.batchSize = Math.min(FORWARD_BATCH_MAX, this.batchSize + 5);
      this.delayMinMs = Math.max(600, Math.round(this.delayMinMs * 0.94));
      this.delayMaxMs = Math.max(this.delayMinMs + 200, Math.round(this.delayMaxMs * 0.94));
      jobManager.log('info', `Adaptive pacing increased batch size to ${this.batchSize}.`);
    }
  }

  onFlood() {
    this.successStreak = 0;
    this.batchSize = Math.max(FORWARD_BATCH_MIN, Math.floor(this.batchSize / 2));
    this.delayMinMs = Math.min(4000, Math.round(this.delayMinMs * 1.5));
    this.delayMaxMs = Math.min(5000, Math.max(this.delayMinMs + 500, Math.round(this.delayMaxMs * 1.5)));
    jobManager.log('warn', `FloodWait encountered — throttled batch size to ${this.batchSize}.`);
  }

  nextDelayMs(): number {
    return this.delayMinMs + Math.random() * (this.delayMaxMs - this.delayMinMs);
  }
}

export interface BackupDryRunReport {
  source_id: string;
  dest_id: string;
  source_title: string;
  dest_title: string;
  mode: 'adaptive_native_forward' | 'whole_channel_relay';
  restricted_channel: boolean;
  range: { start: number; end: number } | null;
  resume_from_id: number;
  already_done: number;
  normal_pending: number;
  protected_pending: number;
  total_pending: number;
}

export type BackupProgressPhase =
  | 'downloading'
  | 'rebranding'
  | 'uploading'
  | 'waiting'
  | 'paused';

export type BackupProgressEvent =
  | {
      type: 'plan';
      mode: 'relay' | 'forward';
      total: number;
      sourceTitle: string;
      destTitle: string;
      range?: { start: number; end: number } | null;
      firstId?: number;
      lastId?: number;
    }
  | {
      type: 'phase';
      msgId: number;
      index: number;
      total: number;
      phase: BackupProgressPhase;
      fileName: string;
      bytesDone?: number;
      bytesTotal?: number;
      speedBytesPerSec?: number;
      waitLabel?: string;
      waitRemainingSec?: number;
    }
  | {
      type: 'failover';
      from: string;
      to: string;
      reason: string;
    }
  | {
      type: 'item_done';
      status: 'saved' | 'skipped' | 'failed';
      msgId: number;
      index: number;
      total: number;
      remaining: number;
      fileName: string;
      bytes: number;
      dlMs: number;
      ulMs: number;
      waitMs: number;
      reason?: string;
    }
  | {
      type: 'log';
      level: 'info' | 'warn' | 'error' | 'success';
      message: string;
    };

export interface BackupRunStats {
  saved: number;
  forwarded: number;
  relayed: number;
  skipped: number;
  failed: number;
  totalBytes: number;
  elapsedMs: number;
  mode: 'relay' | 'forward';
  aborted: boolean;
}

export async function runBackupJob(params: {
  sourceId: number;
  destId: number;
  signal: AbortSignal;
  sourceChannel?: RawChannelRecord;
  destChannel?: RawChannelRecord;
  range?: { start: number; end: number };
  relayOnly?: boolean;
  rebrandOverride?: boolean;
  coverPathOverride?: string;
  syncList?: boolean;
  dryRun?: boolean;
  topicId?: number;
  filter?: CompiledMessageFilter;
  sharedPool?: Map<string, TelegramClient>;
  prediscoveredRoles?: Awaited<ReturnType<typeof discoverRolesForPair>>;
  skipHeadCount?: boolean;
  onDryRunReport?: (report: BackupDryRunReport) => void;
  onProgress?: (event: BackupProgressEvent) => void;
  onStats?: (stats: BackupRunStats) => void;
  captionTransform?: (
    caption: string,
    msg: Api.Message,
    hasMedia: boolean
  ) => Promise<string> | string;
  filenameTransform?: (
    fileName: string,
    caption: string,
    msg: Api.Message
  ) => Promise<string> | string;
}): Promise<string> {
  const { sourceId, destId, signal, range, filter, topicId } = params;
  const runStartedAt = Date.now();
  const emitProgress = (ev: BackupProgressEvent) => {
    try {
      params.onProgress?.(ev);
    } catch {
      // Never let progress UI errors interrupt transfers
    }
  };
  let runForwarded = 0;
  let runRelayed = 0;
  let runSkipped = 0;
  let runFailed = 0;
  let runTotalBytes = 0;
  let runTotalExpected = 0;
  let runDoneIndex = 0;
  const logEvent = (level: 'info' | 'warn' | 'error' | 'success', message: string) => {
    jobManager.log(level, message);
    if (params.onProgress) {
      emitProgress({ type: 'log', level, message });
    }
  };
  const sleepWithCountdown = async (
    ms: number,
    msgId: number,
    index: number,
    fileName: string,
    label: string,
    phase: 'waiting' | 'paused'
  ): Promise<number> => {
    if (ms <= 0) return 0;
    const started = Date.now();
    const targetEnd = started + ms;
    const emitTick = () => {
      const remSec = Math.max(0, Math.ceil((targetEnd - Date.now()) / 1000));
      emitProgress({
        type: 'phase',
        msgId,
        index,
        total: runTotalExpected,
        phase,
        fileName,
        waitLabel: label,
        waitRemainingSec: remSec,
      });
    };
    emitTick();
    let timer: ReturnType<typeof setInterval> | null = null;
    if (phase === 'paused' || ms >= 1500) {
      timer = setInterval(emitTick, 1000);
      if (typeof timer.unref === 'function') timer.unref();
    }
    try {
      await jobManager.sleepWithAbort(ms, signal, phase === 'paused' ? label : undefined);
    } finally {
      if (timer) clearInterval(timer);
    }
    return Math.max(0, Date.now() - started);
  };
  const fetchSmallRangeMessages = async (
    client: TelegramClient,
    peer: Api.InputPeerChannel
  ): Promise<Api.Message[] | null> => {
    if (!range || range.end < range.start || range.end - range.start > 50) return null;
    const ids: number[] = [];
    for (let id = range.start; id <= range.end; id++) ids.push(id);
    const fetched = await client.getMessages(peer, { ids });
    const list: Api.Message[] = [];
    for (const m of fetched || []) {
      if (m instanceof Api.Message && m.id >= range.start && m.id <= range.end) {
        list.push(m);
      }
    }
    list.sort((a, b) => a.id - b.id);
    return list;
  };
  const hasActiveFilter = Boolean(filter?.isActive);
  const topicReplyHeader = topicId
    ? new Api.InputReplyToMessage({ replyToMsgId: topicId, topMsgId: topicId })
    : undefined;
  const sourceChan = params.sourceChannel || db.getChannel(sourceId, 'source');
  const destChan = params.destChannel || db.getChannel(destId, 'destination');
  if (!sourceChan || !destChan) {
    throw new Error('Selected source or destination channel was not found.');
  }

  const getEffectiveRebrandRules = (): RebrandRules => {
    const base = loadRebrandRules();
    return {
      ...base,
      enabled: params.rebrandOverride !== undefined ? params.rebrandOverride : base.enabled,
      thumbnail_mode:
        params.coverPathOverride && base.thumbnail_mode === 0 ? 1 : base.thumbnail_mode,
    };
  };

  const getEffectiveThumbPath = (rules: RebrandRules): string | null => {
    if (params.coverPathOverride) {
      const resolved = path.resolve(params.coverPathOverride);
      return fs.existsSync(resolved) && fs.statSync(resolved).isFile() ? resolved : null;
    }
    return resolveThumbnailPath(rules);
  };

  if (!params.dryRun && db.hasUncertain(sourceId, destId)) {
    jobManager.markPausedUncertain(
      'This channel pair has unresolved uncertain transfers. Resolve them via `mirrorgram backup audit` before resuming.'
    );
    return 'Paused due to unresolved uncertain transfers.';
  }

  jobManager.update({
    phase: 'Role Discovery',
    action: `Verifying account permissions for ${sourceChan.title} → ${destChan.title}...`,
  }, true);

  const roles = params.prediscoveredRoles ?? (await discoverRolesForPair(sourceChan, destChan, params.sharedPool));
  const { forwarder, downloader, uploader, standbyUploader, restrictedChannel } = roles;
  if (!downloader) {
    throw new Error('No connected account can read the source channel.');
  }

  const forceRelay =
    Boolean(params.relayOnly) ||
    restrictedChannel ||
    !forwarder ||
    Boolean(params.captionTransform) ||
    Boolean(params.filenameTransform);
  const relayPossible = Boolean(downloader && uploader);
  if (forceRelay && !relayPossible) {
    throw new Error(
      'This source requires relay mode (copy-protected or separate posting account), but no account can post to the destination.'
    );
  }

  const jobTempDir = path.join(
    TEMP_FOLDER,
    `backup_${sourceId}_${destId}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  );
  fs.mkdirSync(jobTempDir, { recursive: true });

  const pool = params.sharedPool ?? new Map<string, TelegramClient>();
  const getClient = async (acc: AccountRecord): Promise<TelegramClient> => {
    let client = pool.get(acc.phone);
    if (!client) {
      client = createTelegramClient(acc);
      pool.set(acc.phone, client);
    }
    await ensureConnected(client);
    return client;
  };

  try {
    const dlClient = await getClient(downloader);
    const { peer: sDlPeer } = await resolveChannelForAccount(dlClient, downloader, sourceChan);

    // Prepare upload routes with adaptive failover
    const uploadRoutes: UploadRoute[] = [];
    if (uploader) {
      const ulClient = await getClient(uploader);
      const { peer: dUlPeer } = await resolveChannelForAccount(ulClient, uploader, destChan);
      uploadRoutes.push({
        account: uploader,
        client: ulClient,
        peer: dUlPeer,
        label: accountDisplayName(uploader),
        floodTimes: [],
        cooldownUntil: 0,
      });
    }
    if (standbyUploader && (!uploader || standbyUploader.phone !== uploader.phone)) {
      try {
        const sbClient = await getClient(standbyUploader);
        const { peer: dSbPeer } = await resolveChannelForAccount(sbClient, standbyUploader, destChan);
        uploadRoutes.push({
          account: standbyUploader,
          client: sbClient,
          peer: dSbPeer,
          label: `${accountDisplayName(standbyUploader)} (Standby)`,
          floodTimes: [],
          cooldownUntil: 0,
        });
        logEvent('info', `Adaptive upload failover armed with standby: ${accountDisplayName(standbyUploader)}`);
      } catch {
        // standby optional
      }
    }

    const { done: processedSet, cursor: initialCursor } = db.loadProgress(sourceId, destId);
    let resumeOffset = range ? Math.max(0, range.start - 1) : initialCursor;
    let totalMessages: number | null = null;
    if (!params.skipHeadCount) {
      try {
        const head = await dlClient.getMessages(sDlPeer, { limit: 1 });
        if (head && typeof (head as unknown as { total?: number }).total === 'number') {
          totalMessages = (head as unknown as { total: number }).total;
        }
      } catch {
        // ignore total estimation
      }
    }

    if (params.dryRun) {
      let normalPending = 0;
      let protectedPending = 0;
      for await (const msg of dlClient.iterMessages(sDlPeer, { offsetId: resumeOffset, reverse: true })) {
        if (signal.aborted) break;
        if (!(msg instanceof Api.Message)) continue;
        if (range && msg.id < range.start) continue;
        if (range && msg.id > range.end) break;
        if (processedSet.has(msg.id)) continue;
        if (filter && !matchesTelegramMessage(msg, filter)) continue;
        if (forceRelay || Boolean(msg.noforwards)) {
          protectedPending++;
        } else {
          normalPending++;
        }
      }
      const report: BackupDryRunReport = {
        source_id: String(sourceId),
        dest_id: String(destId),
        source_title: sourceChan.title,
        dest_title: destChan.title,
        mode: forceRelay ? 'whole_channel_relay' : 'adaptive_native_forward',
        restricted_channel: restrictedChannel,
        range: range ?? null,
        resume_from_id: resumeOffset,
        already_done: processedSet.size,
        normal_pending: normalPending,
        protected_pending: protectedPending,
        total_pending: normalPending + protectedPending,
      };
      params.onDryRunReport?.(report);
      return `Dry-run scan complete: ${report.total_pending} pending (${normalPending} normal, ${protectedPending} protected/relay).`;
    }

    const initialProtDone = db.countCompletedProtected(sourceId, destId);
    jobManager.update({
      overall_done: processedSet.size,
      overall_total: totalMessages,
      protected_done: initialProtDone,
      phase: forceRelay ? 'Whole-Channel Relay' : 'Adaptive Native Forwarding',
      action: `Resuming from message #${resumeOffset.toLocaleString()}...`,
    }, true);

    const refreshedRoutes = new Set<UploadRoute>();
    const disabledRoutes = new Set<UploadRoute>();
    const handleChannelInvalidRoute = async (failedRoute: UploadRoute, contextLabel: string): Promise<boolean> => {
      if (!refreshedRoutes.has(failedRoute)) {
        refreshedRoutes.add(failedRoute);
        try {
          const fresh = await resolveChannelForAccount(failedRoute.client, failedRoute.account, destChan, {
            forceRefresh: true,
          });
          failedRoute.peer = fresh.peer;
          jobManager.log('warn', `Refreshed destination channel access for ${failedRoute.label} after CHANNEL_INVALID (${contextLabel}). Retrying...`);
          return true;
        } catch {
          // Fall through to standby failover
        }
      }
      disabledRoutes.add(failedRoute);
      failedRoute.cooldownUntil = Date.now() + 30 * 60 * 1000;
      const hasBackup = uploadRoutes.some((r) => !disabledRoutes.has(r));
      if (hasBackup) {
        const nextRoute = uploadRoutes.find((r) => !disabledRoutes.has(r));
        const msg = `${failedRoute.label} hit CHANNEL_INVALID (${contextLabel}). Failing over to standby uploader.`;
        logEvent('warn', msg);
        if (nextRoute) {
          emitProgress({
            type: 'failover',
            from: failedRoute.label,
            to: nextRoute.label,
            reason: `CHANNEL_INVALID (${contextLabel})`,
          });
        }
        return true;
      }
      return false;
    };

    const chooseUploadRoute = async (): Promise<UploadRoute> => {
      if (uploadRoutes.length === 0) {
        throw new Error('No upload-capable account available for relay.');
      }
      while (!signal.aborted) {
        const now = Date.now();
        const ready = uploadRoutes.find((r) => !disabledRoutes.has(r) && r.cooldownUntil <= now);
        if (ready) return ready;
        const active = uploadRoutes.filter((r) => !disabledRoutes.has(r));
        if (active.length === 0) {
          throw new Error('All upload accounts failed channel validation (CHANNEL_INVALID).');
        }
        const earliest = Math.min(...active.map((r) => r.cooldownUntil));
        const waitMs = Math.max(500, earliest - now);
        await jobManager.sleepWithAbort(waitMs, signal, 'All upload accounts cooling down');
      }
      throw new Error('Job aborted');
    };

    const relaySpecialNonFileMedia = async (msg: Api.Message): Promise<boolean> => {
      const media = msg.media;
      if (!media || media instanceof Api.MessageMediaWebPage || isDownloadableFileMedia(media)) {
        return false;
      }

      if (media instanceof Api.MessageMediaContact) {
        const route = await chooseUploadRoute();
        await ensureConnected(route.client);
        const res = await route.client.invoke(
          new Api.messages.SendMedia({
            peer: route.peer,
            media: new Api.InputMediaContact({
              phoneNumber: media.phoneNumber || '',
              firstName: media.firstName || '',
              lastName: media.lastName || '',
              vcard: media.vcard || '',
            }),
            message: '',
            replyTo: topicReplyHeader,
            randomId: helpers.generateRandomLong(),
          })
        );
        const updates = (res as { updates?: unknown[] })?.updates || [];
        let destMsgId: number | null = null;
        for (const u of updates) {
          if (u instanceof Api.UpdateMessageID) destMsgId = u.id;
          const m = (u as { message?: unknown })?.message;
          if (m instanceof Api.Message) destMsgId = m.id;
        }
        db.upsertTransferRecord({
          source_id: sourceId,
          dest_id: destId,
          msg_id: msg.id,
          status: 'completed',
          detail: 'relay_contact',
          dest_msg_id: destMsgId,
          method: 'relay',
          account_phone: route.account.phone,
          source_fingerprint: messageFingerprint(msg),
          verified: destMsgId !== null,
        });
        processedSet.add(msg.id);
        jobManager.update({
          overall_done: processedSet.size,
          relayed_count: jobManager.getState().relayed_count + 1,
          protected_done: jobManager.getState().protected_done + 1,
        });
        return true;
      }

      if (media instanceof Api.MessageMediaGeo && media.geo instanceof Api.GeoPoint) {
        const route = await chooseUploadRoute();
        await ensureConnected(route.client);
        const res = await route.client.invoke(
          new Api.messages.SendMedia({
            peer: route.peer,
            media: new Api.InputMediaGeoPoint({
              geoPoint: new Api.InputGeoPoint({
                lat: media.geo.lat,
                long: media.geo.long,
                accuracyRadius: media.geo.accuracyRadius,
              }),
            }),
            message: '',
            replyTo: topicReplyHeader,
            randomId: helpers.generateRandomLong(),
          })
        );
        const updates = (res as { updates?: unknown[] })?.updates || [];
        let destMsgId: number | null = null;
        for (const u of updates) {
          if (u instanceof Api.UpdateMessageID) destMsgId = u.id;
          const m = (u as { message?: unknown })?.message;
          if (m instanceof Api.Message) destMsgId = m.id;
        }
        db.upsertTransferRecord({
          source_id: sourceId,
          dest_id: destId,
          msg_id: msg.id,
          status: 'completed',
          detail: 'relay_geo',
          dest_msg_id: destMsgId,
          method: 'relay',
          account_phone: route.account.phone,
          source_fingerprint: messageFingerprint(msg),
          verified: destMsgId !== null,
        });
        processedSet.add(msg.id);
        jobManager.update({
          overall_done: processedSet.size,
          relayed_count: jobManager.getState().relayed_count + 1,
          protected_done: jobManager.getState().protected_done + 1,
        });
        return true;
      }

      if (media instanceof Api.MessageMediaVenue && media.geo instanceof Api.GeoPoint) {
        const route = await chooseUploadRoute();
        await ensureConnected(route.client);
        const res = await route.client.invoke(
          new Api.messages.SendMedia({
            peer: route.peer,
            media: new Api.InputMediaVenue({
              geoPoint: new Api.InputGeoPoint({
                lat: media.geo.lat,
                long: media.geo.long,
                accuracyRadius: media.geo.accuracyRadius,
              }),
              title: media.title || '',
              address: media.address || '',
              provider: media.provider || '',
              venueId: media.venueId || '',
              venueType: media.venueType || '',
            }),
            message: '',
            replyTo: topicReplyHeader,
            randomId: helpers.generateRandomLong(),
          })
        );
        const updates = (res as { updates?: unknown[] })?.updates || [];
        let destMsgId: number | null = null;
        for (const u of updates) {
          if (u instanceof Api.UpdateMessageID) destMsgId = u.id;
          const m = (u as { message?: unknown })?.message;
          if (m instanceof Api.Message) destMsgId = m.id;
        }
        db.upsertTransferRecord({
          source_id: sourceId,
          dest_id: destId,
          msg_id: msg.id,
          status: 'completed',
          detail: 'relay_venue',
          dest_msg_id: destMsgId,
          method: 'relay',
          account_phone: route.account.phone,
          source_fingerprint: messageFingerprint(msg),
          verified: destMsgId !== null,
        });
        processedSet.add(msg.id);
        jobManager.update({
          overall_done: processedSet.size,
          relayed_count: jobManager.getState().relayed_count + 1,
          protected_done: jobManager.getState().protected_done + 1,
        });
        return true;
      }

      const mediaClass = (media as { className?: string }).className || 'UnsupportedMedia';
      db.upsertTransferRecord({
        source_id: sourceId,
        dest_id: destId,
        msg_id: msg.id,
        status: 'skipped_unsupported_media',
        detail: `Non-file interactive media (${mediaClass}) cannot be cloned in relay mode`,
      });
      processedSet.add(msg.id);
      jobManager.update({
        overall_done: processedSet.size,
        skipped_count: jobManager.getState().skipped_count + 1,
      });
      jobManager.log('warn', `Skipped Msg #${msg.id} (${mediaClass}) — interactive media cannot be relayed.`);
      return true;
    };

    const relaySingleMessage = async (msg: Api.Message): Promise<void> => {
      if (signal.aborted) throw new Error('Job aborted');
      const itemIndex = runDoneIndex + 1;
      const itemLabel = isDownloadableFileMedia(msg.media) ? getMessageFileName(msg) : `msg_${msg.id}`;
      let itemDlMs = 0;
      let itemUlMs = 0;
      let itemWaitMs = 0;
      let itemBytes = getMessageFileSize(msg);
      const recordItemDone = (
        status: 'saved' | 'skipped' | 'failed',
        fileName: string,
        bytes: number,
        reason?: string
      ) => {
        runDoneIndex++;
        if (status === 'saved') {
          runRelayed++;
          runTotalBytes += Math.max(0, bytes);
        } else if (status === 'skipped') {
          runSkipped++;
        } else {
          runFailed++;
        }
        const remaining = runTotalExpected > 0 ? Math.max(0, runTotalExpected - runDoneIndex) : 0;
        emitProgress({
          type: 'item_done',
          status,
          msgId: msg.id,
          index: runDoneIndex,
          total: runTotalExpected,
          remaining,
          fileName,
          bytes: Math.max(0, bytes),
          dlMs: itemDlMs,
          ulMs: itemUlMs,
          waitMs: itemWaitMs,
          reason,
        });
      };

      if ((msg as unknown as { className?: string }).className === 'MessageService') {
        db.upsertTransferRecord({
          source_id: sourceId,
          dest_id: destId,
          msg_id: msg.id,
          status: 'skipped_service',
          detail: 'Telegram service message',
        });
        processedSet.add(msg.id);
        jobManager.update({
          overall_done: processedSet.size,
          skipped_count: jobManager.getState().skipped_count + 1,
        });
        recordItemDone('skipped', itemLabel, 0, 'service message');
        return;
      }

      if (await relaySpecialNonFileMedia(msg)) {
        recordItemDone('saved', itemLabel, 0);
        return;
      }

      let route = await chooseUploadRoute();

      // Destination preflight check before downloading (only when a prior transfer record exists)
      const existing = await findExistingDestinationCopy(route.client, route.peer, msg, sourceId, destId);
      if (existing) {
        db.upsertTransferRecord({
          source_id: sourceId,
          dest_id: destId,
          msg_id: msg.id,
          status: 'completed',
          detail: 'Destination preflight found existing copy; skipped duplicate upload.',
          dest_msg_id: existing.id,
          method: 'destination_preflight_existing_copy',
          account_phone: route.account.phone,
          source_fingerprint: messageFingerprint(msg),
          dest_fingerprint: messageFingerprint(existing),
          verified: true,
        });
        processedSet.add(msg.id);
        jobManager.update({
          overall_done: processedSet.size,
          protected_done: jobManager.getState().protected_done + 1,
        });
        logEvent('info', `Msg #${msg.id} already exists at destination (#${existing.id}); reconciled.`);
        recordItemDone('skipped', itemLabel, 0, 'already exists');
        return;
      }

      const rules = getEffectiveRebrandRules();
      const rawText = msg.message || '';
      const hasDownloadableMedia = isDownloadableFileMedia(msg.media);
      let caption = rules.enabled
        ? applyRebrandCaption(
            rawText,
            rules,
            false,
            hasDownloadableMedia ? 1024 : 100_000
          )
        : rawText;
      if (params.captionTransform && caption.trim()) {
        try {
          caption = await params.captionTransform(caption, msg, hasDownloadableMedia);
          if (rules.enabled) {
            caption = applyRebrandCaption(
              caption,
              rules,
              false,
              hasDownloadableMedia ? 1024 : 100_000
            );
          }
        } catch (tfErr) {
          jobManager.log(
            'warn',
            `Caption transform failed on Msg #${msg.id} (keeping untranslated text): ${
              tfErr instanceof Error ? tfErr.message : String(tfErr)
            }`
          );
        }
      }
      const preserveOriginalEntities =
        caption === rawText && Array.isArray(msg.entities) && msg.entities.length > 0;

      if (!hasDownloadableMedia) {
        if (!caption.trim()) {
          db.upsertTransferRecord({
            source_id: sourceId,
            dest_id: destId,
            msg_id: msg.id,
            status: 'skipped_empty',
            detail: 'Empty text message',
          });
          processedSet.add(msg.id);
          jobManager.update({
            overall_done: processedSet.size,
            skipped_count: jobManager.getState().skipped_count + 1,
          });
          recordItemDone('skipped', itemLabel, 0, 'empty text');
          return;
        }

        const chunks = splitTelegramText(caption, 4096);
        const sentMessages: Api.Message[] = [];
        let chunkIndex = 0;
        let textAttempts = 0;

        while (chunkIndex < chunks.length && !signal.aborted) {
          route = await chooseUploadRoute();
          try {
            await ensureConnected(route.client);
            const entitiesForChunk =
              chunks.length === 1 && preserveOriginalEntities ? msg.entities : [];
            const sent = await route.client.sendMessage(route.peer, {
              message: chunks[chunkIndex],
              formattingEntities: entitiesForChunk,
              linkPreview: msg.media instanceof Api.MessageMediaWebPage,
              replyTo: topicId,
            });
            sentMessages.push(sent);
            chunkIndex++;
            textAttempts = 0;
          } catch (txErr) {
            if (signal.aborted) break;
            const waitSec = extractFloodSeconds(txErr);
            if (waitSec) {
              const now = Date.now();
              route.floodTimes = route.floodTimes.filter((t) => t >= now - UPLOAD_FAILOVER_WINDOW_MS);
              route.floodTimes.push(now);
              jobManager.update({
                flood_count: jobManager.getState().flood_count + 1,
                flood_seconds_total: jobManager.getState().flood_seconds_total + waitSec + FLOOD_PAD_SEC,
              });
              if (uploadRoutes.length > 1 && route.floodTimes.length >= UPLOAD_FAILOVER_AFTER_FLOODS) {
                const restMs = Math.max(UPLOAD_FAILOVER_REST_MS, (waitSec + FLOOD_PAD_SEC) * 1000);
                route.cooldownUntil = now + restMs;
                continue;
              }
              await jobManager.sleepWithAbort((waitSec + FLOOD_PAD_SEC) * 1000, signal, `Send FloodWait (${waitSec}s)`);
              continue;
            }
            if (isChannelInvalidError(txErr)) {
              const recovered = await handleChannelInvalidRoute(route, `text relay Msg #${msg.id}`);
              if (recovered) continue;
            }
            textAttempts++;
            if (isFatalTelegramError(txErr) || isTelegramPermissionError(txErr) || textAttempts >= 5) {
              db.upsertTransferRecord({
                source_id: sourceId,
                dest_id: destId,
                msg_id: msg.id,
                status: 'uncertain',
                detail: `Text relay failed after ${textAttempts} attempt(s) on part ${chunkIndex + 1}/${chunks.length}: ${txErr instanceof Error ? txErr.message : String(txErr)}`,
                method: 'relay',
                account_phone: route.account.phone,
                source_fingerprint: messageFingerprint(msg),
              });
              jobManager.markPausedUncertain(
                `Text relay of Msg #${msg.id} became uncertain. Review and resolve it with \`mirrorgram backup audit\`.`
              );
              return;
            }
            await jobManager.sleepWithAbort(Math.min(30_000, 3000 * textAttempts), signal, `Text retry ${textAttempts}/5`);
          }
        }

        if (chunkIndex === chunks.length) {
          const lastSent = sentMessages[sentMessages.length - 1] ?? null;
          db.upsertTransferRecord({
            source_id: sourceId,
            dest_id: destId,
            msg_id: msg.id,
            status: 'completed',
            detail: chunks.length > 1 ? `relay_text_${chunks.length}_parts` : 'relay_text',
            dest_msg_id: lastSent?.id ?? null,
            method: 'relay',
            account_phone: route.account.phone,
            source_fingerprint: messageFingerprint(msg),
            dest_fingerprint: lastSent ? messageFingerprint(lastSent) : null,
            verified: lastSent !== null,
          });
          processedSet.add(msg.id);
          jobManager.update({
            overall_done: processedSet.size,
            relayed_count: jobManager.getState().relayed_count + 1,
            protected_done: jobManager.getState().protected_done + 1,
          });
          recordItemDone('saved', `text_${msg.id}`, Buffer.byteLength(caption, 'utf8'));
        } else if (sentMessages.length > 0) {
          db.upsertTransferRecord({
            source_id: sourceId,
            dest_id: destId,
            msg_id: msg.id,
            status: 'uncertain',
            detail: `Text relay stopped after ${chunkIndex}/${chunks.length} part(s); reconcile before retrying.`,
            method: 'relay',
            account_phone: route.account.phone,
            source_fingerprint: messageFingerprint(msg),
          });
          jobManager.markPausedUncertain(
            `Text relay of Msg #${msg.id} stopped part-way through. Review it before retrying.`
          );
        }
        return;
      }

      const fileSize = getMessageFileSize(msg);
      if (fileSize > MAX_UPLOAD_BYTES) {
        db.upsertTransferRecord({
          source_id: sourceId,
          dest_id: destId,
          msg_id: msg.id,
          status: 'skipped_too_large',
          detail: `File size ${fileSize} bytes exceeds 2 GB ceiling`,
        });
        processedSet.add(msg.id);
        jobManager.update({
          overall_done: processedSet.size,
          skipped_count: jobManager.getState().skipped_count + 1,
        });
        return;
      }

      const origFileName = getMessageFileName(msg);
      let fileName = origFileName;
      if (params.filenameTransform && msg.document instanceof Api.Document && !isVideoMessage(msg)) {
        try {
          const suggested = await params.filenameTransform(origFileName, caption || rawText, msg);
          if (suggested && suggested.trim()) {
            const origExt = path.extname(origFileName).replace(/^\./, '') || 'bin';
            fileName = sanitizeTelegramFileName(suggested, `msg_${msg.id}`, origExt);
          }
        } catch (fnErr) {
          jobManager.log(
            'warn',
            `Filename transform failed on Msg #${msg.id}: ${
              fnErr instanceof Error ? fnErr.message : String(fnErr)
            }`
          );
        }
      }
      const workDir = path.join(jobTempDir, `${sourceId}_${msg.id}`);
      fs.mkdirSync(workDir, { recursive: true });
      const localPath = path.join(workDir, fileName);

      try {
        // 1. Download media with live speed telemetry
        const dlStarted = Date.now();
        let lastSampleAt = dlStarted;
        let lastSampleBytes = 0;
        let currentSpeed = 0;

        jobManager.update({
          action: `Downloading protected Msg #${msg.id} (${fileName})`,
          download_progress: {
            active: true,
            label: `Msg #${msg.id}`,
            file_name: fileName,
            bytes_done: 0,
            bytes_total: fileSize,
            speed_mib_s: 0,
            avg_speed_mib_s: 0,
          },
        });

        emitProgress({
          type: 'phase',
          msgId: msg.id,
          index: itemIndex,
          total: runTotalExpected,
          phase: 'downloading',
          fileName,
          bytesDone: 0,
          bytesTotal: fileSize,
          speedBytesPerSec: 0,
        });

        let downloaded = false;
        let dlAttempts = 0;
        while (!downloaded && !signal.aborted) {
          try {
            await ensureConnected(dlClient);
            if (fs.existsSync(localPath)) {
              fs.rmSync(localPath, { force: true });
            }
            await dlClient.downloadMedia(msg, {
              outputFile: localPath,
              progressCallback: (received, total) => {
                if (signal.aborted) {
                  throw new Error('Job aborted');
                }
                const now = Date.now();
                const doneBytes = Number(received.toString());
                const totalBytes = Number(total.toString()) || fileSize;
                if (now - lastSampleAt >= 120 || (totalBytes > 0 && doneBytes >= totalBytes)) {
                  const dt = Math.max(0.05, (now - lastSampleAt) / 1000);
                  currentSpeed = Math.max(0, doneBytes - lastSampleBytes) / dt / (1024 * 1024);
                  lastSampleAt = now;
                  lastSampleBytes = doneBytes;
                }
                const avgSpeed = doneBytes / Math.max(0.1, (now - dlStarted) / 1000) / (1024 * 1024);
                emitProgress({
                  type: 'phase',
                  msgId: msg.id,
                  index: itemIndex,
                  total: runTotalExpected,
                  phase: 'downloading',
                  fileName,
                  bytesDone: doneBytes,
                  bytesTotal: totalBytes,
                  speedBytesPerSec: currentSpeed * 1024 * 1024,
                });
                jobManager.update({
                  download_progress: {
                    active: true,
                    label: `Msg #${msg.id}`,
                    file_name: fileName,
                    bytes_done: doneBytes,
                    bytes_total: totalBytes,
                    speed_mib_s: Number(currentSpeed.toFixed(2)),
                    avg_speed_mib_s: Number(avgSpeed.toFixed(2)),
                  },
                });
              },
            });
            if (signal.aborted) {
              return;
            }
            if (!fs.existsSync(localPath) || fs.statSync(localPath).size === 0) {
              db.upsertTransferRecord({
                source_id: sourceId,
                dest_id: destId,
                msg_id: msg.id,
                status: 'skipped_no_file',
                detail: 'Telegram returned no downloadable media',
              });
              processedSet.add(msg.id);
              jobManager.update({
                overall_done: processedSet.size,
                skipped_count: jobManager.getState().skipped_count + 1,
                download_progress: null,
              });
              itemDlMs = Math.max(0, Date.now() - dlStarted);
              recordItemDone('skipped', fileName, 0, 'no downloadable media');
              return;
            }
            downloaded = true;
            itemDlMs = Math.max(0, Date.now() - dlStarted);
          } catch (dlErr) {
            if (signal.aborted) return;
            const waitSec = extractFloodSeconds(dlErr);
            if (waitSec) {
              jobManager.update({
                flood_count: jobManager.getState().flood_count + 1,
                flood_seconds_total: jobManager.getState().flood_seconds_total + waitSec + FLOOD_PAD_SEC,
              });
              logEvent('warn', `Download FloodWait ${waitSec}s on Msg #${msg.id}.`);
              itemWaitMs += await sleepWithCountdown(
                (waitSec + FLOOD_PAD_SEC) * 1000,
                msg.id,
                itemIndex,
                fileName,
                `FloodWait`,
                'paused'
              );
              continue;
            }
            dlAttempts++;
            if (isFatalTelegramError(dlErr) || isTelegramPermissionError(dlErr) || dlAttempts >= 5) {
              throw dlErr;
            }
            itemWaitMs += await sleepWithCountdown(
              Math.min(30_000, 3000 * dlAttempts),
              msg.id,
              itemIndex,
              fileName,
              `Download retry ${dlAttempts}/5`,
              'waiting'
            );
          }
        }
        jobManager.update({ download_progress: null });
        if (!downloaded || signal.aborted) {
          return;
        }

        // 2. Upload media with adaptive failover & optional custom video thumbnail
        const localSize = fs.statSync(localPath).size;
        itemBytes = localSize || fileSize;
        if (rules.enabled) {
          emitProgress({
            type: 'phase',
            msgId: msg.id,
            index: itemIndex,
            total: runTotalExpected,
            phase: 'rebranding',
            fileName,
            bytesDone: 0,
            bytesTotal: itemBytes,
          });
        }
        const thumbPath =
          (rules.enabled || Boolean(params.coverPathOverride)) &&
          (rules.thumbnail_mode === 1 || rules.thumbnail_mode === 2) &&
          isVideoMessage(msg)
            ? getEffectiveThumbPath(rules)
            : null;
        const mediaOpts = extractMediaUploadOptions(msg);
        if (fileName !== origFileName && Array.isArray(mediaOpts.attributes)) {
          mediaOpts.attributes = [
            ...mediaOpts.attributes.filter((a) => !(a instanceof Api.DocumentAttributeFilename)),
            new Api.DocumentAttributeFilename({ fileName }),
          ];
        }

        let uploaded = false;
        let ulAttempts = 0;

        while (!uploaded && !signal.aborted) {
          route = await chooseUploadRoute();
          const ulStarted = Date.now();
          let ulSampleAt = ulStarted;
          let ulSampleBytes = 0;
          let ulSpeed = 0;

          emitProgress({
            type: 'phase',
            msgId: msg.id,
            index: itemIndex,
            total: runTotalExpected,
            phase: 'uploading',
            fileName,
            bytesDone: 0,
            bytesTotal: localSize,
            speedBytesPerSec: 0,
          });

          jobManager.update({
            action: `Uploading Msg #${msg.id} via ${route.label}`,
            upload_progress: {
              active: true,
              label: `Msg #${msg.id} (${route.label})`,
              file_name: fileName,
              bytes_done: 0,
              bytes_total: localSize,
              speed_mib_s: 0,
              avg_speed_mib_s: 0,
            },
          });

          try {
            await ensureConnected(route.client);
            const sent = await route.client.sendFile(route.peer, {
              file: localPath,
              caption: caption || undefined,
              formattingEntities: preserveOriginalEntities ? msg.entities : [],
              thumb: thumbPath || undefined,
              attributes: mediaOpts.attributes,
              forceDocument: mediaOpts.forceDocument,
              voiceNote: mediaOpts.voiceNote,
              videoNote: mediaOpts.videoNote,
              supportsStreaming: mediaOpts.supportsStreaming,
              replyTo: topicId,
              progressCallback: (progress) => {
                const now = Date.now();
                const doneBytes = Math.round(progress * localSize);
                if (now - ulSampleAt >= 120 || progress >= 1) {
                  const dt = Math.max(0.05, (now - ulSampleAt) / 1000);
                  ulSpeed = Math.max(0, doneBytes - ulSampleBytes) / dt / (1024 * 1024);
                  ulSampleAt = now;
                  ulSampleBytes = doneBytes;
                }
                const avgSpeed = doneBytes / Math.max(0.1, (now - ulStarted) / 1000) / (1024 * 1024);
                emitProgress({
                  type: 'phase',
                  msgId: msg.id,
                  index: itemIndex,
                  total: runTotalExpected,
                  phase: 'uploading',
                  fileName,
                  bytesDone: doneBytes,
                  bytesTotal: localSize,
                  speedBytesPerSec: ulSpeed * 1024 * 1024,
                });
                jobManager.update({
                  upload_progress: {
                    active: true,
                    label: `Msg #${msg.id} (${route.label})`,
                    file_name: fileName,
                    bytes_done: doneBytes,
                    bytes_total: localSize,
                    speed_mib_s: Number(ulSpeed.toFixed(2)),
                    avg_speed_mib_s: Number(avgSpeed.toFixed(2)),
                  },
                });
              },
            });

            itemUlMs = Math.max(0, Date.now() - ulStarted);
            db.upsertTransferRecord({
              source_id: sourceId,
              dest_id: destId,
              msg_id: msg.id,
              status: 'completed',
              detail: 'relay_transfer',
              dest_msg_id: sent.id,
              method: 'relay',
              account_phone: route.account.phone,
              source_fingerprint: messageFingerprint(msg),
              dest_fingerprint: messageRelayContentFingerprint(sent),
              verified: true,
            });
            processedSet.add(msg.id);
            jobManager.update({
              overall_done: processedSet.size,
              relayed_count: jobManager.getState().relayed_count + 1,
              protected_done: jobManager.getState().protected_done + 1,
              wall_done: jobManager.getState().wall_active
                ? jobManager.getState().wall_done + 1
                : jobManager.getState().wall_done,
              upload_progress: null,
            });
            uploaded = true;
            const hasMore = runTotalExpected <= 0 || runDoneIndex + 1 < runTotalExpected;
            if (hasMore && !signal.aborted) {
              const paceMs = Math.round(800 + Math.random() * 700);
              itemWaitMs += await sleepWithCountdown(
                paceMs,
                msg.id,
                itemIndex,
                fileName,
                `Waiting ${(paceMs / 1000).toFixed(1)}s before next post...`,
                'waiting'
              );
            }
            recordItemDone('saved', fileName, itemBytes);
          } catch (ulErr) {
            if (signal.aborted) break;
            const waitSec = extractFloodSeconds(ulErr);
            if (waitSec) {
              const now = Date.now();
              route.floodTimes = route.floodTimes.filter((t) => t >= now - UPLOAD_FAILOVER_WINDOW_MS);
              route.floodTimes.push(now);
              jobManager.update({
                flood_count: jobManager.getState().flood_count + 1,
                flood_seconds_total: jobManager.getState().flood_seconds_total + waitSec + FLOOD_PAD_SEC,
              });

              if (uploadRoutes.length > 1 && route.floodTimes.length >= UPLOAD_FAILOVER_AFTER_FLOODS) {
                const restMs = Math.max(UPLOAD_FAILOVER_REST_MS, (waitSec + FLOOD_PAD_SEC) * 1000);
                route.cooldownUntil = now + restMs;
                const nextRoute = uploadRoutes.find((r) => !disabledRoutes.has(r) && r.cooldownUntil <= now);
                logEvent(
                  'warn',
                  `${route.label} hit ${route.floodTimes.length} upload FloodWaits in 2m. Resting for ${Math.round(restMs / 1000)}s and switching to standby uploader.`
                );
                if (nextRoute) {
                  emitProgress({
                    type: 'failover',
                    from: route.label,
                    to: nextRoute.label,
                    reason: `${route.floodTimes.length} upload FloodWaits`,
                  });
                }
                continue;
              }
              logEvent('warn', `Upload FloodWait ${waitSec}s on Msg #${msg.id}.`);
              itemWaitMs += await sleepWithCountdown(
                (waitSec + FLOOD_PAD_SEC) * 1000,
                msg.id,
                itemIndex,
                fileName,
                `FloodWait`,
                'paused'
              );
              continue;
            }
            if (isChannelInvalidError(ulErr)) {
              const recovered = await handleChannelInvalidRoute(route, `upload Msg #${msg.id}`);
              if (recovered) continue;
            }
            ulAttempts++;
            if (isFatalTelegramError(ulErr) || isTelegramPermissionError(ulErr) || ulAttempts >= 5) {
              db.upsertTransferRecord({
                source_id: sourceId,
                dest_id: destId,
                msg_id: msg.id,
                status: 'uncertain',
                detail: `Upload failed after ${ulAttempts} attempt(s): ${ulErr instanceof Error ? ulErr.message : String(ulErr)}`,
                method: 'relay',
                account_phone: route.account.phone,
                source_fingerprint: messageFingerprint(msg),
              });
              recordItemDone('failed', fileName, 0, ulErr instanceof Error ? ulErr.message : String(ulErr));
              jobManager.markPausedUncertain(
                `Upload of Msg #${msg.id} became uncertain. Review and resolve it with \`mirrorgram backup audit\`.`
              );
              return;
            }
            itemWaitMs += await sleepWithCountdown(
              Math.min(30_000, 3000 * ulAttempts),
              msg.id,
              itemIndex,
              fileName,
              `Upload retry ${ulAttempts}/5`,
              'waiting'
            );
          }
        }
      } finally {
        jobManager.update({ download_progress: null, upload_progress: null });
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    };

    // ---- MODE A: WHOLE-CHANNEL RELAY ----
    if (forceRelay) {
      logEvent('info', `Whole-channel relay active: ${accountDisplayName(downloader)} ↓ → ${accountDisplayName(uploader!)} ↑`);
      const directBatch = await fetchSmallRangeMessages(dlClient, sDlPeer);
      const pendingDirect = directBatch
        ? directBatch.filter((m) => {
            if (!(m instanceof Api.Message) || processedSet.has(m.id)) return false;
            if (range && (m.id < range.start || m.id > range.end)) return false;
            if (filter && !matchesTelegramMessage(m, filter)) return false;
            return true;
          })
        : null;
      runTotalExpected = pendingDirect
        ? pendingDirect.length
        : range
          ? Math.max(0, range.end - range.start + 1)
          : totalMessages ?? 0;
      emitProgress({
        type: 'plan',
        mode: 'relay',
        total: runTotalExpected,
        sourceTitle: sourceChan.title,
        destTitle: destChan.title,
        range: range ?? null,
        firstId: pendingDirect && pendingDirect.length > 0 ? pendingDirect[0].id : range?.start,
        lastId: pendingDirect && pendingDirect.length > 0 ? pendingDirect[pendingDirect.length - 1].id : range?.end,
      });
      const relayIter: AsyncIterable<Api.Message> | Api.Message[] =
        pendingDirect ?? dlClient.iterMessages(sDlPeer, { offsetId: resumeOffset, reverse: true });
      for await (const msg of relayIter) {
        if (signal.aborted) break;
        if (!(msg instanceof Api.Message) || processedSet.has(msg.id)) continue;
        if (range && msg.id < range.start) continue;
        if (range && msg.id > range.end) break;
        if (filter && !matchesTelegramMessage(msg, filter)) continue;
        await relaySingleMessage(msg);
        if (jobManager.getState().status === 'paused_uncertain') return 'Paused on uncertain transfer.';
        if (!signal.aborted && processedSet.has(msg.id)) {
          resumeOffset = Math.max(resumeOffset, msg.id);
          if (!range) {
            db.setCursor(sourceId, destId, resumeOffset);
            db.setCursorVerified(sourceId, destId, resumeOffset);
          }
        }
      }
    } else {
      // ---- MODE B: ADAPTIVE NATIVE FORWARDING + PROTECTED WALL RELAY ----
      const fwdClient = await getClient(forwarder!);
      const { peer: sFwdPeer } = await resolveChannelForAccount(fwdClient, forwarder!, sourceChan);
      const { peer: dFwdPeer } = await resolveChannelForAccount(fwdClient, forwarder!, destChan);
      const tuner = new ForwardTuner();
      const batch: Api.Message[] = [];
      let lastGroupId: string | null = null;

      const flushBatch = async () => {
        if (batch.length === 0) return;
        const items = batch.splice(0, batch.length);
        const ids = items.map((m) => m.id);
        const span = ids.length > 1 ? `#${ids[0]}–#${ids[ids.length - 1]}` : `#${ids[0]}`;
        jobManager.update({
          phase: 'Adaptive Native Forwarding',
          action: `Forwarding batch of ${ids.length} message(s) (${span})`,
        });

        let attempt = 0;
        const randomIds = ids.map(() => helpers.generateRandomLong());
        while (!signal.aborted) {
          try {
            await ensureConnected(fwdClient);
            const res = await fwdClient.invoke(
              new Api.messages.ForwardMessages({
                fromPeer: sFwdPeer,
                toPeer: dFwdPeer,
                id: ids,
                randomId: randomIds,
                dropAuthor: true,
                topMsgId: topicId,
              })
            );

            const rules = getEffectiveRebrandRules();
            const updates = (res as { updates?: unknown[] })?.updates || [];
            const randomIdToDestId = new Map<string, number>();
            const destMsgById = new Map<number, Api.Message>();
            const sentMsgs: Api.Message[] = [];

            for (const u of updates) {
              if (u instanceof Api.UpdateMessageID && u.randomId !== undefined) {
                randomIdToDestId.set(u.randomId.toString(), u.id);
              }
              const m = (u as { message?: unknown })?.message;
              if (m instanceof Api.Message) {
                destMsgById.set(m.id, m);
                sentMsgs.push(m);
              }
            }
            sentMsgs.sort((a, b) => a.id - b.id);

            for (let i = 0; i < items.length; i++) {
              const srcMsg = items[i];
              const mappedDestId = randomIdToDestId.get(randomIds[i].toString()) ?? null;
              const sentMsg =
                (mappedDestId !== null ? destMsgById.get(mappedDestId) ?? null : null) ||
                (randomIdToDestId.size === 0 && sentMsgs.length === items.length ? sentMsgs[i] : null);
              const resolvedDestId = mappedDestId ?? sentMsg?.id ?? null;

              db.upsertTransferRecord({
                source_id: sourceId,
                dest_id: destId,
                msg_id: srcMsg.id,
                status: 'completed',
                detail: 'forwarded_clean',
                dest_msg_id: resolvedDestId,
                method: 'native_forward_batch',
                account_phone: forwarder!.phone,
                source_fingerprint: messageFingerprint(srcMsg),
                dest_fingerprint: sentMsg ? messageFingerprint(sentMsg) : null,
                verified: resolvedDestId !== null,
              });
              processedSet.add(srcMsg.id);
              runForwarded++;
              runDoneIndex++;

              // Post-forward caption rewrite when Rebranding Engine is active
              const hasMedia = Boolean(srcMsg.media && !(srcMsg.media instanceof Api.MessageMediaWebPage));
              if (resolvedDestId !== null && rules.enabled && hasRebrandChanges(srcMsg.message, rules, hasMedia)) {
                const rewritten = applyRebrandCaption(srcMsg.message, rules, false, hasMedia ? 1024 : 4096);
                for (let editAttempt = 0; editAttempt < 3 && !signal.aborted; editAttempt++) {
                  try {
                    await fwdClient.editMessage(dFwdPeer, {
                      message: resolvedDestId,
                      text: rewritten,
                      formattingEntities: [],
                    });
                    break;
                  } catch (editErr) {
                    const editWait = extractFloodSeconds(editErr);
                    if (editWait) {
                      jobManager.update({
                        flood_count: jobManager.getState().flood_count + 1,
                        flood_seconds_total: jobManager.getState().flood_seconds_total + editWait + FLOOD_PAD_SEC,
                      });
                      await jobManager.sleepWithAbort(
                        (editWait + FLOOD_PAD_SEC) * 1000,
                        signal,
                        `Caption edit FloodWait (${editWait}s)`
                      );
                      continue;
                    }
                    const eMsg = String((editErr as Error)?.message || editErr);
                    if (!eMsg.includes('MESSAGE_NOT_MODIFIED')) {
                      jobManager.log('warn', `Could not rewrite caption on Msg #${resolvedDestId}: ${eMsg}`);
                    }
                    break;
                  }
                }
              }
            }

            resumeOffset = Math.max(resumeOffset, Math.max(...ids));
            db.setCursor(sourceId, destId, resumeOffset);
            db.setCursorVerified(sourceId, destId, resumeOffset);
            jobManager.update({
              overall_done: processedSet.size,
              forwarded_count: jobManager.getState().forwarded_count + items.length,
            });
            tuner.onSuccess(items.length);
            await jobManager.sleepWithAbort(tuner.nextDelayMs(), signal);
            return;
          } catch (err) {
            if (signal.aborted) return;
            const waitSec = extractFloodSeconds(err);
            if (waitSec) {
              tuner.onFlood();
              jobManager.update({
                flood_count: jobManager.getState().flood_count + 1,
                flood_seconds_total: jobManager.getState().flood_seconds_total + waitSec + FLOOD_PAD_SEC,
              });
              if (relayPossible && waitSec >= 20) {
                jobManager.log('warn', `Native forward hit ${waitSec}s FloodWait — relaying batch via standby account.`);
                for (const m of items) {
                  if (signal.aborted) return;
                  await relaySingleMessage(m);
                  if (jobManager.getState().status === 'paused_uncertain') return;
                  if (!signal.aborted && processedSet.has(m.id)) {
                    resumeOffset = Math.max(resumeOffset, m.id);
                    db.setCursor(sourceId, destId, resumeOffset);
                    db.setCursorVerified(sourceId, destId, resumeOffset);
                  } else {
                    return;
                  }
                }
                return;
              }
              await jobManager.sleepWithAbort((waitSec + FLOOD_PAD_SEC) * 1000, signal, `Forward FloodWait (${waitSec}s)`);
              continue;
            }

            const errMsg = String((err as { errorMessage?: string; message?: string })?.errorMessage || (err as Error)?.message || '');
            if (errMsg.includes('CHAT_FORWARDS_RESTRICTED')) {
              jobManager.log('warn', `Protected message inside batch ${span} — isolating individually in source order.`);
              for (const m of items) {
                if (signal.aborted) return;
                if (relayPossible) {
                  await relaySingleMessage(m);
                  if (jobManager.getState().status === 'paused_uncertain') return;
                } else {
                  db.upsertTransferRecord({
                    source_id: sourceId,
                    dest_id: destId,
                    msg_id: m.id,
                    status: 'skipped_restricted',
                    detail: 'Protected message; no separate relay account available',
                  });
                  processedSet.add(m.id);
                }
                if (!signal.aborted && processedSet.has(m.id)) {
                  resumeOffset = Math.max(resumeOffset, m.id);
                  db.setCursor(sourceId, destId, resumeOffset);
                  db.setCursorVerified(sourceId, destId, resumeOffset);
                } else {
                  return;
                }
              }
              return;
            }

            attempt++;
            if (isFatalTelegramError(err) || isTelegramPermissionError(err) || attempt >= 5) {
              for (const mid of ids) {
                db.upsertTransferRecord({
                  source_id: sourceId,
                  dest_id: destId,
                  msg_id: mid,
                  status: 'uncertain',
                  detail: `Forward error: ${errMsg}`,
                });
              }
              jobManager.markPausedUncertain(`Batch ${span} became uncertain (${errMsg}).`);
              return;
            }
            await jobManager.sleepWithAbort(Math.min(30_000, 3000 * attempt), signal, `Network retry ${attempt}/5`);
          }
        }
      };

      const directFwdBatch = await fetchSmallRangeMessages(fwdClient, sFwdPeer);
      const fwdIter: AsyncIterable<Api.Message> | Api.Message[] =
        directFwdBatch ?? fwdClient.iterMessages(sFwdPeer, { offsetId: resumeOffset, reverse: true });
      for await (const msg of fwdIter) {
        if (signal.aborted) break;
        if (!(msg instanceof Api.Message)) continue;
        if (range && msg.id < range.start) continue;
        if (range && msg.id > range.end) break;
        if (processedSet.has(msg.id)) continue;
        if (filter && !matchesTelegramMessage(msg, filter)) continue;

        const rules = getEffectiveRebrandRules();
        const isProtected = Boolean(msg.noforwards);
        const hasCoverFile = Boolean(getEffectiveThumbPath(rules));
        const forceVideoRebrand =
          (rules.enabled || Boolean(params.coverPathOverride)) &&
          rules.thumbnail_mode === 2 &&
          hasCoverFile &&
          isVideoMessage(msg) &&
          relayPossible;

        if (isProtected || forceVideoRebrand) {
          await flushBatch();
          if (jobManager.getState().status === 'paused_uncertain' || signal.aborted) {
            return signal.aborted ? `Stopped safely at message #${resumeOffset.toLocaleString()}.` : 'Paused on uncertain transfer.';
          }

          if (!relayPossible) {
            db.upsertTransferRecord({
              source_id: sourceId,
              dest_id: destId,
              msg_id: msg.id,
              status: 'skipped_restricted',
              detail: 'Protected message; no relay uploader configured',
            });
            processedSet.add(msg.id);
            resumeOffset = Math.max(resumeOffset, msg.id);
            db.setCursor(sourceId, destId, resumeOffset);
            continue;
          }

          jobManager.update({
            phase: forceVideoRebrand ? 'Video Rebrand Relay' : 'Protected Relay',
            wall_active: isProtected,
            wall_done: 0,
            wall_total: 1,
          });
          await relaySingleMessage(msg);
          jobManager.update({ wall_active: false });
          if (jobManager.getState().status === 'paused_uncertain') return 'Paused on uncertain transfer.';

          if (!signal.aborted && processedSet.has(msg.id)) {
            resumeOffset = Math.max(resumeOffset, msg.id);
            db.setCursor(sourceId, destId, resumeOffset);
            db.setCursorVerified(sourceId, destId, resumeOffset);
          }
          continue;
        }

        const gid = msg.groupedId ? msg.groupedId.toString() : null;
        const sameAlbum = gid !== null && gid === lastGroupId;
        if (batch.length >= tuner.batchSize && !sameAlbum) {
          await flushBatch();
          if (jobManager.getState().status === 'paused_uncertain') return 'Paused on uncertain transfer.';
        }
        batch.push(msg);
        lastGroupId = gid;
      }

      if (!signal.aborted) {
        await flushBatch();
      }
    }

    if (jobManager.getState().status === 'paused_uncertain') {
      return 'Paused due to uncertain transfer.';
    }

    if (!signal.aborted) {
      if (!range && !hasActiveFilter) {
        db.setPairCompleted(sourceId, destId, true);
      }
      const finalForwarded = jobManager.getState().forwarded_count;
      const finalRelayed = jobManager.getState().relayed_count;
      const finalDone = processedSet.size;
      jobManager.log(
        'success',
        range
          ? `Range #${range.start}–#${range.end} backup completed for "${destChan.title}".`
          : hasActiveFilter
            ? `Filtered backup completed for "${destChan.title}".`
            : `Channel "${destChan.title}" backup reached 100% and is marked Completed.`
      );

      // Auto-sync linked List Channel if present (unless explicitly disabled with syncList: false)
      const listChan = params.syncList === false ? null : db.findAssociatedListChannel(destId, destChan.title);
      if (listChan) {
        jobManager.log('info', `Auto-syncing linked Image List Channel "${listChan.title}"...`);
        await populateListChannelFromDestination({
          destChan,
          targetChan: listChan,
          strictPhotosOnly: true,
          signal,
          pool,
        });
        jobManager.update({
          overall_done: finalDone,
          overall_total: totalMessages ?? finalDone,
          forwarded_count: finalForwarded,
          relayed_count: finalRelayed,
        });
      }
      params.onStats?.({
        saved: runForwarded + runRelayed,
        forwarded: runForwarded,
        relayed: runRelayed,
        skipped: runSkipped,
        failed: runFailed,
        totalBytes: runTotalBytes,
        elapsedMs: Math.max(0, Date.now() - runStartedAt),
        mode: forceRelay ? 'relay' : 'forward',
        aborted: false,
      });
      return `Backup completed for "${destChan.title}" (${finalForwarded} forwarded, ${finalRelayed} relayed).`;
    }

    params.onStats?.({
      saved: runForwarded + runRelayed,
      forwarded: runForwarded,
      relayed: runRelayed,
      skipped: runSkipped,
      failed: runFailed,
      totalBytes: runTotalBytes,
      elapsedMs: Math.max(0, Date.now() - runStartedAt),
      mode: forceRelay ? 'relay' : 'forward',
      aborted: true,
    });
    return `Stopped safely at message #${resumeOffset.toLocaleString()}.`;
  } finally {
    if (!params.sharedPool) {
      for (const c of pool.values()) {
        await c.disconnect().catch(() => {});
      }
    }
    fs.rmSync(jobTempDir, { recursive: true, force: true });
  }
}

export async function checkCatchUpStatus(sourceId: number, destId: number): Promise<{
  source_id: string;
  dest_id: string;
  source_title: string;
  dest_title: string;
  latest_source_id: number;
  last_scanned_id: number;
  estimated_new_messages: number;
  associated_list_title: string | null;
}> {
  const sourceChan = db.getChannel(sourceId, 'source');
  const destChan = db.getChannel(destId, 'destination');
  if (!sourceChan || !destChan) {
    throw new Error('Channel pair not found.');
  }

  const { cursor } = db.loadProgress(sourceId, destId);
  const pool = new Map<string, TelegramClient>();
  try {
    const accounts = db.listAccountsRaw().filter((a) => a.account_status !== 'logged_out');
    let latestId = 0;
    let checked = false;

    for (const acc of accounts) {
      const client = createTelegramClient(acc);
      pool.set(acc.phone, client);
      try {
        await ensureConnected(client);
        const { peer } = await resolveChannelForAccount(client, acc, sourceChan);
        const latest = await client.getMessages(peer, { limit: 1 });
        latestId = latest[0]?.id || 0;
        checked = true;
        break;
      } catch {
        continue;
      }
    }

    if (!checked) {
      throw new Error(`Could not connect to source channel "${sourceChan.title}" with any account.`);
    }

    const listChan = db.findAssociatedListChannel(destId, destChan.title);
    return {
      source_id: String(sourceId),
      dest_id: String(destId),
      source_title: sourceChan.title,
      dest_title: destChan.title,
      latest_source_id: latestId,
      last_scanned_id: cursor,
      estimated_new_messages: Math.max(0, latestId - cursor),
      associated_list_title: listChan?.title || null,
    };
  } finally {
    for (const c of pool.values()) {
      await c.disconnect().catch(() => {});
    }
  }
}

export interface RelayUploadCandidate {
  client: TelegramClient;
  peer: Api.TypeEntityLike;
  label: string;
  canPost?: boolean;
}

export interface RelaySpecificMessagesOptions {
  sourceClient: TelegramClient;
  sourcePeer: Api.TypeEntityLike;
  destClient: TelegramClient;
  destPeer: Api.TypeEntityLike;
  ids: number[];
  /** Explicit override: true = force rebrand rules on, false/undefined = follow rebrand_rules.json */
  rebrand?: boolean;
  /** Explicit opt-out: true = never apply rebrand rules even if enabled in rebrand_rules.json */
  noRebrand?: boolean;
  /** Optional standby uploader accounts (only used on FloodWait if canPost !== false) */
  standbyUploaders?: RelayUploadCandidate[];
  /** Optional temp root override (defaults to TEMP_FOLDER) */
  tempRoot?: string;
  /** Optional progress/status log hook */
  onStatus?: (message: string) => void;
  /** Optional abort signal */
  signal?: AbortSignal;
}

export interface RelaySpecificMessagesResult {
  relayedCount: number;
  failedCount: number;
  skippedCount: number;
  relayedIds: number[];
  failedIds: Array<{ id: number; error: string }>;
  destMessageIds: number[];
  tempFilesCleaned: number;
}

function getTempRoot(custom?: string): string {
  const root = custom ? path.resolve(custom) : TEMP_FOLDER;
  if (!fs.existsSync(root)) {
    fs.mkdirSync(root, { recursive: true });
  }
  return root;
}

function collectSentMessageId(sent: unknown): number | null {
  if (!sent) return null;
  if (typeof (sent as { id?: unknown }).id === 'number') {
    return (sent as { id: number }).id;
  }
  const updates = (sent as { updates?: unknown[] })?.updates;
  if (Array.isArray(updates)) {
    for (const u of updates) {
      if (u instanceof Api.UpdateMessageID && typeof u.id === 'number') return u.id;
      const m = (u as { message?: unknown })?.message;
      if (m && typeof (m as { id?: unknown }).id === 'number') return (m as { id: number }).id;
    }
  }
  return null;
}

/**
 * Relays an exact list of message IDs (contiguous or non-contiguous) using MirrorGram's
 * protected-content download-and-reupload bridge:
 * - Downloads each media file to a temp `.part` file inside TEMP_FOLDER
 * - Uploads preserving media attributes, streaming metadata, caption entities, and order
 * - Deletes temp `.part` files cleanly after every upload
 * - Optionally applies `rebrand_rules.json` (honoring `noRebrand`)
 * - Never advances or corrupts backup cursors in `tele_manager.db`
 */
export async function relaySpecificMessages(
  opts: RelaySpecificMessagesOptions
): Promise<RelaySpecificMessagesResult> {
  const {
    sourceClient,
    sourcePeer,
    destClient,
    destPeer,
    signal,
    onStatus,
  } = opts;

  const uniqueIds = Array.from(
    new Set(
      opts.ids
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0)
    )
  );
  if (uniqueIds.length === 0) {
    return {
      relayedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      relayedIds: [],
      failedIds: [],
      destMessageIds: [],
      tempFilesCleaned: 0,
    };
  }

  const baseRules = loadRebrandRules();
  const applyRebrand =
    opts.noRebrand === true
      ? false
      : opts.rebrand === true
        ? true
        : Boolean(baseRules.enabled);
  const rules: RebrandRules = { ...baseRules, enabled: applyRebrand };
  const effectiveThumbPath =
    applyRebrand && (rules.thumbnail_mode === 1 || rules.thumbnail_mode === 2)
      ? resolveThumbnailPath(rules)
      : null;

  const uploadRoutes: Array<RelayUploadCandidate & { cooldownUntil: number }> = [
    { client: destClient, peer: destPeer, label: 'primary', canPost: true, cooldownUntil: 0 },
    ...(opts.standbyUploaders || [])
      .filter((s) => s.canPost === true)
      .map((s) => ({ ...s, cooldownUntil: 0 })),
  ];

  const pickRoute = (): RelayUploadCandidate & { cooldownUntil: number } => {
    const now = Date.now();
    const ready = uploadRoutes.find((r) => r.cooldownUntil <= now);
    return ready || uploadRoutes[0];
  };

  await ensureConnected(sourceClient);
  const fetched = await sourceClient.getMessages(sourcePeer, { ids: uniqueIds });
  const byId = new Map<number, Api.Message>();
  for (const m of fetched || []) {
    if (m && typeof (m as { id?: unknown }).id === 'number') {
      byId.set((m as { id: number }).id, m as Api.Message);
    }
  }

  let relayedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  let tempFilesCleaned = 0;
  const relayedIds: number[] = [];
  const failedIds: Array<{ id: number; error: string }> = [];
  const destMessageIds: number[] = [];

  const tempRoot = getTempRoot(opts.tempRoot);

  const invokeWithFloodRetry = async <T>(
    label: string,
    fn: (route: RelayUploadCandidate & { cooldownUntil: number }) => Promise<T>
  ): Promise<T> => {
    let attempts = 0;
    while (true) {
      if (signal?.aborted) throw new Error('Relay aborted');
      const route = pickRoute();
      try {
        await ensureConnected(route.client);
        return await fn(route);
      } catch (err) {
        const waitSec = extractFloodSeconds(err);
        if (waitSec) {
          if (uploadRoutes.length > 1) {
            route.cooldownUntil = Date.now() + Math.max(30_000, (waitSec + FLOOD_PAD_SEC) * 1000);
            const hasReady = uploadRoutes.some((r) => r.cooldownUntil <= Date.now());
            if (hasReady) {
              onStatus?.(`FloodWait ${waitSec}s on ${label} — failing over to standby uploader with post permission.`);
              continue;
            }
          }
          if (waitSec <= 60) {
            onStatus?.(`FloodWait ${waitSec}s on ${label} — waiting before retry...`);
            await new Promise((r) => setTimeout(r, (waitSec + FLOOD_PAD_SEC) * 1000));
            continue;
          }
        }
        attempts++;
        if (isFatalTelegramError(err) || isTelegramPermissionError(err) || attempts >= 3) {
          throw err;
        }
        await new Promise((r) => setTimeout(r, Math.min(10_000, 1500 * attempts)));
      }
    }
  };

  for (const id of uniqueIds) {
    if (signal?.aborted) break;
    const msg = byId.get(id);
    if (!msg || (msg as unknown as { className?: string }).className === 'MessageService') {
      skippedCount++;
      continue;
    }

    const workDir = path.join(tempRoot, `relay_msg_${id}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
    try {
      const media = msg.media;

      // Special non-file media (contact / geo / venue)
      if (media && !(media instanceof Api.MessageMediaWebPage) && !isDownloadableFileMedia(media)) {
        if (media instanceof Api.MessageMediaContact) {
          const res = await invokeWithFloodRetry(`Msg #${id}`, (route) =>
            route.client.invoke(
              new Api.messages.SendMedia({
                peer: route.peer,
                media: new Api.InputMediaContact({
                  phoneNumber: media.phoneNumber || '',
                  firstName: media.firstName || '',
                  lastName: media.lastName || '',
                  vcard: media.vcard || '',
                }),
                message: '',
                randomId: helpers.generateRandomLong(),
              })
            )
          );
          const dId = collectSentMessageId(res);
          if (dId !== null) destMessageIds.push(dId);
          relayedCount++;
          relayedIds.push(id);
          continue;
        }
        if (media instanceof Api.MessageMediaGeo && media.geo instanceof Api.GeoPoint) {
          const geo = media.geo;
          const res = await invokeWithFloodRetry(`Msg #${id}`, (route) =>
            route.client.invoke(
              new Api.messages.SendMedia({
                peer: route.peer,
                media: new Api.InputMediaGeoPoint({
                  geoPoint: new Api.InputGeoPoint({
                    lat: geo.lat,
                    long: geo.long,
                    accuracyRadius: geo.accuracyRadius,
                  }),
                }),
                message: '',
                randomId: helpers.generateRandomLong(),
              })
            )
          );
          const dId = collectSentMessageId(res);
          if (dId !== null) destMessageIds.push(dId);
          relayedCount++;
          relayedIds.push(id);
          continue;
        }
        if (media instanceof Api.MessageMediaVenue && media.geo instanceof Api.GeoPoint) {
          const geo = media.geo;
          const res = await invokeWithFloodRetry(`Msg #${id}`, (route) =>
            route.client.invoke(
              new Api.messages.SendMedia({
                peer: route.peer,
                media: new Api.InputMediaVenue({
                  geoPoint: new Api.InputGeoPoint({
                    lat: geo.lat,
                    long: geo.long,
                    accuracyRadius: geo.accuracyRadius,
                  }),
                  title: media.title || '',
                  address: media.address || '',
                  provider: media.provider || '',
                  venueId: media.venueId || '',
                  venueType: media.venueType || '',
                }),
                message: '',
                randomId: helpers.generateRandomLong(),
              })
            )
          );
          const dId = collectSentMessageId(res);
          if (dId !== null) destMessageIds.push(dId);
          relayedCount++;
          relayedIds.push(id);
          continue;
        }
        skippedCount++;
        continue;
      }

      const rawText = msg.message || '';
      const hasDownloadableMedia = isDownloadableFileMedia(media);
      const caption = applyRebrand
        ? applyRebrandCaption(rawText, rules, false, hasDownloadableMedia ? 1024 : 100_000)
        : rawText;
      const preserveEntities =
        caption === rawText && Array.isArray(msg.entities) && msg.entities.length > 0;

      if (!hasDownloadableMedia) {
        if (!caption.trim()) {
          skippedCount++;
          continue;
        }
        const chunks = splitTelegramText(caption, 4096);
        for (let ci = 0; ci < chunks.length; ci++) {
          const entitiesForChunk = chunks.length === 1 && preserveEntities ? msg.entities : [];
          const sent = await invokeWithFloodRetry(`Msg #${id}`, (route) =>
            route.client.sendMessage(route.peer, {
              message: chunks[ci],
              formattingEntities: entitiesForChunk,
              linkPreview: media instanceof Api.MessageMediaWebPage,
            })
          );
          const dId = collectSentMessageId(sent);
          if (dId !== null) destMessageIds.push(dId);
        }
        relayedCount++;
        relayedIds.push(id);
        continue;
      }

      // Download media to temp `.part` file, re-upload with preserved metadata, then delete
      const fileSize = getMessageFileSize(msg);
      if (fileSize > MAX_UPLOAD_BYTES) {
        throw new Error(`File exceeds Telegram 2GB upload limit (${Math.round(fileSize / (1024 * 1024))} MB).`);
      }

      const fileName = getMessageFileName(msg);
      const safeFileName = sanitizeTelegramFileName(fileName, `msg_${id}`, 'bin');
      const safePartName = sanitizeTelegramFileName(`${safeFileName}.part`, `msg_${id}`, 'part');
      fs.mkdirSync(workDir, { recursive: true });
      const partPath = path.join(workDir, safePartName);
      const uploadPath = path.join(workDir, safeFileName);

      await ensureConnected(sourceClient);
      await sourceClient.downloadMedia(msg, { outputFile: partPath });

      if (!fs.existsSync(partPath) || fs.statSync(partPath).size === 0) {
        skippedCount++;
        continue;
      }

      if (partPath !== uploadPath) {
        fs.renameSync(partPath, uploadPath);
      }

      const thumbPath = isVideoMessage(msg) ? effectiveThumbPath : null;
      const mediaOpts = extractMediaUploadOptions(msg);
      const sent = await invokeWithFloodRetry(`Msg #${id}`, (route) =>
        route.client.sendFile(route.peer, {
          file: uploadPath,
          caption: caption || undefined,
          formattingEntities: preserveEntities ? msg.entities : [],
          thumb: thumbPath || undefined,
          attributes: mediaOpts.attributes,
          forceDocument: mediaOpts.forceDocument,
          voiceNote: mediaOpts.voiceNote,
          videoNote: mediaOpts.videoNote,
          supportsStreaming: mediaOpts.supportsStreaming,
        })
      );
      const dId = collectSentMessageId(sent);
      if (dId !== null) destMessageIds.push(dId);
      relayedCount++;
      relayedIds.push(id);
    } catch (err) {
      failedCount++;
      failedIds.push({
        id,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (fs.existsSync(workDir)) {
        fs.rmSync(workDir, { recursive: true, force: true });
        tempFilesCleaned++;
      }
    }
  }

  return {
    relayedCount,
    failedCount,
    skippedCount,
    relayedIds,
    failedIds,
    destMessageIds,
    tempFilesCleaned,
  };
}

