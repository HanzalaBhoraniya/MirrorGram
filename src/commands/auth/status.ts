import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  createColorizer,
  emitJson,
  renderTable,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { checkAllAccountsHealth } from '../../core/telegram.ts';
import { normalizePhoneNumber } from '../../../server/paths.ts';

interface AuthStatusCmdOptions {
  phone?: string;
  offline?: boolean;
}

export function registerAuthStatusCommand(authCmd: Command): void {
  authCmd
    .command('status')
    .description('Probe all saved Telegram accounts concurrently and display session health')
    .option('--phone <num>', 'Check a single account phone number')
    .option('--offline', 'Show cached status from tele_manager.db without contacting Telegram')
    .action(async (cmdOpts: AuthStatusCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);

      await initializeCoreStorage();

      const existing = db.listAccountsDTO();
      const targetPhone = cmdOpts.phone
        ? normalizePhoneNumber(cmdOpts.phone) || cmdOpts.phone.trim()
        : undefined;

      const skipNetwork = Boolean(cmdOpts.offline || globalOpts.dryRun);

      if (existing.length > 0 && !skipNetwork) {
        if (!globalOpts.json && process.stdout.isTTY) {
          const spinner = p.spinner();
          spinner.start(
            targetPhone
              ? `Probing account ${targetPhone}...`
              : `Probing ${existing.length} Telegram account(s) concurrently...`
          );
          await checkAllAccountsHealth(targetPhone);
          spinner.stop('Account health check complete.');
        } else {
          writeLog(
            globalOpts,
            'info',
            `Probing ${targetPhone ? '1' : existing.length} Telegram account(s)...`
          );
          await checkAllAccountsHealth(targetPhone);
        }
      } else if (globalOpts.dryRun && existing.length > 0) {
        writeLog(
          globalOpts,
          'info',
          `[dry-run] Skipping live Telegram health probe; displaying cached status for ${existing.length} account(s).`
        );
      }

      const accounts = targetPhone
        ? db.listAccountsDTO().filter((a) => a.phone === targetPhone)
        : db.listAccountsDTO();

      const payload = accounts.map((a) => ({
        phone: a.phone,
        masked_phone: a.masked_phone,
        username: a.username ? `@${a.username.replace(/^@+/, '')}` : null,
        name: a.first_name || null,
        status: a.account_status || 'unknown',
        premium: Boolean(a.premium),
        has_session: a.has_session,
        detail: a.status_detail || null,
        last_checked_at: a.last_checked_at,
      }));

      if (globalOpts.json) {
        emitJson(payload);
        return;
      }

      if (payload.length === 0) {
        writeLog(
          globalOpts,
          'warn',
          targetPhone
            ? `No account matching ${targetPhone} found in tele_manager.db.`
            : 'No Telegram accounts connected yet. Run `mirrorgram auth login` to add one.'
        );
        return;
      }

      const formatStatus = (status: string): string => {
        if (status === 'active') return c.green('active');
        if (status === 'logged_out') return c.red('logged_out');
        if (status === 'unreachable') return c.yellow('unreachable');
        return c.dim(status);
      };

      const rows = payload.map((a) => [
        c.cyan(a.masked_phone),
        a.username || c.dim('—'),
        a.name || c.dim('—'),
        formatStatus(a.status),
        a.premium ? c.magenta('Premium') : c.dim('Standard'),
        a.detail ? c.dim(a.detail.slice(0, 60)) : c.dim('OK'),
      ]);

      process.stdout.write(
        `${renderTable(['Phone', 'Username', 'Name', 'Status', 'Tier', 'Detail'], rows, c)}\n`
      );
    });
}
