import type { Command } from 'commander';
import { jobManager } from '../../../server/jobManager.ts';
import { maskPhone } from '../../../server/paths.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  createColorizer,
  emitJson,
  renderTable,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { runPermissionMatrixRefresh } from '../../core/telegram.ts';
import { extractNoForwards } from './list.ts';

interface ChannelPermissionsCmdOptions {
  offline?: boolean;
}

export function registerChannelPermissionsCommand(channelCmd: Command): void {
  channelCmd
    .command('permissions')
    .description('Audit Account × Channel permissions (is_owner, is_admin, can_post, can_read, noforwards) and cache access hashes')
    .option('--offline', 'Display cached permission matrix from tele_manager.db without contacting Telegram')
    .action(async (cmdOpts: ChannelPermissionsCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);

      await initializeCoreStorage();

      const skipNetwork = Boolean(cmdOpts.offline || globalOpts.dryRun);
      let summary: string | null = null;

      if (!skipNetwork) {
        const abortController = new AbortController();
        const onSigInt = () => {
          writeLog(globalOpts, 'warn', 'Stopping permission audit safely...');
          abortController.abort();
        };
        process.on('SIGINT', onSigInt);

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
          summary = await runPermissionMatrixRefresh(abortController.signal);
        } finally {
          unsub();
          process.off('SIGINT', onSigInt);
        }
      } else if (globalOpts.dryRun) {
        writeLog(
          globalOpts,
          'info',
          '[dry-run] Skipping live Telegram permission refresh; showing cached matrix from tele_manager.db.'
        );
      }

      const matrixRows = db.listChannelAccessDTO();
      const payload = matrixRows.map((row) => ({
        account_phone: row.account_phone,
        masked_phone: maskPhone(row.account_phone),
        channel_id: row.channel_id,
        title: row.title || `Channel ${row.channel_id}`,
        role: row.channel_type === 'source' ? 'source' : 'dest',
        is_owner: Boolean(row.is_owner),
        is_admin: Boolean(row.is_admin),
        can_post: Boolean(row.can_post),
        can_read: Boolean(row.can_read),
        noforwards: extractNoForwards(row.permission_detail),
        access_state: row.access_state,
        verify_error: row.verify_error,
        last_verified_at: row.last_verified_at,
      }));

      if (globalOpts.json) {
        emitJson({
          ok: true,
          dry_run: globalOpts.dryRun,
          offline: Boolean(cmdOpts.offline),
          summary,
          matrix: payload,
        });
        return;
      }

      if (summary) {
        writeLog(globalOpts, 'success', summary);
      }

      if (payload.length === 0) {
        writeLog(
          globalOpts,
          'warn',
          'No permission records found yet. Connect an account and import channels first.'
        );
        return;
      }

      const yn = (val: boolean, colorOn: (s: string) => string) => (val ? colorOn('yes') : c.dim('no'));
      const formatState = (state: string) => {
        if (state === 'verified') return c.green('verified');
        if (state === 'unreachable') return c.yellow('unreachable');
        return c.red(state);
      };

      const tableRows = payload.map((r) => [
        c.cyan(r.masked_phone),
        r.title,
        r.role === 'source' ? c.cyan('SRC') : c.green('DST'),
        yn(r.is_owner, c.magenta),
        yn(r.is_admin, c.cyan),
        yn(r.can_post, c.green),
        yn(r.can_read, c.green),
        r.noforwards ? c.yellow('yes') : c.dim('no'),
        formatState(r.access_state),
      ]);

      process.stdout.write(
        `${renderTable(
          ['Account', 'Channel', 'Role', 'Owner', 'Admin', 'Post', 'Read', 'NoFwd', 'State'],
          tableRows,
          c
        )}\n`
      );
    });
}
