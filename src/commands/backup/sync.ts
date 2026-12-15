import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { checkCatchUpStatus, runBackupJob } from '../../../server/backupEngine.ts';
import { jobManager } from '../../../server/jobManager.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  renderTable,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { resolveChannelTarget } from '../../core/resolver.ts';
import type { BackupPairSummaryDTO } from '../../types.ts';

interface BackupSyncCmdOptions {
  dest?: string;
  all?: boolean;
  offline?: boolean;
}

export function registerBackupSyncCommand(backupCmd: Command): void {
  backupCmd
    .command('sync')
    .description('Check completed destination channels for new source posts and run catch-up syncs')
    .option('-d, --dest <channel>', 'Specific destination channel to check and sync')
    .option('--all', 'Check and sync all completed destination pairs automatically')
    .option('--offline', 'Show cached pair cursors without querying Telegram (useful with --dry-run)')
    .action(async (cmdOpts: BackupSyncCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      await initializeCoreStorage();

      const allPairs = db.listBackupPairsDTO();
      const completedPairs = allPairs.filter((pair) => pair.dest_completed);
      const candidatePairs = completedPairs.length > 0 ? completedPairs : allPairs;

      if (candidatePairs.length === 0) {
        if (globalOpts.json) {
          emitJson({ ok: true, dry_run: globalOpts.dryRun, synced: 0, pairs: [] });
        } else {
          writeLog(
            globalOpts,
            'warn',
            'No backup channel pairs found in tele_manager.db. Run `mirrorgram backup run` first.'
          );
        }
        return;
      }

      let selectedPairs: BackupPairSummaryDTO[] = [];

      if (cmdOpts.all) {
        selectedPairs = candidatePairs;
      } else if (cmdOpts.dest && cmdOpts.dest.trim()) {
        const res = resolveChannelTarget(cmdOpts.dest, { role: 'destination' });
        if (!res.matched) {
          throw new CliExitError(
            res.ambiguous
              ? `Destination "${cmdOpts.dest}" matched multiple channels. Pass an exact -100... ID.`
              : `No saved destination matching "${cmdOpts.dest}" was found.`,
            2
          );
        }
        selectedPairs = candidatePairs.filter((pair) => pair.dest_id === res.channel.channel_id);
        if (selectedPairs.length === 0) {
          throw new CliExitError(
            `No tracked backup pair found for destination "${res.channel.title}" (${res.channel.channel_id}).`
          );
        }
      } else {
        if (!interactive) {
          throw new CliExitError(
            'Specify `-d <dest>` or `--all` when running `mirrorgram backup sync` non-interactively.',
            2
          );
        }
        const choice = await p.select({
          message: 'Select a destination backup pair to catch-up sync:',
          options: [
            {
              value: '__all__',
              label: `Sync ALL (${candidatePairs.length} tracked pair${candidatePairs.length === 1 ? '' : 's'})`,
            },
            ...candidatePairs.map((pair) => ({
              value: `${pair.source_id}:${pair.dest_id}`,
              label: `${pair.source_title} → ${pair.dest_title}`,
              hint: `cursor #${pair.last_scanned_id} · ${pair.completed_count} done`,
            })),
          ],
        });
        if (p.isCancel(choice)) throw new CliCancelledError();
        if (choice === '__all__') {
          selectedPairs = candidatePairs;
        } else {
          const [sId, dId] = String(choice).split(':');
          const found = candidatePairs.find((pair) => pair.source_id === sId && pair.dest_id === dId);
          if (found) selectedPairs = [found];
        }
      }

      if (globalOpts.dryRun && (cmdOpts.offline || db.listAccountsRaw().length === 0)) {
        const preview = selectedPairs.map((pair) => ({
          source_id: pair.source_id,
          dest_id: pair.dest_id,
          source_title: pair.source_title,
          dest_title: pair.dest_title,
          last_scanned_id: pair.last_scanned_id,
          completed_count: pair.completed_count,
          dest_completed: pair.dest_completed,
          associated_list_title: pair.associated_list_title,
        }));
        if (globalOpts.json) {
          emitJson({ ok: true, dry_run: true, offline: true, pairs: preview });
        } else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would check catch-up status and sync ${preview.length} pair(s):`
          );
          const rows = preview.map((r) => [
            `${r.source_title} → ${r.dest_title}`,
            `#${r.last_scanned_id}`,
            String(r.completed_count),
            r.dest_completed ? c.green('completed') : c.yellow('in_progress'),
          ]);
          process.stdout.write(`${renderTable(['Pair', 'Cursor', 'Done', 'Status'], rows, c)}\n`);
        }
        return;
      }

      const abortController = new AbortController();
      const onSigInt = () => {
        writeLog(globalOpts, 'warn', 'Stopping catch-up sync safely...');
        abortController.abort();
      };
      process.on('SIGINT', onSigInt);

      const results: Array<{
        source_id: string;
        dest_id: string;
        source_title: string;
        dest_title: string;
        last_scanned_id: number;
        latest_source_id: number | null;
        estimated_new_messages: number | null;
        action: string;
        summary?: string;
      }> = [];

      try {
        for (const pair of selectedPairs) {
          if (abortController.signal.aborted) break;
          writeLog(globalOpts, 'info', `Checking catch-up status: ${pair.source_title} → ${pair.dest_title}...`);

          const status = await checkCatchUpStatus(Number(pair.source_id), Number(pair.dest_id));
          if (status.estimated_new_messages <= 0) {
            results.push({
              source_id: pair.source_id,
              dest_id: pair.dest_id,
              source_title: pair.source_title,
              dest_title: pair.dest_title,
              last_scanned_id: status.last_scanned_id,
              latest_source_id: status.latest_source_id,
              estimated_new_messages: 0,
              action: 'up_to_date',
            });
            writeLog(globalOpts, 'success', `"${pair.dest_title}" is already up to date (#${status.last_scanned_id}).`);
            continue;
          }

          if (globalOpts.dryRun) {
            results.push({
              source_id: pair.source_id,
              dest_id: pair.dest_id,
              source_title: pair.source_title,
              dest_title: pair.dest_title,
              last_scanned_id: status.last_scanned_id,
              latest_source_id: status.latest_source_id,
              estimated_new_messages: status.estimated_new_messages,
              action: 'would_sync',
            });
            writeLog(
              globalOpts,
              'info',
              `[dry-run] "${pair.dest_title}" has ~${status.estimated_new_messages} new post(s) (#${status.last_scanned_id} → #${status.latest_source_id}).`
            );
            continue;
          }

          let lastLogCount = jobManager.getState().logs.length;
          const unsub = jobManager.subscribe((state) => {
            if (state.logs.length > lastLogCount) {
              for (const entry of state.logs.slice(lastLogCount)) {
                writeLog(globalOpts, entry.level, entry.message);
              }
              lastLogCount = state.logs.length;
            }
          });

          try {
            const summary = await runBackupJob({
              sourceId: Number(pair.source_id),
              destId: Number(pair.dest_id),
              signal: abortController.signal,
            });
            results.push({
              source_id: pair.source_id,
              dest_id: pair.dest_id,
              source_title: pair.source_title,
              dest_title: pair.dest_title,
              last_scanned_id: status.last_scanned_id,
              latest_source_id: status.latest_source_id,
              estimated_new_messages: status.estimated_new_messages,
              action: 'synced',
              summary,
            });
          } finally {
            unsub();
          }
        }
      } finally {
        process.off('SIGINT', onSigInt);
      }

      if (globalOpts.json) {
        emitJson({
          ok: true,
          dry_run: globalOpts.dryRun,
          checked: results.length,
          results,
        });
      } else {
        const rows = results.map((r) => [
          `${r.source_title} → ${r.dest_title}`,
          `#${r.last_scanned_id}`,
          r.latest_source_id !== null ? `#${r.latest_source_id}` : c.dim('—'),
          String(r.estimated_new_messages ?? 0),
          r.action === 'synced'
            ? c.green('synced')
            : r.action === 'up_to_date'
              ? c.cyan('up_to_date')
              : c.yellow(r.action),
        ]);
        process.stdout.write(
          `${renderTable(['Pair', 'Cursor', 'Latest', 'New', 'Result'], rows, c)}\n`
        );
      }
    });
}
