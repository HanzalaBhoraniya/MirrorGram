import { messageFingerprint } from './fingerprint.ts';
import fs from 'fs';
import path from 'path';
import { Api, TelegramClient, helpers } from 'telegram';
import { type AccountRecord, type RawChannelRecord, db } from './db.ts';
import { jobManager } from './jobManager.ts';
import { TEMP_FOLDER, cleanupTempDir } from './paths.ts';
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

export { messageFingerprint };

function getMessageFileSize(msg: Api.Message): number {
  if (msg.document && msg.document instanceof Api.Document) {
    return Number(msg.document.size?.toString() || 0);
  }
  return 0;
}

function getMessageFileName(msg: Api.Message): string {
  if (msg.document && msg.document instanceof Api.Document) {
    for (const attr of msg.document.attributes || []) {
      if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
        return attr.fileName.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_');
      }
    }
    const ext = msg.document.mimeType?.split('/')[1]?.split(';')[0] || 'bin';
    return `msg_${msg.id}.${ext}`;
  }
  if (msg.photo) return `msg_${msg.id}.jpg`;
  return `msg_${msg.id}.bin`;
}

function isVideoMessage(msg: Api.Message): boolean {
  if (!(msg.document instanceof Api.Document)) return false;
  if (msg.document.mimeType?.startsWith('video/')) return true;
  return (msg.document.attributes || []).some((a) => a instanceof Api.DocumentAttributeVideo);
}

function extractSentMessageFromUpdates(result: unknown): Api.Message | null {
  if (!result) return null;
  if (result instanceof Api.Message) return result;
  if (Array.isArray(result)) {
    for (const item of result) {
      const m = extractSentMessageFromUpdates(item);
      if (m) return m;
    }
    return null;
  }
  const updates = (result as { updates?: unknown[] })?.updates;
  if (Array.isArray(updates)) {
    for (const u of updates) {
      const msg = (u as { message?: unknown })?.message;
      if (msg instanceof Api.Message) return msg;
    }
  }
  return null;
}

