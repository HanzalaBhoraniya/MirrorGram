import * as p from '@clack/prompts';
import type { Command } from 'commander';
import fs from 'fs';
import path from 'path';
import type { TelegramClient } from 'telegram';
import {
  type BackupDryRunReport,
  type BackupProgressEvent,
  type BackupRunStats,
  runBackupJob,
} from '../../../server/backupEngine.ts';
import type { RawChannelRecord } from '../../../server/db.ts';
import {
  isJpegBuffer,
  isWithinThumbnailLimit,
  MAX_THUMBNAIL_BYTES,
} from '../../../server/imageValidation.ts';
import { jobManager } from '../../../server/jobManager.ts';
import { redactText } from '../../../server/paths.ts';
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
  formatBytes,
  formatElapsed,
  formatEta,
  formatSpeed,
  supportsOscProgress,
  truncatePlain,
  truncatePlainAscii,
  withSpinner,
  type ProgressStreamLike,
} from '../../core/progress.ts';
import { registerGlobalRestore } from '../../core/terminal_caps.ts';
import {
  parseChannelInput,
  resolveChannelTarget,
  resolveOrPromptSavedChannel,
} from '../../core/resolver.ts';

export interface BackupProgressReporterOptions {
  stream?: ProgressStreamLike;
  json?: boolean;
  color?: boolean;
  columns?: number;
  now?: () => number;
  throttleMs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface BackupProgressReporter {
  handle: (event: BackupProgressEvent) => void;
  log: (level: 'info' | 'warn' | 'error' | 'success', message: string) => void;
  finish: (stats: BackupRunStats) => void;
  dispose: () => void;
}

function formatPhaseSec(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

/**
 * Live stderr progress reporter for `mirrorgram backup run` (both `--relay-only`
 * and adaptive forwarding). Strictly writes to stderr, clears the active bar
 * before printing any milestone/log line, honors narrow widths (e.g. 48 cols on Termux),
 * emits zero ANSI escapes on non-TTY/`--no-color`, emits zero output on `--json`,
 * and always restores the terminal cursor + clears OSC 9;4 on exit or Ctrl+C.
 */
export function createBackupProgressReporter(
  opts: BackupProgressReporterOptions = {}
): BackupProgressReporter {
  const stream = opts.stream ?? process.stderr;
  const env = opts.env ?? process.env;
  const json = Boolean(opts.json);
  const isTty = Boolean(stream.isTTY);
  const noColorEnv = env.NO_COLOR !== undefined && env.NO_COLOR !== '';
  const color = !json && isTty && env.TERM !== 'dumb' && opts.color !== false && !noColorEnv;
  const interactive = color;
  const unicode = interactive && env.TERM !== 'dumb';
  const osc = !json && interactive && supportsOscProgress(env, isTty);
  const now = opts.now ?? (() => Date.now());
  const throttleMs = Math.max(16, opts.throttleMs ?? 100);
  const startedAt = now();

  const cOk = color ? '\x1b[32m' : '';
  const cWarn = color ? '\x1b[33m' : '';
  const cErr = color ? '\x1b[31m' : '';
  const cSky = color ? '\x1b[36m' : '';
  const cDim = color ? '\x1b[90m' : '';
  const cReset = color ? '\x1b[0m' : '';
  const gCheck = unicode ? '✓' : 'OK';
  const gCross = unicode ? '✗' : 'ERR';
  const gDot = unicode ? '•' : '*';
  const gSep = unicode ? '·' : '-';
  const gArrow = unicode ? '→' : '->';
  const gSwap = unicode ? '↻' : '>';

  let activeLineVisible = false;
  let lastActivePlain = '';
  let cursorHidden = false;
  let disposed = false;
  let lastDrawAt = -Infinity;
  let lastRenderedPhaseKey = '';
  let doneCount = 0;
  let totalCount = 0;
  let lastPlainMilestoneKey = '';
  let lastActiveEvent: Extract<BackupProgressEvent, { type: 'phase' }> | null = null;

  const getCols = () => {
    const raw = opts.columns ?? stream.columns ?? 80;
    return Math.max(24, Number.isFinite(raw) ? Math.floor(raw) : 80);
  };

  const truncate = (text: string, maxCols: number) =>
    unicode ? truncatePlain(text, maxCols) : truncatePlainAscii(text, maxCols);

  const writeOsc = (state: 0 | 1 | 2 | 3, value: number) => {
    if (!osc) return;
    stream.write(`\x1b]9;4;${state};${Math.max(0, Math.min(100, Math.round(value)))}\x07`);
  };

  const clearActiveBar = () => {
    if (interactive && activeLineVisible) {
      stream.write('\r\x1b[K');
      activeLineVisible = false;
    }
  };

  const restoreTerminal = () => {
    if (disposed) return;
    disposed = true;
    clearActiveBar();
    if (interactive && cursorHidden) {
      stream.write('\x1b[?25h');
      cursorHidden = false;
    }
    writeOsc(0, 0);
  };

  registerGlobalRestore(restoreTerminal);

  const printLine = (line: string, redrawActive = false) => {
    if (json || disposed) return;
    clearActiveBar();
    stream.write(`${line}\n`);
    if (redrawActive && interactive && lastActiveEvent) {
      renderPhase(lastActiveEvent, true);
    }
  };

  const renderPhase = (ev: Extract<BackupProgressEvent, { type: 'phase' }>, force: boolean) => {
    if (json || disposed) return;
    lastActiveEvent = ev;
    if (ev.total > 0) totalCount = ev.total;

    const currentDone = Math.max(doneCount, ev.index - 1);
    const total = ev.total || totalCount;
    const remaining = total > 0 ? Math.max(0, total - currentDone) : 0;
    const overallPct = total > 0 ? Math.min(99, Math.floor((currentDone * 100) / total)) : 0;
    const phaseKey =
      ev.phase === 'paused'
        ? `paused:${ev.waitRemainingSec ?? 0}`
        : `${ev.phase}:${ev.msgId}`;
    const t = now();
    if (!force && phaseKey === lastRenderedPhaseKey && t - lastDrawAt < throttleMs) {
      return;
    }
    lastDrawAt = t;
    lastRenderedPhaseKey = phaseKey;

    const cols = getCols();
    const compact = cols < 64;
    const elapsedMs = Math.max(0, t - startedAt);
    const elapsedStr = formatElapsed(elapsedMs);
    const safeName = redactText(ev.fileName || `msg_${ev.msgId}`).replace(/[\r\n]+/g, ' ').trim();

    let text = '';
    if (ev.phase === 'paused') {
      const sec = Math.max(0, Math.ceil(ev.waitRemainingSec ?? 0));
      text = compact
        ? `Paused: ${ev.waitLabel || 'FloodWait'} ${sec}s`
        : `[${currentDone}/${total || '?'} ${gSep} ${remaining} left ${gSep} ${overallPct}%] Paused (${ev.waitLabel || 'FloodWait'}: ${sec}s remaining...)`;
      if (!interactive) {
        const plainKey = `paused:${ev.msgId}:${sec}`;
        if (plainKey !== lastPlainMilestoneKey) {
          lastPlainMilestoneKey = plainKey;
          printLine(`  Paused (${ev.waitLabel || 'FloodWait'}: ${sec}s remaining...)`);
        }
        return;
      }
    } else if (ev.phase === 'waiting') {
      const label = ev.waitLabel || 'Waiting (rate-limit/pacing)...';
      text = compact
        ? `[${currentDone}/${total || '?'}] ${label}`
        : `[${currentDone}/${total || '?'} ${gSep} ${remaining} left ${gSep} ${overallPct}%] ${label}`;
      if (!interactive) {
        const plainKey = `wait:${ev.msgId}:${label}`;
        if (plainKey !== lastPlainMilestoneKey) {
          lastPlainMilestoneKey = plainKey;
          printLine(`  ${label}`);
        }
        return;
      }
    } else if (ev.phase === 'rebranding') {
      text = compact
        ? `[${currentDone}/${total || '?'}] #${ev.msgId} Rebranding`
        : `[${currentDone}/${total || '?'} ${gSep} ${remaining} left ${gSep} ${overallPct}%] msg #${ev.msgId} ${gSep} Rebranding ${safeName}`;
      if (!interactive) {
        return;
      }
    } else {
      const actionLong = ev.phase === 'downloading' ? 'Downloading' : 'Uploading';
      const actionShort = ev.phase === 'downloading' ? 'DL' : 'UL';
      const bDone = Math.max(0, ev.bytesDone ?? 0);
      const bTot = Math.max(0, ev.bytesTotal ?? 0);
      const filePct = bTot > 0 ? Math.min(100, Math.round((bDone * 100) / bTot)) : 0;
      const speed = Math.max(0, ev.speedBytesPerSec ?? 0);
      const speedStr = speed > 0 ? formatSpeed(speed) : '';
      const etaItems =
        total > 0 && currentDone > 0 && elapsedMs > 0
          ? formatEta(remaining, (currentDone * 1000) / elapsedMs)
          : bTot > bDone && speed > 0
            ? formatEta(bTot - bDone, speed)
            : '';

      if (compact) {
        const shortName = truncate(safeName, 12);
        const sizePart =
          bTot > 0
            ? `${(bDone / (1024 * 1024)).toFixed(1)}/${(bTot / (1024 * 1024)).toFixed(1)}M ${filePct}%`
            : formatBytes(bDone);
        text = `[${currentDone}/${total || '?'}${gSep}${remaining}L] #${ev.msgId} ${actionShort} ${shortName} ${sizePart} ${elapsedStr}`;
      } else {
        const parts = [
          `[${currentDone}/${total || '?'} ${gSep} ${remaining} left ${gSep} ${overallPct}%]`,
          `msg #${ev.msgId}`,
          `${actionLong} ${truncate(safeName, Math.max(12, Math.floor(cols * 0.25)))}`,
        ];
        if (bTot > 0) {
          parts.push(`${formatBytes(bDone)} / ${formatBytes(bTot)} (${filePct}%)`);
        } else if (bDone > 0) {
          parts.push(formatBytes(bDone));
        }
        if (speedStr) parts.push(speedStr);
        parts.push(`elapsed ${elapsedStr}`);
        if (etaItems && etaItems !== '--') parts.push(`ETA ~${etaItems}`);
        text = parts.join(` ${gSep} `);
      }

      if (!interactive) {
        const bucket = bTot > 0 ? Math.floor(filePct / 50) * 50 : 0;
        const plainKey = `${ev.phase}:${ev.msgId}:${bucket}`;
        if (bDone > 0 && plainKey !== lastPlainMilestoneKey && (bucket === 50 || bucket === 100 || ev.bytesDone === 0)) {
          lastPlainMilestoneKey = plainKey;
          printLine(`  ${truncate(text, cols - 2)}`);
        }
        return;
      }
    }

    if (!cursorHidden) {
      stream.write('\x1b[?25l');
      cursorHidden = true;
    }
    if (total > 0) {
      writeOsc(ev.phase === 'paused' ? 2 : 1, overallPct);
    } else {
      writeOsc(3, 0);
    }
    const maxCols = Math.max(16, cols - 1);
    lastActivePlain = truncate(text, maxCols);
    const tinted = ev.phase === 'paused' ? `${cWarn}${lastActivePlain}${cReset}` : `${cSky}${lastActivePlain}${cReset}`;
    stream.write(`\r${tinted}\x1b[K`);
    activeLineVisible = true;
  };

  return {
    handle(event: BackupProgressEvent) {
      if (json || disposed) return;
      if (event.type === 'plan') {
        totalCount = event.total;
        const verb = event.mode === 'relay' ? 'Relaying' : 'Forwarding';
        const span =
          event.firstId !== undefined && event.lastId !== undefined
            ? ` (IDs #${event.firstId}–#${event.lastId})`
            : event.range
              ? ` (IDs #${event.range.start}–#${event.range.end})`
              : '';
        const countLabel = event.total > 0 ? `${event.total} message${event.total === 1 ? '' : 's'}` : 'messages';
        printLine(
          `${cSky}${gDot}${cReset} ${verb} ${countLabel}${span} ${gSep} ${event.sourceTitle} ${gArrow} ${event.destTitle}`
        );
        return;
      }
      if (event.type === 'phase') {
        renderPhase(event, false);
        return;
      }
      if (event.type === 'failover') {
        const plain = truncate(
          `Switched uploader ${redactText(event.from)} ${gArrow} ${redactText(event.to)} (${redactText(event.reason)})`,
          Math.max(16, getCols() - gSwap.length - 3)
        );
        printLine(`${cWarn}${gSwap}${cReset} ${plain}`, true);
        return;
      }
      if (event.type === 'item_done') {
        doneCount = event.index;
        if (event.total > 0) totalCount = event.total;
        lastActiveEvent = null;
        const counter = totalCount > 0 ? `[${event.index}/${totalCount}]` : `[${event.index}]`;
        const name = redactText(event.fileName || `msg_${event.msgId}`).replace(/[\r\n]+/g, ' ');
        const leftPart = totalCount > 0 ? `${event.remaining} left` : '';
        const cols = getCols();

        if (event.status === 'saved') {
          const parts = [`${counter} #${event.msgId} ${name}`];
          if (event.bytes > 0) parts.push(formatBytes(event.bytes));
          if (event.dlMs > 0) parts.push(`dl ${formatPhaseSec(event.dlMs)}`);
          if (event.ulMs > 0) parts.push(`ul ${formatPhaseSec(event.ulMs)}`);
          if (event.waitMs >= 100) parts.push(`wait ${formatPhaseSec(event.waitMs)}`);
          if (leftPart) parts.push(leftPart);
          const body = truncate(parts.join(` ${gSep} `), Math.max(16, cols - gCheck.length - 3));
          printLine(`${cOk}${gCheck}${cReset} ${body}`);
        } else if (event.status === 'skipped') {
          const reason = event.reason ? ` (${redactText(event.reason)})` : '';
          const parts = [`${counter} #${event.msgId} skipped${reason}`];
          if (leftPart) parts.push(leftPart);
          const body = truncate(parts.join(` ${gSep} `), Math.max(16, cols - 4));
          printLine(`${cDim}${gSep}${cReset} ${body}`);
        } else {
          const reason = event.reason ? ` (${redactText(event.reason)})` : '';
          const parts = [`${counter} #${event.msgId} ${name} failed${reason}`];
          if (leftPart) parts.push(leftPart);
          const body = truncate(parts.join(` ${gSep} `), Math.max(16, cols - gCross.length - 3));
          printLine(`${cErr}${gCross}${cReset} ${body}`);
        }
        return;
      }
      if (event.type === 'log') {
        const cleanMsg = redactText(event.message).replace(/[\r\n]+/g, ' ').trim();
        const badge =
          event.level === 'error'
            ? `${cErr}${gCross}${cReset}`
            : event.level === 'warn'
              ? `${cWarn}!${cReset}`
              : event.level === 'success'
                ? `${cOk}${gCheck}${cReset}`
                : `${cSky}${gDot}${cReset}`;
        printLine(`${badge} ${cleanMsg}`, true);
      }
    },
    log(level, message) {
      if (json || disposed) return;
      const cleanMsg = redactText(message).replace(/[\r\n]+/g, ' ').trim();
      const badge =
        level === 'error'
          ? `${cErr}${gCross}${cReset}`
          : level === 'warn'
            ? `${cWarn}!${cReset}`
            : level === 'success'
              ? `${cOk}${gCheck}${cReset}`
              : `${cSky}${gDot}${cReset}`;
      printLine(`${badge} ${cleanMsg}`, true);
    },
    finish(stats: BackupRunStats) {
      if (json || disposed) {
        restoreTerminal();
        return;
      }
      clearActiveBar();
      const label = stats.mode === 'relay' ? 'Relay' : 'Backup';
      const statusText = stats.aborted ? `${label} stopped` : `${label} complete`;
      const parts = [
        statusText,
        `${stats.saved} saved`,
        `${stats.skipped} skipped`,
        `${stats.failed} failed`,
      ];
      if (stats.totalBytes > 0) parts.push(formatBytes(stats.totalBytes));
      parts.push(formatElapsed(stats.elapsedMs));
      const badge = stats.failed > 0 || stats.aborted ? `${cWarn}!${cReset}` : `${cOk}${gCheck}${cReset}`;
      stream.write(`${badge} ${parts.join(` ${gSep} `)}\n`);
      restoreTerminal();
    },
    dispose: restoreTerminal,
  };
}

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
      const reporter = createBackupProgressReporter({
        stream: process.stderr,
        json: globalOpts.json,
        color: globalOpts.color,
      });
      const onSigInt = () => {
        reporter.log('warn', 'Stopping backup safely and preserving verified progress...');
        abortController.abort();
      };
      process.on('SIGINT', onSigInt);

      const backupStartedAt = Date.now();
      let capturedStats: BackupRunStats | null = null;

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
          onProgress: (ev) => {
            reporter.handle(ev);
          },
          onStats: (st) => {
            capturedStats = st;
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
        const stats: BackupRunStats = capturedStats ?? {
          saved: finalState.forwarded_count + finalState.relayed_count,
          forwarded: finalState.forwarded_count,
          relayed: finalState.relayed_count,
          skipped: finalState.skipped_count,
          failed: finalState.status === 'paused_uncertain' || finalState.status === 'failed' ? 1 : 0,
          totalBytes: 0,
          elapsedMs: Date.now() - backupStartedAt,
          mode: cmdOpts.relayOnly ? 'relay' : 'forward',
          aborted: abortController.signal.aborted,
        };
        const payload = {
          ok: finalState.status !== 'failed' && finalState.status !== 'paused_uncertain' && stats.failed === 0,
          status: finalState.status === 'idle' ? (stats.aborted ? 'stopped' : 'completed') : finalState.status,
          source_id: String(sourceRecord.channel_id),
          dest_id: String(destRecord.channel_id),
          source_title: sourceRecord.title,
          dest_title: destRecord.title,
          range: range ?? null,
          mode: stats.mode,
          forwarded_count: stats.forwarded,
          relayed_count: stats.relayed,
          skipped_count: stats.skipped,
          failed_count: stats.failed,
          total_bytes: stats.totalBytes,
          elapsed_ms: stats.elapsedMs,
          flood_count: finalState.flood_count,
          summary,
        };

        if (globalOpts.json) {
          emitJson(payload);
        } else {
          reporter.finish(stats);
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
        reporter.dispose();
        process.off('SIGINT', onSigInt);
      }
    });
}
