import * as p from '@clack/prompts';
import type { Command } from 'commander';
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

interface BackupAuditCmdOptions {
  dest?: string;
  retryUncertain?: boolean;
  skipUncertain?: boolean;
}

export function registerBackupAuditCommand(backupCmd: Command): void {
  backupCmd
    .command('audit')
    .description('Verify saved backup cursors against destination posts and resolve uncertain transfers')
    .option('-d, --dest <channel>', 'Filter audit to a specific destination channel')
    .option('--retry-uncertain', 'Mark matching uncertain transfers for retry on the next backup run')
    .option('--skip-uncertain', 'Mark matching uncertain transfers as manually resolved/skipped')
    .action(async (cmdOpts: BackupAuditCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      if (cmdOpts.retryUncertain && cmdOpts.skipUncertain) {
        throw new CliExitError('Cannot pass both `--retry-uncertain` and `--skip-uncertain` at the same time.', 2);
      }

      await initializeCoreStorage();

      let destFilterId: string | null = null;
      if (cmdOpts.dest && cmdOpts.dest.trim()) {
        const res = resolveChannelTarget(cmdOpts.dest, { role: 'destination' });
        if (!res.matched) {
          throw new CliExitError(
            res.ambiguous
              ? `Destination "${cmdOpts.dest}" matched multiple channels. Pass an exact -100... ID.`
              : `No saved destination channel matching "${cmdOpts.dest}" was found.`,
            2
          );
        }
        destFilterId = res.channel.channel_id;
      }

      const pairs = db
        .listBackupPairsDTO()
        .filter((pair) => !destFilterId || pair.dest_id === destFilterId);
      const uncertain = db
        .getUncertainRecordsDTO()
        .filter((u) => !destFilterId || u.dest_id === destFilterId);

      const resolutionAction: 'retry' | 'skip' | null = cmdOpts.retryUncertain
        ? 'retry'
        : cmdOpts.skipUncertain
          ? 'skip'
          : null;

      let resolvedCount = 0;
      if (resolutionAction && uncertain.length > 0) {
        if (!globalOpts.yes && !globalOpts.dryRun) {
          if (!interactive) {
            throw new CliExitError(
              `Confirmation required to ${resolutionAction} ${uncertain.length} uncertain transfer(s). Pass -y / --yes.`,
              2
            );
          }
          const ok = await p.confirm({
            message: `${resolutionAction === 'retry' ? 'Re-queue' : 'Skip'} ${uncertain.length} uncertain transfer(s)?`,
            initialValue: false,
          });
          if (p.isCancel(ok) || !ok) {
            throw new CliCancelledError('Uncertain resolution cancelled.');
          }
        }

        if (!globalOpts.dryRun) {
          for (const rec of uncertain) {
            db.resolveUncertain(Number(rec.source_id), Number(rec.dest_id), rec.msg_id, resolutionAction);
            resolvedCount++;
          }
        } else {
          resolvedCount = uncertain.length;
        }
      }

      const remainingUncertain = globalOpts.dryRun
        ? uncertain
        : db.getUncertainRecordsDTO().filter((u) => !destFilterId || u.dest_id === destFilterId);

      const payload = {
        ok: true,
        dry_run: globalOpts.dryRun,
        dest_filter: destFilterId,
        action: resolutionAction,
        resolved_count: resolvedCount,
        pairs: pairs.map((pair) => ({
          source_id: pair.source_id,
          dest_id: pair.dest_id,
          source_title: pair.source_title,
          dest_title: pair.dest_title,
          last_scanned_id: pair.last_scanned_id,
          last_verified_id: pair.last_verified_id,
          cursor_in_sync:
            pair.last_verified_id !== null && pair.last_verified_id >= pair.last_scanned_id,
          completed_count: pair.completed_count,
          relayed_count: pair.relayed_count,
          skipped_count: pair.skipped_count,
          uncertain_count: pair.uncertain_count,
          dest_completed: pair.dest_completed,
        })),
        uncertain: remainingUncertain,
      };

      if (globalOpts.json) {
        emitJson(payload);
        return;
      }

      if (resolutionAction) {
        writeLog(
          globalOpts,
          globalOpts.dryRun ? 'info' : 'success',
          `${globalOpts.dryRun ? '[dry-run] Would' : 'Did'} ${resolutionAction} ${resolvedCount} uncertain transfer(s).`
        );
      }

      if (payload.pairs.length === 0 && remainingUncertain.length === 0) {
        writeLog(globalOpts, 'warn', 'No backup cursors or uncertain transfer records found.');
        return;
      }

      if (payload.pairs.length > 0) {
        const pairRows = payload.pairs.map((pair) => [
          `${pair.source_title} → ${pair.dest_title}`,
          `#${pair.last_scanned_id}`,
          pair.last_verified_id !== null ? `#${pair.last_verified_id}` : c.dim('—'),
          String(pair.completed_count),
          pair.uncertain_count > 0 ? c.yellow(String(pair.uncertain_count)) : c.green('0'),
          pair.dest_completed ? c.green('completed') : c.cyan('active'),
        ]);
        process.stdout.write(
          `${renderTable(['Pair', 'Scanned', 'Verified', 'Done', 'Uncertain', 'State'], pairRows, c)}\n`
        );
      }

      if (remainingUncertain.length > 0) {
        process.stdout.write('\n');
        const uRows = remainingUncertain.map((u) => [
          `${u.source_title} → ${u.dest_title}`,
          `#${u.msg_id}`,
          u.method || c.dim('unknown'),
          c.yellow(u.detail ? u.detail.slice(0, 64) : 'Uncertain transfer'),
        ]);
        process.stdout.write(
          `${renderTable(['Uncertain Pair', 'Msg ID', 'Method', 'Detail'], uRows, c)}\n`
        );
      }
    });
}
