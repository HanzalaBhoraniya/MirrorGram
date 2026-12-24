import type { Command } from 'commander';
import type { TelegramClient } from 'telegram';
import {
  populateListChannelFromDestination,
  runCreateImageListChannelJob,
} from '../../../server/catalogEngine.ts';
import type { RawChannelRecord } from '../../../server/db.ts';
import { jobManager } from '../../../server/jobManager.ts';
import { findWorkingAccountForChannel } from '../../../server/telegramClient.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  CliExitError,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { createItemProgress, withSpinner } from '../../core/progress.ts';
import {
  resolveChannelTarget,
  resolveOrPromptSavedChannel,
} from '../../core/resolver.ts';

interface CatalogListChannelCmdOptions {
  source?: string;
  dest?: string;
  photosOnly?: boolean;
  reset?: boolean;
}

export function registerCatalogListChannelCommand(catalogCmd: Command): void {
  catalogCmd
    .command('list-channel')
    .description('Build or update an Image List Channel with truncated captions and direct Telegram post links')
    .option('-s, --source <channel>', 'Channel to index images from (ID, @username, t.me link, or fuzzy title)')
    .option('-d, --dest <list_channel>', 'Existing destination list channel (omit to auto-create/reuse "<Title> list")')
    .option('--photos-only', 'Index only native Telegram photos (skip image documents)')
    .option('--reset', 'Reset saved list cursor and re-index from post #1')
    .action(async (cmdOpts: CatalogListChannelCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);

      await initializeCoreStorage();

      let sourceRecord: RawChannelRecord | null = null;
      let sourceLocator: string;
      let sourceLabel: string;

      if (cmdOpts.source && cmdOpts.source.trim()) {
        const res = resolveChannelTarget(cmdOpts.source.trim());
        if (res.matched) {
          sourceRecord = db.getChannel(Number(res.channel.channel_id), res.channel.channel_type);
          sourceLocator = String(res.channel.channel_id);
          sourceLabel = res.channel.title;
        } else if (res.ambiguous) {
          const picked = await resolveOrPromptSavedChannel(cmdOpts.source.trim(), {
            message: 'Select the channel to index into an Image List Channel:',
            globalOpts,
          });
          sourceRecord = db.getChannel(Number(picked.channel.channel_id), picked.channel.channel_type);
          sourceLocator = String(picked.channel.channel_id);
          sourceLabel = picked.channel.title;
        } else if (res.externalLocator) {
          sourceLocator = res.externalLocator;
          sourceLabel = res.externalLocator;
        } else {
          throw new CliExitError(
            `No saved channel matching "${cmdOpts.source}" was found. Pass a -100... ID, @username, t.me link, or run \`mirrorgram channel list\`.`
          );
        }
      } else {
        const picked = await resolveOrPromptSavedChannel(undefined, {
          message: 'Select a channel to index into an Image List Channel:',
          globalOpts,
        });
        sourceRecord = db.getChannel(Number(picked.channel.channel_id), picked.channel.channel_type);
        sourceLocator = String(picked.channel.channel_id);
        sourceLabel = picked.channel.title;
      }

      let destRecord: RawChannelRecord | null = null;
      if (cmdOpts.dest && cmdOpts.dest.trim()) {
        const { channel: destDto } = await resolveOrPromptSavedChannel(cmdOpts.dest.trim(), {
          message: 'Select the destination Image List Channel:',
          role: 'destination',
          globalOpts,
        });
        destRecord = db.getChannel(Number(destDto.channel_id), 'destination');
        if (!destRecord) {
          throw new CliExitError(`Destination list channel ${destDto.channel_id} could not be loaded.`);
        }
        if (sourceRecord && sourceRecord.channel_id === destRecord.channel_id) {
          throw new CliExitError('Source channel and destination list channel must be different.', 2);
        }
      }

      const strictPhotosOnly = Boolean(cmdOpts.photosOnly);
      const resetProgress = Boolean(cmdOpts.reset);

      if (globalOpts.dryRun) {
        const linkedLists = sourceRecord ? db.getKnownListChannels(sourceRecord.channel_id) : [];
        const targetListTitle = destRecord
          ? destRecord.title
          : linkedLists.length === 1
            ? linkedLists[0].title
            : `${sourceLabel} list`;
        const targetListId = destRecord
          ? String(destRecord.channel_id)
          : linkedLists.length === 1
            ? String(linkedLists[0].channel_id)
            : null;
        const progress =
          sourceRecord && (destRecord || linkedLists.length === 1)
            ? db.loadProgress(
                sourceRecord.channel_id,
                destRecord ? destRecord.channel_id : linkedLists[0].channel_id
              )
            : { done: new Set<number>(), cursor: 0 };

        const payload = {
          ok: true,
          dry_run: true,
          action: 'catalog_list_channel',
          source_id: sourceRecord ? String(sourceRecord.channel_id) : null,
          source: sourceLabel,
          dest_list_id: targetListId,
          dest_list_title: targetListTitle,
          will_auto_create: !destRecord && linkedLists.length === 0,
          photos_only: strictPhotosOnly,
          reset_progress: resetProgress,
          current_cursor: resetProgress ? 0 : progress.cursor,
          already_indexed: resetProgress ? 0 : progress.done.size,
        };

        if (globalOpts.json) {
          emitJson(payload);
        } else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would index ${strictPhotosOnly ? 'native photos' : 'all images'} from ${c.bold(
              sourceLabel
            )} → ${c.cyan(targetListTitle)} (${
              payload.will_auto_create ? 'auto-create + promote Co-Admins' : `resume from #${payload.current_cursor}`
            })`
          );
        }
        return;
      }

      const abortController = new AbortController();
      const onSigInt = () => {
        writeLog(globalOpts, 'warn', 'Stopping Image List Channel indexing safely...');
        abortController.abort();
      };
      process.on('SIGINT', onSigInt);

      let lastLogCount = jobManager.getState().logs.length;
      let listBar: ReturnType<typeof createItemProgress> | null = null;
      const unsub = jobManager.subscribe((state) => {
        if (!globalOpts.json && state.status === 'running' && state.overall_total && state.overall_total > 0) {
          if (!listBar) {
            listBar = createItemProgress('List channel', state.overall_total, {
              json: globalOpts.json,
              color: globalOpts.color,
            });
          }
          listBar.set(state.overall_done, state.phase);
        }
        if (state.logs.length > lastLogCount) {
          for (const entry of state.logs.slice(lastLogCount)) {
            writeLog(globalOpts, entry.level, entry.message);
          }
          lastLogCount = state.logs.length;
        }
      });

      try {
        let summary: string;
        let indexedCount: number | null = null;

        if (destRecord) {
          // Explicit destination list channel
          const pool = new Map<string, TelegramClient>();
          try {
            if (!sourceRecord) {
              const resolved = await withSpinner(
                `Resolving source "${sourceLocator}"...`,
                () =>
                  findWorkingAccountForChannel(sourceLocator, {
                    requireCanPost: false,
                    pool,
                    persist: false,
                  }),
                { json: globalOpts.json, color: globalOpts.color }
              );
              sourceRecord = resolved.channel;
            }
            writeLog(
              globalOpts,
              'info',
              `Indexing images from ${c.bold(sourceRecord.title)} → ${c.cyan(destRecord.title)}...`
            );
            indexedCount = await populateListChannelFromDestination({
              destChan: sourceRecord,
              targetChan: destRecord,
              strictPhotosOnly,
              resetProgress,
              signal: abortController.signal,
              pool,
            });
            summary = `Image List Channel "${destRecord.title}" updated with ${indexedCount} new image post(s).`;
          } finally {
            (listBar as ReturnType<typeof createItemProgress> | null)?.clear();
            for (const client of pool.values()) {
              await client.disconnect().catch(() => {});
            }
          }
        } else {
          // Auto-create / reuse linked "<Title> list" channel
          writeLog(
            globalOpts,
            'info',
            `Updating linked Image List Channel for ${c.bold(sourceLabel)}...`
          );
          summary = await runCreateImageListChannelJob({
            target: sourceLocator,
            strictPhotosOnly,
            resetProgress,
            signal: abortController.signal,
          });
          const countMatch = summary.match(/with (\d+) new image post/);
          indexedCount = countMatch ? Number(countMatch[1]) : null;
        }

        const payload = {
          ok: !abortController.signal.aborted,
          aborted: abortController.signal.aborted,
          source_id: sourceRecord ? String(sourceRecord.channel_id) : null,
          source: sourceRecord?.title || sourceLabel,
          dest_list_id: destRecord ? String(destRecord.channel_id) : null,
          dest_list_title: destRecord?.title || null,
          photos_only: strictPhotosOnly,
          reset_progress: resetProgress,
          indexed_count: indexedCount,
          summary,
        };

        if (globalOpts.json) {
          emitJson(payload);
        } else {
          writeLog(
            globalOpts,
            abortController.signal.aborted ? 'warn' : 'success',
            summary
          );
        }
      } finally {
        (listBar as ReturnType<typeof createItemProgress> | null)?.clear();
        unsub();
        process.off('SIGINT', onSigInt);
      }
    });
}
