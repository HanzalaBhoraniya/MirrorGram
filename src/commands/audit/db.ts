import * as p from '@clack/prompts';
import type { Command } from 'commander';
import path from 'path';
import { DB_BACKUP_DIR, DB_PATH } from '../../../server/paths.ts';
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
import { withSpinner } from '../../core/progress.ts';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.floor(bytes))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

interface AuditDbCmdOptions {
  verify?: boolean;
  backup?: boolean;
  recover?: boolean;
}

export function registerAuditDbCommand(auditCmd: Command): void {
  auditCmd
    .command('db')
    .description('Verify SQLite integrity (PRAGMA integrity_check), create safety snapshots, or recover via REINDEX/VACUUM')
    .option('--verify', 'Run read-only PRAGMA integrity_check and show database stats (default)')
    .option('--backup', 'Create a safety snapshot of tele_manager.db in db_backups/')
    .option('--recover', 'Create a before-repair snapshot and run REINDEX + VACUUM recovery')
    .action(async (cmdOpts: AuditDbCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      const selectedModes = [
        cmdOpts.verify ? 'verify' : null,
        cmdOpts.backup ? 'backup' : null,
        cmdOpts.recover ? 'recover' : null,
      ].filter((m): m is 'verify' | 'backup' | 'recover' => m !== null);

      if (selectedModes.length > 1) {
        throw new CliExitError(
          'Specify only one of `--verify`, `--backup`, or `--recover` per command.',
          2
        );
      }

      const mode: 'verify' | 'backup' | 'recover' = selectedModes[0] || 'verify';

      await initializeCoreStorage();

      if (mode === 'verify') {
        const integrity = await withSpinner(
          'Running SQLite integrity check...',
          async () => db.verifyIntegrity(),
          { json: globalOpts.json, color: globalOpts.color, delayMs: 80 }
        );
        const stats = db.getStats();
        const backups = db.listBackups();

        const payload = {
          ok: integrity.ok,
          mode: 'verify',
          dry_run: globalOpts.dryRun,
          integrity,
          stats,
          backups_dir: DB_BACKUP_DIR,
          backups_count: backups.length,
          latest_backup: backups[0] || null,
        };

        if (globalOpts.json) {
          emitJson(payload);
        } else {
          const rows: string[][] = [
            ['Database Path', c.dim(stats.path)],
            ['Integrity Check', integrity.ok ? c.green('ok') : c.red(integrity.detail)],
            ['Database Size', formatBytes(stats.size_bytes)],
            ['Accounts', String(stats.accounts)],
            ['Active Channels', String(stats.channels)],
            ['Channel Access Rows', String(stats.channel_access)],
            ['Transfer History', String(stats.transfer_history)],
            ['Saved Cursors', String(stats.cursors)],
            ['Safety Backups', `${backups.length} in ${c.dim(DB_BACKUP_DIR)}`],
          ];
          process.stdout.write(`${renderTable(['Metric', 'Value'], rows, c)}\n`);
        }

        if (!integrity.ok) {
          throw new CliExitError(`SQLite integrity check failed: ${integrity.detail}`, 1);
        }
        return;
      }

      if (mode === 'backup') {
        const stats = db.getStats();
        if (globalOpts.dryRun) {
          const payload = {
            ok: true,
            mode: 'backup',
            dry_run: true,
            db_path: DB_PATH,
            backups_dir: DB_BACKUP_DIR,
            estimated_size_bytes: stats.size_bytes,
          };
          if (globalOpts.json) {
            emitJson(payload);
          } else {
            writeLog(
              globalOpts,
              'info',
              `[dry-run] Would snapshot ${c.dim(DB_PATH)} (${formatBytes(stats.size_bytes)}) into ${c.cyan(DB_BACKUP_DIR)}`
            );
          }
          return;
        }

        const snapshot = await withSpinner(
          'Creating SQLite safety snapshot...',
          async () => db.createSafetyBackup('cli'),
          { json: globalOpts.json, color: globalOpts.color, delayMs: 80 }
        );
        const fullPath = path.join(DB_BACKUP_DIR, snapshot.filename);
        const backups = db.listBackups();

        const payload = {
          ok: true,
          mode: 'backup',
          dry_run: false,
          backup_file: snapshot.filename,
          backup_path: fullPath,
          size_bytes: snapshot.size_bytes,
          created_at: snapshot.created_at,
          backups_count: backups.length,
        };

        if (globalOpts.json) {
          emitJson(payload);
        } else {
          writeLog(
            globalOpts,
            'success',
            `Created SQLite safety snapshot: ${c.cyan(snapshot.filename)} (${formatBytes(snapshot.size_bytes)})`
          );
          writeLog(globalOpts, 'info', `Saved to ${c.dim(fullPath)} (${backups.length} backup(s) retained).`);
        }
        return;
      }

      // mode === 'recover'
      if (globalOpts.dryRun) {
        const integrity = db.verifyIntegrity();
        const payload = {
          ok: integrity.ok,
          mode: 'recover',
          dry_run: true,
          current_integrity: integrity,
          planned_steps: ['createSafetyBackup(before_repair)', 'REINDEX', 'VACUUM', 'PRAGMA integrity_check'],
        };
        if (globalOpts.json) {
          emitJson(payload);
        } else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would snapshot DB, run REINDEX + VACUUM, and verify integrity (current status: ${
              integrity.ok ? c.green('ok') : c.red(integrity.detail)
            }).`
          );
        }
        return;
      }

      if (!globalOpts.yes && interactive) {
        const confirmed = await p.confirm({
          message: 'Create a safety snapshot and run SQLite REINDEX + VACUUM recovery on tele_manager.db?',
          initialValue: true,
        });
        if (p.isCancel(confirmed) || !confirmed) {
          throw new CliCancelledError('Database recovery cancelled.');
        }
      }

      const result = await withSpinner(
        'Snapshotting database and running REINDEX + VACUUM recovery...',
        async () => db.runIntegrityAndRepair(),
        { json: globalOpts.json, color: globalOpts.color }
      );
      const stats = db.getStats();
      const backups = db.listBackups();

      const payload = {
        ok: result.ok,
        mode: 'recover',
        dry_run: false,
        integrity: result,
        stats,
        latest_backup: backups[0] || null,
      };

      if (globalOpts.json) {
        emitJson(payload);
      } else {
        writeLog(
          globalOpts,
          result.ok ? 'success' : 'error',
          `SQLite recovery ${result.ok ? 'completed cleanly' : 'reported issues'}: ${result.detail} (size: ${formatBytes(
            stats.size_bytes
          )})`
        );
      }

      if (!result.ok) {
        throw new CliExitError(`SQLite recovery finished with errors: ${result.detail}`, 1);
      }
    });
}