async function findExistingDestinationCopy(
  client: TelegramClient,
  destPeer: Api.InputPeerChannel,
  sourceMsg: Api.Message,
  sourceId: number,
  destId: number
): Promise<Api.Message | null> {
  const row = db.getTransferRow(sourceId, destId, sourceMsg.id);
  const rules = loadRebrandRules();
  const isMedia = Boolean(sourceMsg.media && !(sourceMsg.media instanceof Api.MessageMediaWebPage));
  const expectedFps = new Set<string>([messageFingerprint(sourceMsg)]);
  // Relay uploads receive a new Telegram document ID. Reuse the fingerprint
  // recorded for the destination copy so retries can still recognize it.
  if (row?.dest_fingerprint) expectedFps.add(row.dest_fingerprint);
  if (rules.enabled) {
    const rewritten = applyRebrandCaption(sourceMsg.message || '', rules, false, isMedia ? 1024 : 4096);
    expectedFps.add(messageFingerprint(sourceMsg, rewritten));
  }

  if (row?.dest_msg_id) {
    try {
      const direct = await client.getMessages(destPeer, { ids: [row.dest_msg_id] });
      const candidate = direct[0];
      if (candidate instanceof Api.Message && expectedFps.has(messageFingerprint(candidate))) {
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
    const recent = await client.getMessages(destPeer, { limit: 100 });
    const claimed = db.getClaimedDestMsgIds(sourceId, destId, sourceMsg.id);
    for (const cand of recent) {
      if (!(cand instanceof Api.Message)) continue;
      if (claimed.has(cand.id)) continue;
      if (expectedFps.has(messageFingerprint(cand))) {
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

export async function runBackupJob(params: {
  sourceId: number;
  destId: number;
  signal: AbortSignal;
}): Promise<string> {
  const { sourceId, destId, signal } = params;
  const sourceChan = db.getChannel(sourceId, 'source');
  const destChan = db.getChannel(destId, 'destination');
  if (!sourceChan || !destChan) {
    throw new Error('Selected source or destination channel was not found.');
  }

  if (db.hasUncertain(sourceId, destId)) {
    jobManager.markPausedUncertain(
      'This channel pair has unresolved uncertain transfers. Resolve them in Channels & Tools before resuming.'
    );
    return 'Paused due to unresolved uncertain transfers.';
  }

  jobManager.update({
    phase: 'Role Discovery',
    action: `Verifying account permissions for ${sourceChan.title} → ${destChan.title}...`,
  }, true);

  const roles = await discoverRolesForPair(sourceChan, destChan);
  const { forwarder, downloader, uploader, standbyUploader, restrictedChannel } = roles;
  if (!downloader) {
    throw new Error('No connected account can read the source channel.');
  }

  const forceRelay = restrictedChannel || !forwarder;
  const relayPossible = Boolean(downloader && uploader);
  if (forceRelay && !relayPossible) {
    throw new Error(
      'This source requires relay mode (copy-protected or separate posting account), but no account can post to the destination.'
    );
  }

  const pool = new Map<string, TelegramClient>();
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
        jobManager.log('info', `Adaptive upload failover armed with standby: ${accountDisplayName(standbyUploader)}`);
      } catch {
        // standby optional
      }
    }

    const { done: processedSet, cursor: initialCursor } = db.loadProgress(sourceId, destId);
    let resumeOffset = initialCursor;
    let totalMessages: number | null = null;
    try {
      const head = await dlClient.getMessages(sDlPeer, { limit: 1 });
      if (head && typeof (head as unknown as { total?: number }).total === 'number') {
        totalMessages = (head as unknown as { total: number }).total;
      }
    } catch {
      // ignore total estimation
    }

    const initialProtDone = db.countCompletedProtected(sourceId, destId);
    jobManager.update({
      overall_done: processedSet.size,
      overall_total: totalMessages,
      protected_done: initialProtDone,
      phase: forceRelay ? 'Whole-Channel Relay' : 'Adaptive Native Forwarding',
      action: `Resuming from message #${resumeOffset.toLocaleString()}...`,
    }, true);

    const chooseUploadRoute = async (): Promise<UploadRoute> => {
      if (uploadRoutes.length === 0) {
        throw new Error('No upload-capable account available for relay.');
      }
      while (!signal.aborted) {
        const now = Date.now();
        const ready = uploadRoutes.find((r) => r.cooldownUntil <= now);
        if (ready) return ready;
        const earliest = Math.min(...uploadRoutes.map((r) => r.cooldownUntil));
        const waitMs = Math.max(500, earliest - now);
        await jobManager.sleepWithAbort(waitMs, signal, 'All upload accounts cooling down');
      }
      throw new Error('Job aborted');
    };

    const relaySingleMessage = async (msg: Api.Message): Promise<void> => {
      if (signal.aborted) throw new Error('Job aborted');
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
        return;
      }

      let route = await chooseUploadRoute();

      // Destination preflight check before downloading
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
        jobManager.log('info', `Msg #${msg.id} already exists at destination (#${existing.id}); reconciled.`);
        return;
      }

      const rules = loadRebrandRules();
      const rawText = msg.message || '';
      const isWebPreview = msg.media instanceof Api.MessageMediaWebPage;
      const hasDownloadableMedia = Boolean(msg.media && !isWebPreview);
      // Media captions are capped at Telegram's 1,024-character limit. Text
      // posts are transformed with the full text budget, then split below
      // instead of being truncated to the media-caption limit.
      const caption = rules.enabled
        ? applyRebrandCaption(
            rawText,
            rules,
            false,
            hasDownloadableMedia ? 1024 : 100_000
          )
        : rawText;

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
            const sent = await route.client.sendMessage(route.peer, { message: chunks[chunkIndex] });
            sentMessages.push(sent);
            chunkIndex++;
            textAttempts = 0;
          } catch (txErr) {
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
                `Text relay of Msg #${msg.id} became uncertain. Review and resolve it in Channels & Tools.`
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

      const fileName = getMessageFileName(msg);
      const workDir = path.join(TEMP_FOLDER, `${sourceId}_${msg.id}`);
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
                const now = Date.now();
                const doneBytes = Number(received.toString());
                const totalBytes = Number(total.toString()) || fileSize;
                if (now - lastSampleAt >= 350 || (totalBytes > 0 && doneBytes >= totalBytes)) {
                  const dt = Math.max(0.05, (now - lastSampleAt) / 1000);
                  currentSpeed = Math.max(0, doneBytes - lastSampleBytes) / dt / (1024 * 1024);
                  lastSampleAt = now;
                  lastSampleBytes = doneBytes;
                }
                const avgSpeed = doneBytes / Math.max(0.1, (now - dlStarted) / 1000) / (1024 * 1024);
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
              return;
            }
            downloaded = true;
          } catch (dlErr) {
            const waitSec = extractFloodSeconds(dlErr);
            if (waitSec) {
              jobManager.update({
                flood_count: jobManager.getState().flood_count + 1,
                flood_seconds_total: jobManager.getState().flood_seconds_total + waitSec + FLOOD_PAD_SEC,
              });
              jobManager.log('warn', `Download FloodWait ${waitSec}s on Msg #${msg.id}.`);
              await jobManager.sleepWithAbort((waitSec + FLOOD_PAD_SEC) * 1000, signal, `Download FloodWait (${waitSec}s)`);
              continue;
            }
            dlAttempts++;
            if (isFatalTelegramError(dlErr) || isTelegramPermissionError(dlErr) || dlAttempts >= 5) {
              throw dlErr;
            }
            await jobManager.sleepWithAbort(Math.min(30_000, 3000 * dlAttempts), signal, `Download retry ${dlAttempts}/5`);
          }
        }
        jobManager.update({ download_progress: null });

        // 2. Upload media with adaptive failover & optional custom video thumbnail
        const localSize = fs.statSync(localPath).size;
        const thumbPath =
          rules.enabled && (rules.thumbnail_mode === 1 || rules.thumbnail_mode === 2) && isVideoMessage(msg)
            ? resolveThumbnailPath(rules)
            : null;

        let uploaded = false;
        let ulAttempts = 0;

        while (!uploaded && !signal.aborted) {
          route = await chooseUploadRoute();
          const ulStarted = Date.now();
          let ulSampleAt = ulStarted;
          let ulSampleBytes = 0;
          let ulSpeed = 0;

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
              thumb: thumbPath || undefined,
              supportsStreaming: isVideoMessage(msg),
              progressCallback: (progress) => {
                const now = Date.now();
                const doneBytes = Math.round(progress * localSize);
                if (now - ulSampleAt >= 350 || progress >= 1) {
                  const dt = Math.max(0.05, (now - ulSampleAt) / 1000);
                  ulSpeed = Math.max(0, doneBytes - ulSampleBytes) / dt / (1024 * 1024);
                  ulSampleAt = now;
                  ulSampleBytes = doneBytes;
                }
                const avgSpeed = doneBytes / Math.max(0.1, (now - ulStarted) / 1000) / (1024 * 1024);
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
              dest_fingerprint: messageFingerprint(sent),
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
            await jobManager.sleepWithAbort(800 + Math.random() * 700, signal);
          } catch (ulErr) {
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
                jobManager.log(
                  'warn',
                  `${route.label} hit ${route.floodTimes.length} upload FloodWaits in 2m. Resting for ${Math.round(restMs / 1000)}s and switching to standby uploader.`
                );
                continue;
              }
              jobManager.log('warn', `Upload FloodWait ${waitSec}s on Msg #${msg.id}.`);
              await jobManager.sleepWithAbort((waitSec + FLOOD_PAD_SEC) * 1000, signal, `Upload FloodWait (${waitSec}s)`);
              continue;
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
              jobManager.markPausedUncertain(
                `Upload of Msg #${msg.id} became uncertain. Review and resolve it in Channels & Tools.`
              );
              return;
            }
            await jobManager.sleepWithAbort(Math.min(30_000, 3000 * ulAttempts), signal, `Upload retry ${ulAttempts}/5`);
          }
        }
      } finally {
        jobManager.update({ download_progress: null, upload_progress: null });
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    };

    // ---- MODE A: WHOLE-CHANNEL RELAY ----
    if (forceRelay) {
      jobManager.log('info', `Whole-channel relay active: ${accountDisplayName(downloader)} ↓ → ${accountDisplayName(uploader!)} ↑`);
      for await (const msg of dlClient.iterMessages(sDlPeer, { offsetId: resumeOffset, reverse: true })) {
        if (signal.aborted) break;
        if (!(msg instanceof Api.Message) || processedSet.has(msg.id)) continue;
        await relaySingleMessage(msg);
        if (jobManager.getState().status === 'paused_uncertain') return 'Paused on uncertain transfer.';
        if (processedSet.has(msg.id)) {
          resumeOffset = Math.max(resumeOffset, msg.id);
          db.setCursor(sourceId, destId, resumeOffset);
          db.setCursorVerified(sourceId, destId, resumeOffset);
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
        // Telegram treats random_id as an idempotency key. Reuse the exact same
        // IDs across retries so an accepted-but-unacknowledged forward is not
        // duplicated when the response is lost.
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
              })
            );

            const rules = loadRebrandRules();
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

              // Post-forward caption rewrite when Rebranding Engine is active
              const hasMedia = Boolean(srcMsg.media && !(srcMsg.media instanceof Api.MessageMediaWebPage));
              if (resolvedDestId !== null && rules.enabled && hasRebrandChanges(srcMsg.message, rules, hasMedia)) {
                const rewritten = applyRebrandCaption(srcMsg.message, rules, false, hasMedia ? 1024 : 4096);
                for (let editAttempt = 0; editAttempt < 3 && !signal.aborted; editAttempt++) {
                  try {
                    await fwdClient.editMessage(dFwdPeer, { message: resolvedDestId, text: rewritten });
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
                  await relaySingleMessage(m);
                  if (jobManager.getState().status === 'paused_uncertain') return;
                }
                resumeOffset = Math.max(resumeOffset, Math.max(...ids));
                db.setCursor(sourceId, destId, resumeOffset);
                return;
              }
              await jobManager.sleepWithAbort((waitSec + FLOOD_PAD_SEC) * 1000, signal, `Forward FloodWait (${waitSec}s)`);
              continue;
            }

            const errMsg = String((err as { errorMessage?: string; message?: string })?.errorMessage || (err as Error)?.message || '');
            if (errMsg.includes('CHAT_FORWARDS_RESTRICTED')) {
              jobManager.log('warn', `Protected message inside batch ${span} — isolating individually in source order.`);
              for (const m of items) {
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
                resumeOffset = Math.max(resumeOffset, m.id);
                db.setCursor(sourceId, destId, resumeOffset);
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

      for await (const msg of fwdClient.iterMessages(sFwdPeer, { offsetId: resumeOffset, reverse: true })) {
        if (signal.aborted) break;
        if (!(msg instanceof Api.Message)) continue;
        if (processedSet.has(msg.id)) continue;

        const rules = loadRebrandRules();
        const isProtected = Boolean(msg.noforwards);
        const forceVideoRebrand =
          rules.enabled && rules.thumbnail_mode === 2 && isVideoMessage(msg) && relayPossible;

        if (isProtected || forceVideoRebrand) {
          await flushBatch();
          if (jobManager.getState().status === 'paused_uncertain') return 'Paused on uncertain transfer.';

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

          resumeOffset = Math.max(resumeOffset, msg.id);
          db.setCursor(sourceId, destId, resumeOffset);
          db.setCursorVerified(sourceId, destId, resumeOffset);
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
      db.setChannelCompleted(destId, true);
      jobManager.log('success', `Channel "${destChan.title}" backup reached 100% and is marked Completed.`);

      // Auto-sync linked List Channel if present (Feature 14 + 16 parity)
      const listChan = db.findAssociatedListChannel(destId, destChan.title);
      if (listChan) {
        jobManager.log('info', `Auto-syncing linked Image List Channel "${listChan.title}"...`);
        await populateListChannelFromDestination({
          destChan,
          targetChan: listChan,
          strictPhotosOnly: true,
          signal,
          pool,
        });
      }
      return `Backup completed for "${destChan.title}" (${jobManager.getState().forwarded_count} forwarded, ${jobManager.getState().relayed_count} relayed).`;
    }

    return `Stopped safely at message #${resumeOffset.toLocaleString()}.`;
  } finally {
    for (const c of pool.values()) {
      await c.disconnect().catch(() => {});
    }
    cleanupTempDir();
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
