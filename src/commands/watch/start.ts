import * as p from '@clack/prompts';
import type { Command } from 'commander';
import fs from 'fs';
import path from 'path';
import { Api, type TelegramClient } from 'telegram';
import { NewMessage, type NewMessageEvent } from 'telegram/events/index.js';
import { runBackupJob } from '../../../server/backupEngine.ts';
import { rawChannelIdFromMarked, type RawChannelRecord } from '../../../server/db.ts';
import {
  isJpegBuffer,
  isWithinThumbnailLimit,
  MAX_THUMBNAIL_BYTES,
} from '../../../server/imageValidation.ts';
import { jobManager } from '../../../server/jobManager.ts';
import {
  discoverRolesForPair,
  findWorkingAccountForChannel,
  resolveChannelForAccount,
} from '../../../server/telegramClient.ts';
import {
  evaluateAiWatchFilter,
  resolveAiConfig,
  suggestSafeDocumentFilename,
  translateCaptionPreservingTokens,
  type ResolvedAiConfig,
} from '../../core/ai_client.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import { withSpinner } from '../../core/progress.ts';
import {
  attachFilterOptions,
  compileMessageFilter,
  extractFilterableFromTelegramMessage,
  matchesMessageFilter,
  serializeFilterSummary,
  type CompiledMessageFilter,
  type FilterCliOptions,
  type FilterableMessage,
} from '../../core/filters.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { MissingPrerequisiteError } from '../../core/prerequisites.ts';
import { resolveOrPromptSavedChannel } from '../../core/resolver.ts';
import { parseTopicId } from '../backup/run.ts';

export interface WatchCmdOptions extends FilterCliOptions {
  source?: string;
  dest?: string;
  topic?: string;
  relayOnly?: boolean;
  rebrand?: boolean;
  cover?: string;
  syncList?: boolean;
  offline?: boolean;
  aiFilter?: string;
  aiFailMode?: string;
  translate?: string;
  aiRename?: boolean;
}

export interface WatchRouteDecision {
  accepted: boolean;
  reason: string;
  msgId: number;
  topicId: number | null;
  mode: 'whole_channel_relay' | 'adaptive_native_forward';
  rebrand: boolean;
  syncList: boolean;
}

export function parseAiFailMode(raw?: string): 'skip' | 'allow' {
  const norm = String(raw || 'skip').trim().toLowerCase();
  if (norm === 'skip' || norm === 'allow') return norm;
  throw new CliExitError(
    `Invalid --ai-fail-mode "${raw}". Expected "skip" or "allow".`,
    2
  );
}

/**
 * Pure helper evaluating whether an incoming message passes the watch filter
 * and which routing options apply (used by live handler and unit tests).
 */
export function evaluateWatchIncomingMessage(
  item: FilterableMessage,
  filter: CompiledMessageFilter,
  options: {
    topicId?: number;
    relayOnly?: boolean;
    rebrand?: boolean;
    syncList?: boolean;
  } = {}
): WatchRouteDecision {
  const accepted = matchesMessageFilter(item, filter);
  return {
    accepted,
    reason: accepted ? 'matched' : 'filtered_out',
    msgId: item.id,
    topicId: options.topicId ?? null,
    mode: options.relayOnly ? 'whole_channel_relay' : 'adaptive_native_forward',
    rebrand: Boolean(options.rebrand),
    syncList: Boolean(options.syncList),
  };
}

