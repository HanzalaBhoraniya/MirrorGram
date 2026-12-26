import * as p from '@clack/prompts';
import type { Command } from 'commander';
import fs from 'fs';
import path from 'path';
import type { TelegramClient } from 'telegram';
import {
  type BackupDryRunReport,
  runBackupJob,
} from '../../../server/backupEngine.ts';
import type { RawChannelRecord } from '../../../server/db.ts';
import {
  isJpegBuffer,
  isWithinThumbnailLimit,
  MAX_THUMBNAIL_BYTES,
} from '../../../server/imageValidation.ts';
import { jobManager } from '../../../server/jobManager.ts';
import { findWorkingAccountForChannel } from '../../../server/telegramClient.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  attachFilterOptions,
  compileMessageFilter,
  serializeFilterSummary,
  type FilterCliOptions,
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
import {
  createByteProgress,
  createItemProgress,
  printScorecard,
  withSpinner,
  type ByteProgressHandle,
} from '../../core/progress.ts';
import {
  parseChannelInput,
  resolveChannelTarget,
  resolveOrPromptSavedChannel,
} from '../../core/resolver.ts';

export interface MessageRange {
  start: number;
  end: number;
}

/**
 * Parses a `--range` flag such as `120-450`, `120:450`, `120..450`, or a single ID `42`.
 */
export function parseMessageRange(raw: string): MessageRange {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new CliExitError('`--range` cannot be empty. Example: `--range 120-450`.', 2);
  }

  if (/^\d+$/.test(trimmed)) {
    const id = Number(trimmed);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new CliExitError(`Invalid message ID in --range: "${raw}". Must be >= 1.`, 2);
    }
    return { start: id, end: id };
  }

  const match = trimmed.match(/^(\d+)\s*(?:-|:|\.\.)\s*(\d+)$/);
  if (!match) {
    throw new CliExitError(
      `Invalid --range "${raw}". Expected <start-end> (for example --range 120-450).`,
      2
    );
  }

  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < 1) {
    throw new CliExitError(`Invalid --range "${raw}". Start and end IDs must be positive integers.`, 2);
  }
  if (start > end) {
    throw new CliExitError(
      `Invalid --range "${raw}". Start ID (${start}) must be less than or equal to End ID (${end}).`,
      2
    );
  }

  return { start, end };
}

export function parseTopicId(raw: string): number {
  const trimmed = String(raw || '').trim();
  const n = Number(trimmed);
  if (!trimmed || !Number.isSafeInteger(n) || n < 1) {
    throw new CliExitError(
      `Invalid --topic "${raw}". Expected a positive integer Forum Topic ID (e.g. --topic 42).`,
      2
    );
  }
  return n;
}

interface BackupRunCmdOptions extends FilterCliOptions {
  source?: string;
  dest?: string;
  url?: string;
  range?: string;
  topic?: string;
  relayOnly?: boolean;
  rebrand?: boolean;
  cover?: string;
  syncList?: boolean;
  offline?: boolean;
}

