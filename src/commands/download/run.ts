import * as p from '@clack/prompts';
import type { Command } from 'commander';
import fs from 'fs';
import path from 'path';
import { Api, type TelegramClient } from 'telegram';
import type { AccountRecord, RawChannelRecord } from '../../../server/db.ts';
import {
  accountDisplayName,
  findWorkingAccountForChannel,
} from '../../../server/telegramClient.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  attachFilterOptions,
  compileMessageFilter,
  extractFilterableFromTelegramMessage,
  formatBytes,
  matchesMessageFilter,
  serializeFilterSummary,
  VALID_MEDIA_TYPES,
  type FilterCliOptions,
} from '../../core/filters.ts';
import {
  buildDirOutputTemplate,
  buildDownloadPreflight,
  defaultDownloadDirForChannel,
  extractVideoDurationSec,
  formatPreflightCard,
  formatVideoPickerLabel,
  inspectFolderAccess,
  normalizeRangeEndpoints,
  parseMessageEndpoint,
  type PreflightItem,
} from '../../core/download_preflight.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
  type GlobalCliOptions,
} from '../../core/output.ts';
import { MissingPrerequisiteError } from '../../core/prerequisites.ts';
import { createByteProgress, printScorecard, withSpinner } from '../../core/progress.ts';
import { ensureOutputDirOrThrow } from '../../core/safe_paths.ts';
import {
  parseChannelInput,
  resolveChannelTarget,
  resolveOrPromptSavedChannel,
} from '../../core/resolver.ts';
import {
  createTelegramSwarmSources,
  DEFAULT_DOWNLOAD_THREADS,
  downloadFileSwarm,
  MAX_DOWNLOAD_THREADS,
  MIN_DOWNLOAD_THREADS,
  type SwarmProgressEvent,
} from '../../core/swarm_downloader.ts';
import {
  DEFAULT_OUTPUT_TEMPLATE,
  DEFAULT_PRESERVE_OUTPUT_TEMPLATE,
  DownloadArchiveTracker,
  expandOutputTemplate,
} from '../../core/templates.ts';
import { parseMessageRange, type MessageRange } from '../backup/run.ts';

export interface DownloadCmdOptions extends FilterCliOptions {
  source?: string;
  url?: string;
  range?: string;
  from?: string;
  to?: string;
  dir?: string;
  preserveNames?: boolean;
  pick?: boolean;
  output?: string;
  threads?: string;
  accounts?: string;
  downloadArchive?: string;
  force?: boolean;
  offline?: boolean;
}

export function parseThreadsOption(raw: string | undefined): number {
  if (raw === undefined || !String(raw).trim()) {
    return DEFAULT_DOWNLOAD_THREADS;
  }
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < MIN_DOWNLOAD_THREADS || n > MAX_DOWNLOAD_THREADS) {
    throw new CliExitError(
      `Invalid --threads "${raw}". Expected an integer between ${MIN_DOWNLOAD_THREADS} and ${MAX_DOWNLOAD_THREADS}.`,
      2
    );
  }
  return n;
}

/**
 * Resolves opt-in `--accounts <all|list>` against active accounts in `tele_manager.db`.
 */
export function selectParticipatingAccounts(
  rawSpec: string | undefined,
  activeAccounts: AccountRecord[]
): { accounts: AccountRecord[]; swarmEnabled: boolean } {
  if (!rawSpec || !rawSpec.trim()) {
    return { accounts: activeAccounts.slice(0, 1), swarmEnabled: false };
  }
  const trimmed = rawSpec.trim();
  if (trimmed.toLowerCase() === 'all') {
    return { accounts: activeAccounts, swarmEnabled: activeAccounts.length > 1 };
  }

  const tokens = trimmed
    .split(',')
    .map((s) => s.trim().toLowerCase().replace(/^@+/, ''))
    .filter(Boolean);

  if (tokens.length === 0) {
    throw new CliExitError('--accounts cannot be empty. Pass `all` or a comma-separated list of phones/usernames.', 2);
  }

  const matched: AccountRecord[] = [];
  const seen = new Set<string>();

  for (const token of tokens) {
    const found = activeAccounts.find((acc) => {
      const digits = acc.phone.replace(/\D/g, '');
      const tokenDigits = token.replace(/\D/g, '');
      const user = (acc.username || '').replace(/^@+/, '').toLowerCase();
      const first = (acc.first_name || '').toLowerCase();
      return (
        acc.phone.toLowerCase() === token ||
        (tokenDigits.length >= 4 && digits.endsWith(tokenDigits)) ||
        (user && user === token) ||
        (first && first === token)
      );
    });
    if (found && !seen.has(found.phone)) {
      seen.add(found.phone);
      matched.push(found);
    }
  }

  return { accounts: matched, swarmEnabled: matched.length > 1 };
}