export function attachWatchOptions(cmd: Command): Command {
  cmd
    .option('-s, --source <channel>', 'Source channel to watch (ID, @username, t.me link, or fuzzy title)')
    .option('-d, --dest <channel>', 'Destination channel (ID, @username, t.me link, or fuzzy title)')
    .option('--topic <topic_id>', 'Route mirrored posts into a specific Supergroup Forum Topic ID')
    .option('--relay-only', 'Force download/re-upload relay mode instead of native forwarding')
    .option('--rebrand', 'Enable entity-safe caption rebranding for mirrored posts')
    .option('--cover <path>', 'Path to a custom JPEG video cover image for mirrored videos')
    .option('--sync-list', 'Update the linked <Dest> list catalog channel after each mirrored post')
    .option('--ai-filter <criteria>', 'Filter incoming posts with a Gemini AI rule before mirroring')
    .option('--ai-fail-mode <mode>', 'When --ai-filter errors: skip (default) or allow', 'skip')
    .option('--translate <language>', 'Translate captions/texts while preserving URLs & @handles (forces relay)')
    .option('--ai-rename', 'Generate readable sanitized document filenames before uploading')
    .option('--offline', 'Validate configuration and exit immediately when combined with --dry-run');

  return attachFilterOptions(cmd);
}