export function registerBackupRunCommand(backupCmd: Command): void {
  const runCmd = backupCmd
    .command('run')
    .description('Run adaptive native forwarding + noforwards protected relay from source to destination')
    .option('-s, --source <channel>', 'Source channel (ID, @username, t.me link, or fuzzy title)')
    .option('-d, --dest <channel>', 'Destination channel (ID, @username, t.me link, or fuzzy title)')
    .option('-u, --url <t.me_link>', 'Direct t.me channel or post link without requiring prior DB registration')
    .option('--range <start-end>', 'Only transfer messages within an inclusive ID range (e.g. 120-450)')
    .option('--topic <topic_id>', 'Post messages into a specific Telegram Supergroup Forum Topic ID')
    .option('--relay-only', 'Force download/re-upload relay mode instead of native forwarding')
    .option('--rebrand', 'Enable caption rebranding for this backup run')
    .option('--cover <path>', 'Path to a custom JPEG video cover image for this run')
    .option('--sync-list', 'Explicitly sync linked Image List Channel after backup completes')
    .option('--offline', 'Skip live Telegram scan when combined with --dry-run');

  attachFilterOptions(runCmd).action(async (cmdOpts: BackupRunCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);
      const filter = compileMessageFilter(cmdOpts);

      let range: MessageRange | undefined;
      if (cmdOpts.range !== undefined) {
        range = parseMessageRange(cmdOpts.range);
      }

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

      const sourceRaw = cmdOpts.url?.trim() || cmdOpts.source?.trim();
      let sourceRecord: RawChannelRecord | null = null;
      let externalSourceLocator: string | null = null;

      if (sourceRaw) {
        const parsed = parseChannelInput(sourceRaw);
        if (!range && 'messageId' in parsed && parsed.messageId) {
          range = { start: parsed.messageId, end: parsed.messageId };
        }
        const res = resolveChannelTarget(sourceRaw, { role: 'source' });
        if (res.matched) {
          sourceRecord = db.getChannel(Number(res.channel.channel_id), 'source');
        } else if (res.ambiguous) {
          const picked = await resolveOrPromptSavedChannel(sourceRaw, {
            message: 'Select the source channel:',
            role: 'source',
            globalOpts,
          });
          sourceRecord = db.getChannel(Number(picked.channel.channel_id), 'source');
        } else if (cmdOpts.url || res.externalLocator) {
          externalSourceLocator = res.externalLocator || sourceRaw;
        } else {
          throw new CliExitError(
            `No saved source channel matching "${sourceRaw}" was found. Pass -u <t.me_link> for unregistered channels or run \`mirrorgram channel list\`.`
          );
        }
      } else {
        const picked = await resolveOrPromptSavedChannel(undefined, {
          message: 'Select a SOURCE channel to back up:',
          role: 'source',
          globalOpts,
        });
        sourceRecord = db.getChannel(Number(picked.channel.channel_id), 'source');
      }

      const { channel: destDto } = await resolveOrPromptSavedChannel(cmdOpts.dest, {
        message: 'Select a DESTINATION channel:',
        role: 'destination',
        globalOpts,
      });
      const destRecord = db.getChannel(Number(destDto.channel_id), 'destination');
      if (!destRecord) {
        throw new CliExitError(`Destination channel ${destDto.channel_id} could not be loaded.`);
      }

      if (sourceRecord && sourceRecord.channel_id === destRecord.channel_id) {
        throw new CliExitError('Source and destination channels must be different.', 2);
      }

      // Interactive mode confirmation when flags were omitted
      if (!globalOpts.yes && !globalOpts.dryRun && interactive && (!cmdOpts.source && !cmdOpts.url || !cmdOpts.dest)) {
        const modeLabel = cmdOpts.relayOnly
          ? 'Whole-Channel Relay (--relay-only)'
          : 'Adaptive Native Forward + Protected Wall Relay';
        const confirmed = await p.confirm({
          message: `Start backup "${sourceRecord?.title || externalSourceLocator}" → "${destRecord.title}" using ${modeLabel}${
            range ? ` (range #${range.start}–#${range.end})` : ''
          }?`,
          initialValue: true,
        });
        if (p.isCancel(confirmed) || !confirmed) {
          throw new CliCancelledError('Backup cancelled.');
        }
      }

      // Offline / quick dry-run fallback helper (never mutates Telegram or SQLite)
      const emitLocalDryRun = (reason?: string) => {
        const srcId = sourceRecord ? sourceRecord.channel_id : null;
        const progress = srcId !== null ? db.loadProgress(srcId, destRecord.channel_id) : { done: new Set<number>(), cursor: 0 };
        const rangeTotal = range ? range.end - range.start + 1 : null;
        const alreadyInRange =
          range !== undefined
            ? [...progress.done].filter((id) => id >= range!.start && id <= range!.end).length
            : progress.done.size;
        const estimatedPending = rangeTotal !== null ? Math.max(0, rangeTotal - alreadyInRange) : 0;

        const report = {
          dry_run: true,
          live_scan: false,
          note: reason || 'Offline dry-run estimate from tele_manager.db (no Telegram network call).',
          source_id: srcId !== null ? String(srcId) : null,
          source_locator: externalSourceLocator || sourceRecord?.title || sourceRaw,
          dest_id: String(destRecord.channel_id),
          dest_title: destRecord.title,
          mode: cmdOpts.relayOnly ? 'whole_channel_relay' : 'adaptive_native_forward',
          range: range ?? null,
          topic_id: topicId ?? null,
          filter: serializeFilterSummary(filter),
          rebrand: Boolean(cmdOpts.rebrand),
          cover_override: coverPathOverride || null,
          sync_list: cmdOpts.syncList ?? true,
          resume_from_id: range ? Math.max(0, range.start - 1) : progress.cursor,
          already_done: progress.done.size,
          normal_pending: cmdOpts.relayOnly ? 0 : estimatedPending,
          protected_pending: cmdOpts.relayOnly ? estimatedPending : 0,
          total_pending: estimatedPending,
        };

        if (globalOpts.json) {
          emitJson(report);
        } else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] ${c.bold(String(report.source_locator))} → ${c.bold(report.dest_title)} | mode: ${c.cyan(report.mode)}${
              range ? ` | range: #${range.start}–#${range.end}` : ''
            }`
          );
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Resume offset: #${report.resume_from_id} | already done: ${report.already_done} | estimated pending: ${report.normal_pending} normal, ${report.protected_pending} protected.`
          );
        }
      };

      const activeAccounts = db
        .listAccountsRaw()
        .filter((a) => a.account_status !== 'logged_out' && !a.decryption_error);

      if (globalOpts.dryRun && (cmdOpts.offline || activeAccounts.length === 0)) {
        emitLocalDryRun(
          cmdOpts.offline
            ? 'Offline dry-run requested.'
            : 'No active Telegram accounts available for live scan; showing local dry-run plan.'
        );
        return;
      }

      // Resolve external -u source ephemerally without requiring prior DB registration
      if (!sourceRecord && externalSourceLocator) {
        const pool = new Map<string, TelegramClient>();
        try {
          const found = await withSpinner(
            `Resolving unregistered source "${externalSourceLocator}"...`,
            () =>
              findWorkingAccountForChannel(externalSourceLocator!, {
                requireCanPost: false,
                pool,
                persist: false,
                channelType: 'source',
              }),
            { json: globalOpts.json, color: globalOpts.color }
          );
          sourceRecord = found.channel;
        } catch (err) {
          if (globalOpts.dryRun) {
            emitLocalDryRun(
              `Live Telegram scan unavailable (${err instanceof Error ? err.message : String(err)}); showing local dry-run plan.`
            );
            return;
          }
          throw err;
        } finally {
          for (const client of pool.values()) {
            await client.disconnect().catch(() => {});
          }
        }
      }

      if (!sourceRecord) {
        throw new CliExitError('Could not resolve source channel.');
      }

      const abortController = new AbortController();
      const onSigInt = () => {
        writeLog(globalOpts, 'warn', 'Stopping backup safely and preserving verified progress...');
        abortController.abort();
      };
      process.on('SIGINT', onSigInt);

      const backupStartedAt = Date.now();
      let lastLogCount = jobManager.getState().logs.length;
      let backupBar: ReturnType<typeof createItemProgress> | null = null;
      let relayByteBar: ByteProgressHandle | null = null;
      let relayByteKey: string | null = null;
      let lastFloodUntil = 0;
      let floodTimer: ReturnType<typeof setInterval> | null = null;
      const clearFloodTimer = () => {
        if (floodTimer) {
          clearInterval(floodTimer);
          floodTimer = null;
        }
      };
      const SPOTLIGHT_RELAY_THRESHOLD_BYTES = 5 * 1024 * 1024;
      const clearRelayByteBar = () => {
        if (relayByteBar) {
          relayByteBar.clear();
          relayByteBar = null;
          relayByteKey = null;
        }
      };

      const unsub = jobManager.subscribe((state) => {
        if (!globalOpts.json && state.status === 'running') {
          if (state.flood_wait_until && state.flood_wait_until > Date.now()) {
            clearRelayByteBar();
            if (state.overall_total && state.overall_total > 0 && !backupBar) {
              backupBar = createItemProgress('Backup', state.overall_total, {
                json: globalOpts.json,
                color: globalOpts.color,
              });
            }
            if (state.flood_wait_until !== lastFloodUntil) {
              lastFloodUntil = state.flood_wait_until;
              clearFloodTimer();
              const label = state.flood_label || 'Telegram FloodWait';
              const tickWait = () => {
                const rem = Math.ceil((lastFloodUntil - Date.now()) / 1000);
                if (rem <= 0) {
                  clearFloodTimer();
                  return;
                }
                backupBar?.renderPause(label, rem);
              };
              tickWait();
              if (process.stderr.isTTY) {
                floodTimer = setInterval(tickWait, 1000);
                if (typeof floodTimer.unref === 'function') floodTimer.unref();
              }
            }
          } else {
            clearFloodTimer();
            lastFloodUntil = 0;
            const activeTransfer =
              state.download_progress &&
              state.download_progress.bytes_total >= SPOTLIGHT_RELAY_THRESHOLD_BYTES
                ? { kind: 'dl' as const, data: state.download_progress }
                : state.upload_progress &&
                    state.upload_progress.bytes_total >= SPOTLIGHT_RELAY_THRESHOLD_BYTES
                  ? { kind: 'ul' as const, data: state.upload_progress }
                  : null;

            if (activeTransfer) {
              const key = `${activeTransfer.kind}:${activeTransfer.data.label}:${activeTransfer.data.file_name}`;
              if (relayByteKey !== key) {
                clearRelayByteBar();
                backupBar?.clear();
                relayByteKey = key;
                const actionTag = activeTransfer.kind === 'dl' ? 'DL' : 'UL';
                relayByteBar = createByteProgress(
                  `${actionTag} ${activeTransfer.data.file_name || activeTransfer.data.label}`,
                  activeTransfer.data.bytes_total,
                  {
                    json: globalOpts.json,
                    color: globalOpts.color,
                    spotlight: true,
                  }
                );
              }
              relayByteBar?.update(activeTransfer.data.bytes_done);
            } else {
              if (relayByteBar) {
                relayByteBar.finish();
                relayByteBar = null;
                relayByteKey = null;
              }
              if (state.overall_total && state.overall_total > 0 && !backupBar) {
                backupBar = createItemProgress('Backup', state.overall_total, {
                  json: globalOpts.json,
                  color: globalOpts.color,
                });
              }
              if (backupBar) {
                const detail =
                  state.download_progress && state.download_progress.bytes_total > 0
                    ? `dl ${Math.round((state.download_progress.bytes_done * 100) / state.download_progress.bytes_total)}%`
                    : state.upload_progress && state.upload_progress.bytes_total > 0
                      ? `ul ${Math.round((state.upload_progress.bytes_done * 100) / state.upload_progress.bytes_total)}%`
                      : state.phase;
                backupBar.set(state.overall_done, detail);
              }
            }
          }
        }
        if (state.logs.length > lastLogCount) {
          for (const entry of state.logs.slice(lastLogCount)) {
            if (relayByteBar) clearRelayByteBar();
            writeLog(globalOpts, entry.level, entry.message);
          }
          lastLogCount = state.logs.length;
        }
      });

      try {
        let dryRunReport: BackupDryRunReport | null = null;
        const summary = await runBackupJob({
          sourceId: sourceRecord.channel_id,
          destId: destRecord.channel_id,
          sourceChannel: sourceRecord,
          destChannel: destRecord,
          signal: abortController.signal,
          range,
          relayOnly: Boolean(cmdOpts.relayOnly),
          rebrandOverride: cmdOpts.rebrand ? true : undefined,
          coverPathOverride,
          syncList: cmdOpts.syncList,
          dryRun: globalOpts.dryRun,
          topicId,
          filter: filter.isActive ? filter : undefined,
          onDryRunReport: (r) => {
            dryRunReport = r;
          },
        });

        if (globalOpts.dryRun && dryRunReport) {
          const r = dryRunReport as BackupDryRunReport;
          if (globalOpts.json) {
            emitJson({ dry_run: true, live_scan: true, ...r });
          } else {
            writeLog(
              globalOpts,
              'info',
              `[dry-run] ${c.bold(r.source_title)} → ${c.bold(r.dest_title)} | mode: ${c.cyan(r.mode)}`
            );
            writeLog(
              globalOpts,
              'success',
              `Pending messages: ${c.bold(String(r.total_pending))} (${c.green(String(r.normal_pending))} normal, ${c.yellow(String(r.protected_pending))} protected/relay) | already done: ${r.already_done}`
            );
          }
          return;
        }

        const finalState = jobManager.getState();
        const payload = {
          ok: finalState.status !== 'failed' && finalState.status !== 'paused_uncertain',
          status: finalState.status,
          source_id: String(sourceRecord.channel_id),
          dest_id: String(destRecord.channel_id),
          range: range ?? null,
          forwarded_count: finalState.forwarded_count,
          relayed_count: finalState.relayed_count,
          skipped_count: finalState.skipped_count,
          flood_count: finalState.flood_count,
          summary,
        };

        if (globalOpts.json) {
          emitJson(payload);
        } else {
          printScorecard({
            title: 'Backup',
            saved: finalState.forwarded_count + finalState.relayed_count,
            skipped: finalState.skipped_count,
            failed: finalState.status === 'paused_uncertain' || finalState.status === 'failed' ? 1 : 0,
            elapsedMs: Date.now() - backupStartedAt,
            json: globalOpts.json,
            color: globalOpts.color,
          });
          if (finalState.status === 'paused_uncertain') {
            writeLog(globalOpts, 'warn', summary);
          }
        }

        if (finalState.status === 'paused_uncertain') {
          throw new CliExitError(
            summary,
            2,
            globalOpts.json ? { alreadyEmittedJson: true } : undefined
          );
        }
      } catch (err) {
        if (globalOpts.dryRun && !(err instanceof CliExitError)) {
          emitLocalDryRun(
            `Live Telegram scan unavailable (${err instanceof Error ? err.message : String(err)}); showing local dry-run plan.`
          );
          return;
        }
        throw err;
      } finally {
        clearFloodTimer();
        clearRelayByteBar();
        (backupBar as ReturnType<typeof createItemProgress> | null)?.clear();
        unsub();
        process.off('SIGINT', onSigInt);
      }
    });
}