function formatEta(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '--:--';
  const total = Math.ceil(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function attachDownloadOptions(cmd: Command): Command {
  cmd
    .option('-s, --source <channel>', 'Source channel (ID, @username, t.me link, or fuzzy title)')
    .option('-u, --url <t.me_link>', 'Direct t.me post or channel link (e.g. https://t.me/channel/123)')
    .option('--range <start-end>', 'Only download messages within an inclusive ID range (e.g. 120-450)')
    .option('--from <msg_id_or_tme_url>', 'Start message ID or t.me post link for a range download')
    .option('--to <msg_id_or_tme_url>', 'End message ID or t.me post link for a range download')
    .option('--dir <folder_path>', 'Save downloaded files directly inside the specified folder')
    .option('--preserve-names', 'Keep original video/file titles with --dir using %(id)s_%(title)s.%(ext)s')
    .option('--pick', 'Interactive point-and-pick video range and destination folder wizard')
    .option(
      '-o, --output <template>',
      `yt-dlp-style output template (default: ${DEFAULT_OUTPUT_TEMPLATE}). Tokens: %(channel)s, %(channel_id)s, %(id)s, %(date)s, %(filename)s, %(title)s, %(caption)s, %(ext)s, %(type)s`
    )
    .option(
      '--threads <1-8>',
      `Parallel 1 MiB DC worker threads per file (${MIN_DOWNLOAD_THREADS}-${MAX_DOWNLOAD_THREADS}, default ${DEFAULT_DOWNLOAD_THREADS})`
    )
    .option(
      '--accounts <all|list>',
      'Opt-in multi-account striped swarming (e.g. --accounts all or --accounts +1555...,@alt)'
    )
    .option('--download-archive <file>', 'Track and skip already-downloaded message IDs in an archive file')
    .option('--force', 'Re-download messages even if already recorded in SQLite or --download-archive')
    .option('--offline', 'Skip live Telegram scan when combined with --dry-run');

  return attachFilterOptions(cmd);
}

export interface DownloadRunSummary {
  ok: boolean;
  aborted: boolean;
  channel_id: string;
  channel: string;
  downloaded_count: number;
  skipped_archive_count: number;
  failed_count: number;
  total_bytes_downloaded: number;
  total_size_human: string;
  outputPath: string | null;
}

export async function runDownloadWithOptions(
  cmdOpts: DownloadCmdOptions,
  globalOpts: GlobalCliOptions
): Promise<DownloadRunSummary | void> {
  const c = createColorizer(globalOpts.color);
  const interactive = canPromptInteractively(globalOpts);

  if (cmdOpts.pick && !interactive && !(globalOpts.dryRun && cmdOpts.offline)) {
    throw new CliExitError(
      '--pick requires an interactive terminal. Pass --from <id|url> --to <id|url> --dir <folder> for scripts.',
      2
    );
  }

  const threads = parseThreadsOption(cmdOpts.threads);
  let range: MessageRange | undefined;
  let inferredLocatorFromEndpoints: string | undefined;

  if (cmdOpts.range !== undefined && (cmdOpts.from !== undefined || cmdOpts.to !== undefined)) {
    throw new CliExitError('Use either --range OR --from/--to, not both together.', 2);
  }

  if (cmdOpts.range !== undefined) {
    range = parseMessageRange(cmdOpts.range);
  } else if (cmdOpts.from !== undefined || cmdOpts.to !== undefined) {
    if (cmdOpts.from !== undefined && cmdOpts.to !== undefined) {
      const fromParsed = parseMessageEndpoint(cmdOpts.from, '--from');
      const toParsed = parseMessageEndpoint(cmdOpts.to, '--to');
      inferredLocatorFromEndpoints = fromParsed.channelLocator || toParsed.channelLocator;
      const norm = normalizeRangeEndpoints(fromParsed.id, toParsed.id);
      if (norm.wasReversed) {
        if (interactive) {
          writeLog(
            globalOpts,
            'warn',
            `Start message (#${norm.originalFrom}) is after End message (#${norm.originalTo}).`
          );
          const shouldSwap = await p.confirm({
            message: `Swap range to #${norm.startId}–#${norm.endId} and continue?`,
            initialValue: true,
          });
          if (p.isCancel(shouldSwap) || !shouldSwap) {
            throw new CliCancelledError('Download cancelled due to reversed range.');
          }
          range = { start: norm.startId, end: norm.endId };
        } else {
          throw new CliExitError(
            `Reversed range: --from (#${norm.originalFrom}) is greater than --to (#${norm.originalTo}). Swap them (e.g. --from ${norm.startId} --to ${norm.endId}).`,
            2
          );
        }
      } else {
        range = { start: norm.startId, end: norm.endId };
      }
    } else if (cmdOpts.from !== undefined) {
      const fromParsed = parseMessageEndpoint(cmdOpts.from, '--from');
      inferredLocatorFromEndpoints = fromParsed.channelLocator;
      range = { start: fromParsed.id, end: Number.MAX_SAFE_INTEGER };
    } else if (cmdOpts.to !== undefined) {
      const toParsed = parseMessageEndpoint(cmdOpts.to, '--to');
      inferredLocatorFromEndpoints = toParsed.channelLocator;
      range = { start: 1, end: toParsed.id };
    }
  }

  // Interactive prompt wizard when neither -s nor -u was passed and --yes is not set
  let effectiveSource =
    cmdOpts.url?.trim() || cmdOpts.source?.trim() || inferredLocatorFromEndpoints;
  let effectiveTypes = cmdOpts.types;
  let targetDirResolved: string | null = cmdOpts.dir?.trim() ? path.resolve(cmdOpts.dir.trim()) : null;
  let effectiveOutputTemplate =
    cmdOpts.output?.trim() ||
    (targetDirResolved
      ? buildDirOutputTemplate(targetDirResolved, Boolean(cmdOpts.preserveNames))
      : cmdOpts.preserveNames
        ? DEFAULT_PRESERVE_OUTPUT_TEMPLATE
        : DEFAULT_OUTPUT_TEMPLATE);

  await initializeCoreStorage();

  let sourceRecord: RawChannelRecord | null = null;
  let externalSourceLocator: string | null = null;

  if (!effectiveSource) {
    const picked = await resolveOrPromptSavedChannel(undefined, {
      message: 'Select Source Channel to download from:',
      globalOpts,
    });
    sourceRecord = db.getChannel(Number(picked.channel.channel_id), picked.channel.channel_type);
    effectiveSource = picked.channel.title;

    if (!cmdOpts.pick && interactive && !effectiveTypes) {
      const selectedTypes = await p.multiselect({
        message: 'Filter Media Types (space to toggle, Enter for all media):',
        required: false,
        options: VALID_MEDIA_TYPES.map((t) => ({
          value: t,
          label: t,
        })),
      });
      if (p.isCancel(selectedTypes)) {
        throw new CliCancelledError('Download cancelled.');
      }
      if (Array.isArray(selectedTypes) && selectedTypes.length > 0) {
        effectiveTypes = selectedTypes.join(',');
      }
    }

    if (!cmdOpts.pick && interactive && !cmdOpts.output && !cmdOpts.dir) {
      const enteredTpl = await p.text({
        message: 'Output Template / Directory:',
        initialValue: DEFAULT_OUTPUT_TEMPLATE,
        placeholder: DEFAULT_OUTPUT_TEMPLATE,
      });
      if (p.isCancel(enteredTpl)) {
        throw new CliCancelledError('Download cancelled.');
      }
      effectiveOutputTemplate = String(enteredTpl || DEFAULT_OUTPUT_TEMPLATE).trim() || DEFAULT_OUTPUT_TEMPLATE;
    }
  } else {
    const parsed = parseChannelInput(effectiveSource);
    if (!range && 'messageId' in parsed && parsed.messageId) {
      range = { start: parsed.messageId, end: parsed.messageId };
    }
    const res = resolveChannelTarget(effectiveSource);
    if (res.matched) {
      sourceRecord = db.getChannel(Number(res.channel.channel_id), res.channel.channel_type);
    } else if (res.ambiguous) {
      const picked = await resolveOrPromptSavedChannel(effectiveSource, {
        message: 'Select the channel to download from:',
        globalOpts,
      });
      sourceRecord = db.getChannel(Number(picked.channel.channel_id), picked.channel.channel_type);
    } else if (cmdOpts.url || res.externalLocator) {
      externalSourceLocator = res.externalLocator || effectiveSource;
    } else {
      throw new CliExitError(
        `No saved channel matching "${effectiveSource}" was found. Pass -u <t.me_link> for unregistered channels or run \`mirrorgram channel list\`.`
      );
    }
  }

  // Handle explicit --dir target folder check/creation before scanning (when not in --pick)
  if (targetDirResolved && !cmdOpts.pick) {
    if (globalOpts.dryRun) {
      ensureOutputDirOrThrow(targetDirResolved, { dryRun: true });
    } else {
      const folderInfo = inspectFolderAccess(targetDirResolved);
      if (!folderInfo.writable) {
        throw new CliExitError(
          folderInfo.error || `Destination folder "${targetDirResolved}" is not writable.`,
          2
        );
      }
      if (!folderInfo.exists) {
        if (globalOpts.yes) {
          ensureOutputDirOrThrow(targetDirResolved);
        } else if (interactive) {
          const shouldCreate = await p.confirm({
            message: `Folder "${targetDirResolved}" does not exist yet. Create it now?`,
            initialValue: true,
          });
          if (p.isCancel(shouldCreate) || !shouldCreate) {
            throw new CliCancelledError('Download cancelled (destination folder not created).');
          }
          ensureOutputDirOrThrow(targetDirResolved);
        } else {
          throw new CliExitError(
            `Destination folder "${targetDirResolved}" does not exist. Re-run with -y/--yes to create it automatically.`,
            2
          );
        }
      }
    }
  }

  const filter = compileMessageFilter({
    ...cmdOpts,
    types: effectiveTypes ?? (cmdOpts.pick ? 'video' : undefined),
  });

  const activeAccounts = db
    .listAccountsRaw()
    .filter((a) => a.account_status !== 'logged_out' && !a.decryption_error);

  const { accounts: swarmAccounts, swarmEnabled } = selectParticipatingAccounts(
    cmdOpts.accounts,
    activeAccounts
  );

  const archive = new DownloadArchiveTracker({
    archiveFile: cmdOpts.downloadArchive,
    useDb: true,
  });

  const emitOfflineDryRun = (note: string) => {
    const channelId = sourceRecord ? sourceRecord.channel_id : null;
    const channelTitle = sourceRecord?.title || externalSourceLocator || effectiveSource || 'Channel';
    const samplePreview = expandOutputTemplate(effectiveOutputTemplate, {
      channel: channelTitle,
      channel_id: channelId ?? 0,
      id: range?.start ?? 1,
      date: Math.floor(Date.now() / 1000),
      filename: 'sample_media.mp4',
      ext: 'mp4',
      type: 'video',
    });

    const payload = {
      ok: true,
      dry_run: true,
      live_scan: false,
      note,
      channel_id: channelId !== null ? String(channelId) : null,
      channel: channelTitle,
      locator: externalSourceLocator || (channelId !== null ? String(channelId) : effectiveSource),
      range: range ?? null,
      threads,
      swarm_enabled: swarmEnabled,
      accounts_selected: swarmAccounts.length,
      output_template: effectiveOutputTemplate,
      sample_output_path: samplePreview.resolvedPath,
      download_archive: cmdOpts.downloadArchive ? path.resolve(cmdOpts.downloadArchive) : null,
      force: Boolean(cmdOpts.force),
      filter: serializeFilterSummary(filter),
      matched_count: 0,
      skipped_archive_count: 0,
      total_bytes: 0,
      total_size_human: formatBytes(0),
      files: [],
    };

    if (globalOpts.json) {
      emitJson(payload);
    } else {
      writeLog(
        globalOpts,
        'info',
        `[dry-run] Download plan for ${c.bold(channelTitle)} | threads: ${c.cyan(String(threads))}${
          swarmEnabled ? ` | swarm accounts: ${c.cyan(String(swarmAccounts.length))}` : ''
        }${range ? ` | range: #${range.start}–#${range.end}` : ''}`
      );
      writeLog(globalOpts, 'info', `[dry-run] Output template: ${c.dim(effectiveOutputTemplate)}`);
      writeLog(globalOpts, 'info', `[dry-run] ${note}`);
    }
  };

  if (globalOpts.dryRun && (cmdOpts.offline || activeAccounts.length === 0)) {
    emitOfflineDryRun(
      cmdOpts.offline
        ? 'Offline dry-run requested (skipped live Telegram scan).'
        : 'No active Telegram accounts available for live scan; showing local dry-run plan.'
    );
    return;
  }

  if (activeAccounts.length === 0) {
    throw new MissingPrerequisiteError('telegram_account', {
      message: 'No active Telegram accounts found. Sign in first with `mirrorgram auth login`.',
      actionLabel: 'download from Telegram',
    });
  }

  if (cmdOpts.accounts && swarmAccounts.length === 0) {
    throw new CliExitError(
      `No active Telegram accounts matched --accounts "${cmdOpts.accounts}". Run \`mirrorgram auth status\` to inspect saved accounts.`,
      2
    );
  }

  const pool = new Map<string, TelegramClient>();
  const abortController = new AbortController();
  const onSigInt = () => {
    writeLog(globalOpts, 'warn', 'Stopping download safely — completed .part blocks preserved for resume...');
    abortController.abort();
  };
  process.on('SIGINT', onSigInt);

  try {
    const targetLocator = sourceRecord ? String(sourceRecord.channel_id) : externalSourceLocator!;
    const reader = await withSpinner(
      `Connecting to "${sourceRecord?.title || targetLocator}"...`,
      () =>
        findWorkingAccountForChannel(targetLocator, {
          requireCanPost: false,
          pool,
          persist: false,
        }),
      { json: globalOpts.json, color: globalOpts.color }
    );
    const resolvedChannel = sourceRecord || reader.channel;
    const channelId = Number(resolvedChannel.channel_id);

    // Ensure the reader account is included in participating swarm accounts
    const participatingAccounts: AccountRecord[] = cmdOpts.accounts
      ? swarmAccounts
      : [reader.account];

    // Interactive --pick mode: scan videos, select Start/End videos, choose folder & run pre-flight check
    let scannedPreflightItems: PreflightItem[] | null = null;
    if (cmdOpts.pick) {
      const allScanned: Array<{ msg: Api.Message; item: PreflightItem }> = [];
      let videoCount = 0;
      await withSpinner(
        `Scanning videos in "${resolvedChannel.title}"...`,
        async (update) => {
          for await (const msg of reader.client.iterMessages(reader.peer, {
            reverse: true,
            limit: 500,
          })) {
            if (abortController.signal.aborted) break;
            if (!(msg instanceof Api.Message)) continue;
            const meta = extractFilterableFromTelegramMessage(msg);
            const durationSec = meta.type === 'video' ? extractVideoDurationSec(msg) : null;
            if (meta.type === 'video') videoCount++;
            allScanned.push({
              msg,
              item: {
                id: msg.id,
                type: meta.type,
                sizeBytes: meta.sizeBytes,
                dateEpochSec: meta.dateEpochSec,
                filename: meta.filename,
                caption: meta.caption,
                durationSec,
              },
            });
            if (allScanned.length % 20 === 0) {
              update(
                `Scanning "${resolvedChannel.title}" (${allScanned.length} msgs, ${videoCount} video(s))...`
              );
            }
          }
          update(`Found ${videoCount} video(s) across ${allScanned.length} message(s)`);
        },
        { json: globalOpts.json, color: globalOpts.color }
      );
      const videoEntries = allScanned.filter((entry) => entry.item.type === 'video');

      if (videoEntries.length === 0) {
        throw new CliExitError(`No video messages found in "${resolvedChannel.title}".`);
      }

      const pickerOptions = videoEntries.map((entry) => ({
        value: entry.item.id,
        label: formatVideoPickerLabel(entry.item),
      }));

      const pickedStart = await p.select({
        message: 'Select Start Video:',
        options: pickerOptions,
      });
      if (p.isCancel(pickedStart)) {
        throw new CliCancelledError('Video range picker cancelled.');
      }

      const pickedEnd = await p.select({
        message: 'Select End Video:',
        initialValue: videoEntries[videoEntries.length - 1].item.id,
        options: pickerOptions,
      });
      if (p.isCancel(pickedEnd)) {
        throw new CliCancelledError('Video range picker cancelled.');
      }

      const normPick = normalizeRangeEndpoints(Number(pickedStart), Number(pickedEnd));
      if (normPick.wasReversed) {
        writeLog(
          globalOpts,
          'warn',
          `Start video (#${normPick.originalFrom}) is after End video (#${normPick.originalTo}).`
        );
        const swapOk = await p.confirm({
          message: `Swap range to #${normPick.startId}–#${normPick.endId}?`,
          initialValue: true,
        });
        if (p.isCancel(swapOk) || !swapOk) {
          throw new CliCancelledError('Download cancelled.');
        }
      }
      range = { start: normPick.startId, end: normPick.endId };

      if (!targetDirResolved) {
        const defaultDir = defaultDownloadDirForChannel(resolvedChannel.title);
        const chosenDir = await p.text({
          message: 'Destination folder:',
          initialValue: defaultDir,
          placeholder: defaultDir,
        });
        if (p.isCancel(chosenDir)) {
          throw new CliCancelledError('Download cancelled.');
        }
        targetDirResolved = path.resolve(String(chosenDir || defaultDir).trim() || defaultDir);
      }

      effectiveOutputTemplate =
        cmdOpts.output?.trim() || buildDirOutputTemplate(targetDirResolved, Boolean(cmdOpts.preserveNames));
      scannedPreflightItems = allScanned.map((entry) => entry.item);

      const preflight = buildDownloadPreflight({
        channel: {
          id: String(channelId),
          title: resolvedChannel.title,
          username: resolvedChannel.username,
          accessible: true,
        },
        fromId: range.start,
        toId: range.end,
        wasReversed: normPick.wasReversed,
        items: scannedPreflightItems,
        targetDir: targetDirResolved,
        videosOnlyEstimate: !cmdOpts.types,
      });

      const eqCmd = `mirrorgram download -s "${resolvedChannel.title}" --from ${range.start} --to ${range.end} --dir "${targetDirResolved}"${
        cmdOpts.types ? ` --types ${cmdOpts.types}` : ' --types video'
      }`;
      process.stdout.write(`\n${formatPreflightCard(preflight, c, { equivalentCommand: eqCmd })}\n\n`);

      if (!preflight.folder.writable) {
        throw new CliExitError(
          preflight.folder.error || `Target folder "${targetDirResolved}" is not writable.`,
          2
        );
      }

      if (!globalOpts.dryRun) {
        const okToProceed = await p.confirm({
          message: preflight.folder.exists
            ? `Start downloading ${preflight.counts.videos} video(s) into "${targetDirResolved}"?`
            : `Create folder "${targetDirResolved}" and start downloading ${preflight.counts.videos} video(s)?`,
          initialValue: !preflight.lowDiskSpace,
        });
        if (p.isCancel(okToProceed) || !okToProceed) {
          throw new CliCancelledError('Download cancelled by user.');
        }
        if (!preflight.folder.exists) {
          fs.mkdirSync(targetDirResolved, { recursive: true });
        }
      }
    }

    // Scan target messages
    const matchedMessages: Array<{
      msg: Api.Message;
      meta: ReturnType<typeof extractFilterableFromTelegramMessage>;
      destPath: string;
    }> = [];
    let skippedArchiveCount = 0;

    const considerMessage = (msg: Api.Message) => {
      const meta = extractFilterableFromTelegramMessage(msg);
      // By default (when --types is not specified), download media messages only (skip pure text unless --types includes text)
      if (!filter.types && meta.type === 'text') {
        return;
      }
      if (!matchesMessageFilter(meta, filter)) {
        return;
      }
      if (!cmdOpts.force && archive.has(channelId, msg.id)) {
        skippedArchiveCount++;
        return;
      }
      const { resolvedPath } = expandOutputTemplate(effectiveOutputTemplate, {
        channel: resolvedChannel.title,
        channel_id: channelId,
        id: msg.id,
        date: meta.dateEpochSec,
        filename: meta.filename || `msg_${msg.id}`,
        caption: meta.caption,
        ext: meta.ext || 'bin',
        type: meta.type,
      });
      matchedMessages.push({ msg, meta, destPath: resolvedPath });
    };

    await withSpinner(
      `Scanning messages in "${resolvedChannel.title}"...`,
      async (update) => {
        if (range && range.start === range.end) {
          const single = await reader.client.getMessages(reader.peer, { ids: [range.start] });
          const msg = single[0];
          if (msg instanceof Api.Message) {
            considerMessage(msg);
          }
          return;
        }
        let scannedCount = 0;
        const offsetId = range ? Math.max(0, range.start - 1) : 0;
        for await (const msg of reader.client.iterMessages(reader.peer, {
          offsetId,
          reverse: true,
        })) {
          if (abortController.signal.aborted) break;
          if (!(msg instanceof Api.Message)) continue;
          if (range && msg.id < range.start) continue;
          if (range && msg.id > range.end) break;
          scannedCount++;
          considerMessage(msg);
          if (scannedCount % 25 === 0) {
            update(
              `Scanning "${resolvedChannel.title}" (${scannedCount} checked, ${matchedMessages.length} matched)...`
            );
          }
        }
        update(`Matched ${matchedMessages.length} file(s) from ${scannedCount} message(s)`);
      },
      { json: globalOpts.json, color: globalOpts.color, delayMs: 120 }
    );

    const totalBytes = matchedMessages.reduce((acc, item) => acc + item.meta.sizeBytes, 0);

    if (globalOpts.dryRun) {
      const payload = {
        ok: true,
        dry_run: true,
        live_scan: true,
        channel_id: String(channelId),
        channel: resolvedChannel.title,
        range: range ?? null,
        threads,
        swarm_enabled: participatingAccounts.length > 1,
        accounts_selected: participatingAccounts.length,
        output_template: effectiveOutputTemplate,
        filter: serializeFilterSummary(filter),
        matched_count: matchedMessages.length,
        skipped_archive_count: skippedArchiveCount,
        total_bytes: totalBytes,
        total_size_human: formatBytes(totalBytes),
        files: matchedMessages.slice(0, 100).map((m) => ({
          id: m.msg.id,
          type: m.meta.type,
          filename: m.meta.filename,
          size_bytes: m.meta.sizeBytes,
          output_path: m.destPath,
        })),
      };

      if (globalOpts.json) {
        emitJson(payload);
      } else {
        writeLog(
          globalOpts,
          'success',
          `[dry-run] Matched ${c.bold(String(matchedMessages.length))} file(s) (${c.cyan(
            formatBytes(totalBytes)
          )}) in "${resolvedChannel.title}" | skipped archived: ${skippedArchiveCount}`
        );
        for (const item of matchedMessages.slice(0, 20)) {
          process.stdout.write(
            `  #${item.msg.id} [${item.meta.type}] ${formatBytes(item.meta.sizeBytes)} → ${c.dim(
              item.destPath
            )}\n`
          );
        }
        if (matchedMessages.length > 20) {
          process.stdout.write(
            `  ${c.dim(`...and ${matchedMessages.length - 20} more matching file(s).`)}\n`
          );
        }
      }
      return;
    }

    if (matchedMessages.length === 0) {
      const payload = {
        ok: true,
        channel_id: String(channelId),
        channel: resolvedChannel.title,
        downloaded_count: 0,
        skipped_archive_count: skippedArchiveCount,
        failed_count: 0,
        total_bytes_downloaded: 0,
        files: [],
      };
      if (globalOpts.json) {
        emitJson(payload);
      } else {
        writeLog(
          globalOpts,
          'info',
          `No matching new messages to download (${skippedArchiveCount} skipped via archive).`
        );
      }
      return;
    }

    writeLog(
      globalOpts,
      'info',
      `Downloading ${c.bold(String(matchedMessages.length))} item(s) (${c.cyan(
        formatBytes(totalBytes)
      )}) with ${threads} worker(s) across ${participatingAccounts.length} account(s)...`
    );

    const downloadedFiles: Array<{
      id: number;
      type: string;
      path: string;
      size_bytes: number;
      flood_reassignments: number;
    }> = [];
    const failedFiles: Array<{ id: number; error: string }> = [];
    const usedAccountLabels = new Set<string>();
    let totalBytesDownloaded = 0;
    const downloadStartedAt = Date.now();

    for (let idx = 0; idx < matchedMessages.length; idx++) {
      if (abortController.signal.aborted) break;
      const item = matchedMessages[idx];
      const baseLabel = path.basename(item.destPath);

      try {
        if (item.meta.type === 'text') {
          fs.mkdirSync(path.dirname(item.destPath), { recursive: true });
          const textBuf = Buffer.from(item.msg.message || '', 'utf8');
          fs.writeFileSync(item.destPath, textBuf);
          usedAccountLabels.add(accountDisplayName(reader.account));
          archive.markCompleted({
            channelId,
            msgId: item.msg.id,
            filePath: item.destPath,
            sizeBytes: textBuf.length,
            mediaType: 'text',
          });
          totalBytesDownloaded += textBuf.length;
          downloadedFiles.push({
            id: item.msg.id,
            type: 'text',
            path: item.destPath,
            size_bytes: textBuf.length,
            flood_reassignments: 0,
          });
          continue;
        }

        const { sources, totalBytes: fileSizeBytes } = await createTelegramSwarmSources({
          accounts: participatingAccounts,
          channel: resolvedChannel,
          msgId: item.msg.id,
          pool,
          onWarning: (msg) => writeLog(globalOpts, 'warn', msg),
        });

        // Fallback for Telegram photos with unknown/stripped size metadata
        if (fileSizeBytes <= 0) {
          fs.mkdirSync(path.dirname(item.destPath), { recursive: true });
          const partPath = `${item.destPath}.part`;
          await reader.client.downloadMedia(item.msg, { outputFile: partPath });
          fs.renameSync(partPath, item.destPath);
          usedAccountLabels.add(accountDisplayName(reader.account));
          const actualSize = fs.statSync(item.destPath).size;
          archive.markCompleted({
            channelId,
            msgId: item.msg.id,
            filePath: item.destPath,
            sizeBytes: actualSize,
            mediaType: item.meta.type,
          });
          totalBytesDownloaded += actualSize;
          downloadedFiles.push({
            id: item.msg.id,
            type: item.meta.type,
            path: item.destPath,
            size_bytes: actualSize,
            flood_reassignments: 0,
          });
          continue;
        }

        const byteBar = !globalOpts.json
          ? createByteProgress(
              `[${idx + 1}/${matchedMessages.length}] ${baseLabel}`,
              fileSizeBytes,
              {
                json: globalOpts.json,
                color: globalOpts.color,
                noAnim: globalOpts.noAnim,
                tabTitle: 'MirrorGram download',
                spotlight: idx === 0 && fileSizeBytes >= 5 * 1024 * 1024,
              }
            )
          : null;

        const onProgress = (ev: SwarmProgressEvent) => {
          const speedMBs = (ev.speedBytesPerSec / (1024 * 1024)).toFixed(2);
          if (globalOpts.json) {
            process.stderr.write(
              `${JSON.stringify({
                event: 'progress',
                index: idx + 1,
                total_items: matchedMessages.length,
                msg_id: item.msg.id,
                file: baseLabel,
                percent: Number(ev.percent.toFixed(1)),
                done_bytes: ev.doneBytes,
                total_bytes: ev.totalBytes,
                speed_mb_s: Number(speedMBs),
                active_workers: ev.activeWorkers,
                active_accounts: ev.activeAccounts,
                eta_seconds: ev.etaSeconds !== null ? Math.ceil(ev.etaSeconds) : null,
              })}\n`
            );
            return;
          }

          byteBar?.update(ev.doneBytes, `${ev.activeWorkers}w/${ev.activeAccounts}a`);
        };

        let result;
        try {
          result = await downloadFileSwarm({
            totalBytes: fileSizeBytes,
            destPath: item.destPath,
            sources,
            threads,
            signal: abortController.signal,
            onProgress,
            onWarning: (msg) => {
              writeLog(globalOpts, 'warn', msg);
            },
          });
          byteBar?.finish(
            `[${idx + 1}/${matchedMessages.length}] ${baseLabel} (${formatBytes(result.totalBytes)})`
          );
        } catch (dlErr) {
          byteBar?.fail(dlErr instanceof Error ? dlErr.message : String(dlErr));
          throw dlErr;
        }

        archive.markCompleted({
          channelId,
          msgId: item.msg.id,
          filePath: item.destPath,
          sizeBytes: result.totalBytes,
          mediaType: item.meta.type,
        });

        for (const label of result.activeAccountsUsed) {
          usedAccountLabels.add(label);
        }
        totalBytesDownloaded += result.downloadedBytes;
        downloadedFiles.push({
          id: item.msg.id,
          type: item.meta.type,
          path: item.destPath,
          size_bytes: result.totalBytes,
          flood_reassignments: result.floodReassignments,
        });
      } catch (err) {
        if (abortController.signal.aborted) break;
        const message = err instanceof Error ? err.message : String(err);
        failedFiles.push({ id: item.msg.id, error: message });
        writeLog(globalOpts, 'error', `Failed msg #${item.msg.id} (${baseLabel}): ${message}`);
      }
    }

    const payload = {
      ok: failedFiles.length === 0 && !abortController.signal.aborted,
      aborted: abortController.signal.aborted,
      channel_id: String(channelId),
      channel: resolvedChannel.title,
      threads,
      accounts_used: Array.from(usedAccountLabels),
      downloaded_count: downloadedFiles.length,
      skipped_archive_count: skippedArchiveCount,
      failed_count: failedFiles.length,
      total_bytes_downloaded: totalBytesDownloaded,
      total_size_human: formatBytes(totalBytesDownloaded),
      files: downloadedFiles,
      failures: failedFiles,
    };

    const outputPathResolved =
      targetDirResolved || (downloadedFiles[0]?.path ? path.dirname(downloadedFiles[0].path) : null);

    if (globalOpts.json) {
      emitJson(payload);
    } else {
      printScorecard({
        title: 'Download',
        saved: downloadedFiles.length,
        skipped: skippedArchiveCount,
        failed: failedFiles.length,
        totalBytes: totalBytesDownloaded,
        elapsedMs: Date.now() - downloadStartedAt,
        outputPath: outputPathResolved,
        json: globalOpts.json,
        color: globalOpts.color,
      });
    }

    if (failedFiles.length > 0) {
      throw new CliExitError(`${failedFiles.length} download(s) failed.`, 1);
    }

    return {
      ok: payload.ok,
      aborted: payload.aborted,
      channel_id: payload.channel_id,
      channel: payload.channel,
      downloaded_count: payload.downloaded_count,
      skipped_archive_count: payload.skipped_archive_count,
      failed_count: payload.failed_count,
      total_bytes_downloaded: payload.total_bytes_downloaded,
      total_size_human: payload.total_size_human,
      outputPath: outputPathResolved,
    };
  } finally {
    process.off('SIGINT', onSigInt);
    for (const client of pool.values()) {
      await client.disconnect().catch(() => {});
    }
  }
}

export async function executeDownloadAction(
  rawCmdOpts: DownloadCmdOptions,
  command: Command
): Promise<void> {
  const parentOpts =
    command.parent && command.parent.name() === 'download'
      ? command.parent.opts<DownloadCmdOptions>()
      : {};
  const cmdOpts: DownloadCmdOptions = { ...parentOpts, ...rawCmdOpts };
  const globalOpts = resolveGlobalOptions(command);
  await runDownloadWithOptions(cmdOpts, globalOpts);
}

export function registerDownloadRunCommand(downloadCmd: Command): void {
  const runCmd = downloadCmd
    .command('run')
    .description('Download media/messages locally with parallel 1 MiB DC workers and optional multi-account swarming');

  attachDownloadOptions(runCmd).action(executeDownloadAction);
}