export async function executeWatchAction(
  rawCmdOpts: WatchCmdOptions,
  command: Command
): Promise<void> {
  const parentOpts =
    command.parent && command.parent.name() === 'watch'
      ? command.parent.opts<WatchCmdOptions>()
      : {};
  const cmdOpts: WatchCmdOptions = { ...parentOpts, ...rawCmdOpts };
  const globalOpts = resolveGlobalOptions(command);
  const c = createColorizer(globalOpts.color);
  const interactive = canPromptInteractively(globalOpts);

  const filter = compileMessageFilter(cmdOpts);
  const aiFailMode = parseAiFailMode(cmdOpts.aiFailMode);
  const hasAiFlags = Boolean(cmdOpts.aiFilter || cmdOpts.translate || cmdOpts.aiRename);

  let topicId: number | undefined;
  if (cmdOpts.topic !== undefined) {
    topicId = parseTopicId(cmdOpts.topic);
  }

  let coverPathOverride: string | undefined;
  if (cmdOpts.cover) {
    const resolvedCover = path.resolve(cmdOpts.cover);
    if (!fs.existsSync(resolvedCover) || !fs.statSync(resolvedCover).isFile()) {
      throw new CliExitError(`Cover image not found: ${resolvedCover}`, 2);
    }
    const buf = fs.readFileSync(resolvedCover);
    if (!isJpegBuffer(buf)) {
      throw new CliExitError('Custom video cover must be a valid JPEG (.jpg) image.', 2);
    }
    if (!isWithinThumbnailLimit(buf.length)) {
      throw new CliExitError(
        `Cover image exceeds ${Math.floor(MAX_THUMBNAIL_BYTES / 1024)} KB limit for Telegram video covers.`,
        2
      );
    }
    coverPathOverride = resolvedCover;
  }

  await initializeCoreStorage();

  let aiConfig: ResolvedAiConfig | null = null;
  if (hasAiFlags) {
    aiConfig = resolveAiConfig({
      configPath: globalOpts.configPath,
      ignoreConfig: globalOpts.ignoreConfig,
    });
    if (!globalOpts.dryRun && !aiConfig.configured) {
      throw new CliExitError(
        'Watch AI flags (--ai-filter, --translate, --ai-rename) require a Gemini API key. Run `mirrorgram ai setup` or set GEMINI_API_KEY.',
        2
      );
    }
  }

  const { channel: sourceDto } = await resolveOrPromptSavedChannel(cmdOpts.source, {
    message: 'Select a SOURCE channel to watch live:',
    role: 'source',
    globalOpts,
  });
  const sourceRecord = db.getChannel(Number(sourceDto.channel_id), 'source');
  if (!sourceRecord) {
    throw new CliExitError(`Source channel ${sourceDto.channel_id} could not be loaded.`);
  }

  const { channel: destDto } = await resolveOrPromptSavedChannel(cmdOpts.dest, {
    message: 'Select a DESTINATION channel for live mirroring:',
    role: 'destination',
    globalOpts,
  });
  const destRecord = db.getChannel(Number(destDto.channel_id), 'destination');
  if (!destRecord) {
    throw new CliExitError(`Destination channel ${destDto.channel_id} could not be loaded.`);
  }

  if (sourceRecord.channel_id === destRecord.channel_id) {
    throw new CliExitError('Source and destination channels must be different.', 2);
  }

  const forceRelayByAi = Boolean(cmdOpts.translate || cmdOpts.aiRename);
  const effectiveRelayOnly = Boolean(cmdOpts.relayOnly) || forceRelayByAi;

  if (!globalOpts.yes && !globalOpts.dryRun && interactive && (!cmdOpts.source || !cmdOpts.dest)) {
    const modeLabel = effectiveRelayOnly
      ? 'Whole-Channel Relay'
      : 'Adaptive Native Forward + Protected Wall Relay';
    const confirmed = await p.confirm({
      message: `Start live watch daemon "${sourceRecord.title}" → "${destRecord.title}"${
        topicId ? ` (Topic #${topicId})` : ''
      } using ${modeLabel}?`,
      initialValue: true,
    });
    if (p.isCancel(confirmed) || !confirmed) {
      throw new CliCancelledError('Watch daemon cancelled.');
    }
  }

  const progress = db.loadProgress(sourceRecord.channel_id, destRecord.channel_id);
  const mode = effectiveRelayOnly ? 'whole_channel_relay' : 'adaptive_native_forward';

  if (globalOpts.dryRun) {
    const payload = {
      ok: true,
      dry_run: true,
      daemon: 'watch',
      source_id: String(sourceRecord.channel_id),
      source_title: sourceRecord.title,
      dest_id: String(destRecord.channel_id),
      dest_title: destRecord.title,
      topic_id: topicId ?? null,
      mode,
      rebrand: Boolean(cmdOpts.rebrand),
      cover_override: coverPathOverride || null,
      sync_list: Boolean(cmdOpts.syncList),
      filter: serializeFilterSummary(filter),
      ai_filter: cmdOpts.aiFilter || null,
      ai_fail_mode: cmdOpts.aiFilter ? aiFailMode : null,
      translate: cmdOpts.translate || null,
      ai_rename: Boolean(cmdOpts.aiRename),
      ai_provider: aiConfig ? aiConfig.chat.provider : null,
      ai_model: aiConfig ? aiConfig.chat.model : null,
      current_cursor: progress.cursor,
      already_done: progress.done.size,
      reconnect_interval_ms: 15000,
    };

    if (globalOpts.json) {
      emitJson(payload);
    } else {
      writeLog(
        globalOpts,
        'info',
        `[dry-run] Live watch plan: ${c.bold(sourceRecord.title)} → ${c.bold(destRecord.title)}${
          topicId ? ` | topic: ${c.cyan(`#${topicId}`)}` : ''
        } | mode: ${c.cyan(mode)}`
      );
      writeLog(
        globalOpts,
        'info',
        `[dry-run] Rebrand: ${cmdOpts.rebrand ? 'on' : 'default'} | Sync list: ${
          cmdOpts.syncList ? 'on' : 'off'
        } | Filter active: ${filter.isActive ? 'yes' : 'no'} | Cursor: #${progress.cursor}`
      );
      if (hasAiFlags) {
        writeLog(
          globalOpts,
          'info',
          `[dry-run] AI (${aiConfig?.chat.provider}/${aiConfig?.chat.model}): filter=${
            cmdOpts.aiFilter ? `"${cmdOpts.aiFilter}" (${aiFailMode})` : 'off'
          } | translate=${cmdOpts.translate || 'off'} | ai-rename=${cmdOpts.aiRename ? 'on' : 'off'}`
        );
      }
    }
    return;
  }

  const activeAccounts = db
    .listAccountsRaw()
    .filter((a) => a.account_status !== 'logged_out' && !a.decryption_error);

  if (activeAccounts.length === 0) {
    throw new MissingPrerequisiteError('telegram_account', {
      message: 'No active Telegram accounts found. Sign in first with `mirrorgram auth login`.',
      actionLabel: 'watch a channel live',
    });
  }

  const pool = new Map<string, TelegramClient>();
  const abortController = new AbortController();

  let mirroredCount = 0;
  let filteredOutCount = 0;
  let errorCount = 0;
  let reconnectCount = 0;
  let lastMirroredId = progress.cursor;

  const seenIds = new Set<number>();
  const pendingAlbums = new Map<
    string,
    { ids: number[]; texts: string[]; mediaType: string; timer: ReturnType<typeof setTimeout> }
  >();
  let queue: Promise<void> = Promise.resolve();

  let resolveShutdown: (() => void) | null = null;
  const shutdownPromise = new Promise<void>((resolve) => {
    resolveShutdown = resolve;
  });

  let shuttingDown = false;
  const triggerShutdown = (sigName: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    writeLog(
      globalOpts,
      'warn',
      `Received ${sigName} — flushing SQLite cursors and stopping live watch daemon cleanly...`
    );
    abortController.abort();
    for (const pending of pendingAlbums.values()) {
      clearTimeout(pending.timer);
    }
    pendingAlbums.clear();
    resolveShutdown?.();
  };

  const onSigInt = () => triggerShutdown('SIGINT');
  const onSigTerm = () => triggerShutdown('SIGTERM');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  let lastLogCount = jobManager.getState().logs.length;
  const unsubLogs = jobManager.subscribe((state) => {
    if (state.logs.length > lastLogCount) {
      for (const entry of state.logs.slice(lastLogCount)) {
        writeLog(globalOpts, entry.level, entry.message);
      }
      lastLogCount = state.logs.length;
    }
  });

  let reconnectTimer: ReturnType<typeof setInterval> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let pollInFlight = false;
  let lastSeenChannelId = 0;
  let readerClient: TelegramClient | null = null;
  let cachedRoles: Awaited<ReturnType<typeof discoverRolesForPair>> | null = null;
  let eventHandler: ((event: NewMessageEvent) => void) | null = null;
  let eventBuilder: NewMessage | null = null;

  const captionTransform =
    cmdOpts.translate && aiConfig
      ? async (caption: string, _msg: Api.Message, hasMedia: boolean) =>
          translateCaptionPreservingTokens({
            text: caption,
            targetLanguage: cmdOpts.translate!,
            maxLength: hasMedia ? 1024 : 4096,
            config: aiConfig!,
          })
      : undefined;

  const filenameTransform =
    cmdOpts.aiRename && aiConfig
      ? async (origName: string, caption: string) =>
          suggestSafeDocumentFilename({
            originalName: origName,
            caption,
            config: aiConfig!,
          })
      : undefined;

  const enqueueMirrorRange = (
    startId: number,
    endId: number,
    sourceRec: RawChannelRecord,
    combinedText = '',
    mediaType = 'text'
  ) => {
    queue = queue
      .then(async () => {
        if (abortController.signal.aborted) return;

        if (cmdOpts.aiFilter && aiConfig) {
          const aiDecision = await evaluateAiWatchFilter({
            criteria: cmdOpts.aiFilter,
            failMode: aiFailMode,
            text: combinedText,
            mediaType,
            config: aiConfig,
          });
          if (!aiDecision.allow) {
            filteredOutCount++;
            writeLog(
              globalOpts,
              aiDecision.errored ? 'warn' : 'info',
              `AI filter skipped #${startId}: ${aiDecision.reason}`
            );
            return;
          }
          if (aiDecision.errored) {
            writeLog(globalOpts, 'warn', `AI filter allow-on-error #${startId}: ${aiDecision.reason}`);
          }
        }

        writeLog(
          globalOpts,
          'info',
          `Mirroring live post ${startId === endId ? `#${startId}` : `#${startId}–#${endId}`} → ${c.bold(
            destRecord.title
          )}${topicId ? ` (Topic #${topicId})` : ''}...`
        );
        const runMirror = async () =>
          runBackupJob({
            sourceId: sourceRec.channel_id,
            destId: destRecord.channel_id,
            sourceChannel: sourceRec,
            destChannel: destRecord,
            signal: abortController.signal,
            range: { start: startId, end: endId },
            topicId,
            relayOnly: effectiveRelayOnly,
            rebrandOverride: cmdOpts.rebrand ? true : undefined,
            coverPathOverride,
            syncList: Boolean(cmdOpts.syncList),
            filter: filter.isActive ? filter : undefined,
            sharedPool: pool,
            prediscoveredRoles: cachedRoles ?? undefined,
            skipHeadCount: true,
            captionTransform,
            filenameTransform,
          });
        try {
          let outcomeSummary: string;
          try {
            outcomeSummary = await runMirror();
          } catch (firstErr) {
            const firstMsg = firstErr instanceof Error ? firstErr.message : String(firstErr);
            if (/CHANNEL_INVALID|AUTH_KEY|CONNECTION/i.test(firstMsg) && !abortController.signal.aborted) {
              cachedRoles = await discoverRolesForPair(sourceRec, destRecord, pool).catch(() => null);
              outcomeSummary = await runMirror();
            } else {
              throw firstErr;
            }
          }
          if (/^Paused\b/i.test(outcomeSummary)) {
            errorCount++;
            writeLog(globalOpts, 'warn', `Live mirror paused for #${startId}–#${endId}: ${outcomeSummary}`);
            if (globalOpts.json) {
              process.stdout.write(
                `${JSON.stringify({
                  event: 'error',
                  start_id: startId,
                  end_id: endId,
                  error: outcomeSummary,
                  timestamp: new Date().toISOString(),
                })}\n`
              );
            }
            return;
          }
          mirroredCount += endId - startId + 1;
          lastMirroredId = Math.max(lastMirroredId, endId);
          db.flush();
          writeLog(
            globalOpts,
            'success',
            `Mirrored live post ${startId === endId ? `#${startId}` : `#${startId}–#${endId}`} → ${c.bold(
              destRecord.title
            )}.`
          );
          if (globalOpts.json) {
            process.stdout.write(
              `${JSON.stringify({
                event: 'mirrored',
                start_id: startId,
                end_id: endId,
                topic_id: topicId ?? null,
                summary: outcomeSummary,
                timestamp: new Date().toISOString(),
              })}\n`
            );
          }
        } catch (err) {
          if (abortController.signal.aborted) return;
          errorCount++;
          const msg = err instanceof Error ? err.message : String(err);
          writeLog(globalOpts, 'error', `Live mirror failed for #${startId}–#${endId}: ${msg}`);
          if (globalOpts.json) {
            process.stdout.write(
              `${JSON.stringify({
                event: 'error',
                start_id: startId,
                end_id: endId,
                error: msg,
                timestamp: new Date().toISOString(),
              })}\n`
            );
          }
        }
      })
      .catch(() => {});
  };

  try {
    const reader = await withSpinner(
      `Connecting watch listener to "${sourceRecord.title}"...`,
      () =>
        findWorkingAccountForChannel(String(sourceRecord.channel_id), {
          requireCanPost: false,
          pool,
          persist: false,
          channelType: 'source',
        }),
      { json: globalOpts.json, color: globalOpts.color }
    );
    readerClient = reader.client;

    const targetRawChannelId = String(rawChannelIdFromMarked(Number(sourceRecord.channel_id)));
    const handleWatchMessage = (msg: Api.Message) => {
      try {
        if (abortController.signal.aborted) return;
        if (!(msg instanceof Api.Message)) return;
        if (!(msg.peerId instanceof Api.PeerChannel)) return;
        if (String(msg.peerId.channelId) !== targetRawChannelId) return;
        if (seenIds.has(msg.id)) return;
        seenIds.add(msg.id);
        if (msg.id > lastSeenChannelId) lastSeenChannelId = msg.id;

        const meta = extractFilterableFromTelegramMessage(msg);
        const decision = evaluateWatchIncomingMessage(meta, filter, {
          topicId,
          relayOnly: effectiveRelayOnly,
          rebrand: cmdOpts.rebrand,
          syncList: cmdOpts.syncList,
        });

        if (!decision.accepted) {
          filteredOutCount++;
          writeLog(
            globalOpts,
            'info',
            `Skipped incoming post #${msg.id} [${meta.type}] (did not match filter).`
          );
          return;
        }

        const groupedId = msg.groupedId ? String(msg.groupedId) : null;
        if (groupedId) {
          const existing = pendingAlbums.get(groupedId);
          if (existing) {
            clearTimeout(existing.timer);
            existing.ids.push(msg.id);
            if (meta.caption) existing.texts.push(meta.caption);
            existing.timer = setTimeout(() => {
              pendingAlbums.delete(groupedId);
              const minId = Math.min(...existing.ids);
              const maxId = Math.max(...existing.ids);
              enqueueMirrorRange(
                minId,
                maxId,
                sourceRecord,
                existing.texts.join('\n'),
                existing.mediaType
              );
            }, 500);
          } else {
            const ids = [msg.id];
            const texts = meta.caption ? [meta.caption] : [];
            const timer = setTimeout(() => {
              pendingAlbums.delete(groupedId);
              const minId = Math.min(...ids);
              const maxId = Math.max(...ids);
              enqueueMirrorRange(minId, maxId, sourceRecord, texts.join('\n'), meta.type);
            }, 500);
            pendingAlbums.set(groupedId, { ids, texts, mediaType: meta.type, timer });
          }
        } else {
          enqueueMirrorRange(msg.id, msg.id, sourceRecord, meta.caption || '', meta.type);
        }
      } catch (err) {
        errorCount++;
        const msgText = err instanceof Error ? err.message : String(err);
        writeLog(globalOpts, 'error', `Watch event handler error: ${msgText}`);
      }
    };

    eventBuilder = new NewMessage({});
    eventHandler = (event: NewMessageEvent) => {
      try {
        const msg = event.message;
        if (!(msg instanceof Api.Message)) return;
        if (!(msg.peerId instanceof Api.PeerChannel)) return;
        if (String(msg.peerId.channelId) !== targetRawChannelId) return;
        handleWatchMessage(msg);
      } catch (err) {
        errorCount++;
        const msgText = err instanceof Error ? err.message : String(err);
        writeLog(globalOpts, 'error', `Watch event handler error: ${msgText}`);
      }
    };

    readerClient.addEventHandler(eventHandler, eventBuilder);

    // Prime Telegram's MTProto update stream so real-time pushes begin immediately on fresh sessions.
    await readerClient.getMe(true).catch(() => {});
    await readerClient.invoke(new Api.updates.GetState()).catch(() => {});

    // Pre-discover channel roles once over the shared warm pool so live posts mirror immediately
    // without spawning/disconnecting fresh MTProto sessions per message.
    try {
      cachedRoles = await discoverRolesForPair(sourceRecord, destRecord, pool);
    } catch {
      cachedRoles = null;
    }

    // Resolve the source InputPeerChannel and establish a baseline message ID for reliable fallback polling
    // (guarantees live mirroring within ~2.5s even when Telegram throttles channel push updates).
    let sourceInputPeer: Api.InputPeerChannel | null = null;
    try {
      const resolvedSrc = await resolveChannelForAccount(readerClient, reader.account, sourceRecord);
      sourceInputPeer = resolvedSrc.peer;
      const baseline = await readerClient.invoke(
        new Api.messages.GetHistory({
          peer: sourceInputPeer,
          limit: 1,
        })
      );
      if ('messages' in baseline && Array.isArray(baseline.messages)) {
        for (const m of baseline.messages) {
          if (m instanceof Api.Message && m.id > lastSeenChannelId) {
            lastSeenChannelId = m.id;
            seenIds.add(m.id);
          }
        }
      }
    } catch {
      sourceInputPeer = null;
    }

    if (sourceInputPeer) {
      const pollPeer = sourceInputPeer;
      pollTimer = setInterval(async () => {
        if (pollInFlight || abortController.signal.aborted || !readerClient?.connected) return;
        pollInFlight = true;
        try {
          const hist = await readerClient.invoke(
            new Api.messages.GetHistory({
              peer: pollPeer,
              limit: 20,
              minId: lastSeenChannelId,
            })
          );
          if ('messages' in hist && Array.isArray(hist.messages) && hist.messages.length > 0) {
            const incoming = hist.messages
              .filter((m): m is Api.Message => m instanceof Api.Message && m.id > lastSeenChannelId)
              .sort((a, b) => a.id - b.id);
            for (const m of incoming) {
              handleWatchMessage(m);
            }
          }
        } catch {
          // Transient poll errors are retried on the next tick; reconnect loop handles dropped sockets.
        } finally {
          pollInFlight = false;
        }
      }, 2500);
      pollTimer.unref();
    }

    // Reconnect resilience loop
    reconnectTimer = setInterval(async () => {
      if (abortController.signal.aborted || !readerClient) return;
      if (!readerClient.connected) {
        try {
          writeLog(globalOpts, 'warn', 'Telegram watch connection dropped — attempting reconnect...');
          await readerClient.connect();
          await readerClient.invoke(new Api.updates.GetState()).catch(() => {});
          reconnectCount++;
          writeLog(globalOpts, 'success', 'Telegram watch listener reconnected.');
        } catch (err) {
          writeLog(
            globalOpts,
            'warn',
            `Reconnect retry failed: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }, 15000);
    reconnectTimer.unref();

    if (globalOpts.json) {
      process.stdout.write(
        `${JSON.stringify({
          event: 'ready',
          ok: true,
          daemon: 'watch',
          source_id: String(sourceRecord.channel_id),
          source_title: sourceRecord.title,
          dest_id: String(destRecord.channel_id),
          dest_title: destRecord.title,
          topic_id: topicId ?? null,
          mode,
          baseline_id: lastSeenChannelId,
          timestamp: new Date().toISOString(),
        })}\n`
      );
    } else {
      writeLog(
        globalOpts,
        'success',
        `Watching ${c.bold(sourceRecord.title)} → ${c.bold(destRecord.title)}${
          topicId ? ` (Topic #${topicId})` : ''
        }. Press Ctrl+C to stop cleanly.`
      );
    }

    await shutdownPromise;
    await queue;
  } finally {
    if (pollTimer) clearInterval(pollTimer);
    if (reconnectTimer) clearInterval(reconnectTimer);
    if (readerClient && eventHandler && eventBuilder) {
      try {
        readerClient.removeEventHandler(eventHandler, eventBuilder);
      } catch {
        // Ignore handler removal errors during shutdown
      }
    }
    unsubLogs();
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    for (const client of pool.values()) {
      await client.disconnect().catch(() => {});
    }
    db.flush();
  }

  const summaryPayload = {
    ok: true,
    daemon: 'watch',
    stopped_cleanly: true,
    source_id: String(sourceRecord.channel_id),
    source_title: sourceRecord.title,
    dest_id: String(destRecord.channel_id),
    dest_title: destRecord.title,
    topic_id: topicId ?? null,
    mirrored_count: mirroredCount,
    filtered_out_count: filteredOutCount,
    error_count: errorCount,
    reconnect_count: reconnectCount,
    last_cursor: lastMirroredId,
  };

  if (globalOpts.json) {
    emitJson(summaryPayload);
  } else {
    writeLog(
      globalOpts,
      'success',
      `Watch daemon stopped cleanly | mirrored: ${mirroredCount} | filtered: ${filteredOutCount} | errors: ${errorCount}`
    );
  }
}

export function registerWatchStartCommand(watchCmd: Command): void {
  const startCmd = watchCmd
    .command('start')
    .description('Start the real-time live mirror daemon for a source → destination pair');

  attachWatchOptions(startCmd).action(executeWatchAction);
}
