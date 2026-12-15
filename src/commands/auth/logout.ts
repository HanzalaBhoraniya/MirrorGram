import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { logoutAccountSession } from '../../core/telegram.ts';
import type { AccountDTO } from '../../types.ts';
import { appendDiagnosticLog, normalizePhoneNumber } from '../../../server/paths.ts';

function matchAccountArg(accounts: AccountDTO[], query: string): AccountDTO | null {
  const trimmed = query.trim();
  const normalizedPhone = normalizePhoneNumber(trimmed);
  const lower = trimmed.toLowerCase().replace(/^@+/, '');

  return (
    accounts.find((a) => a.phone === normalizedPhone || a.phone === trimmed) ||
    accounts.find((a) => a.masked_phone === trimmed) ||
    accounts.find((a) => (a.username || '').replace(/^@+/, '').toLowerCase() === lower) ||
    accounts.find((a) => (a.first_name || '').trim().toLowerCase() === lower) ||
    null
  );
}

export function registerAuthLogoutCommand(authCmd: Command): void {
  authCmd
    .command('logout [account]')
    .description('Sign out and remove a Telegram account cleanly from tele_manager.db')
    .action(async (accountArg: string | undefined, _cmdOpts: Record<string, unknown>, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      await initializeCoreStorage();
      const accounts = db.listAccountsDTO();

      if (accounts.length === 0) {
        throw new CliExitError('No saved Telegram accounts found in tele_manager.db.');
      }

      let target: AccountDTO | null = null;
      if (accountArg && accountArg.trim()) {
        target = matchAccountArg(accounts, accountArg);
        if (!target) {
          throw new CliExitError(
            `Account "${accountArg}" not found. Run \`mirrorgram auth status --offline\` to see saved accounts.`
          );
        }
      } else {
        if (!interactive) {
          throw new CliExitError(
            'Specify an account phone number or @username in non-interactive mode: `mirrorgram auth logout <account>`.',
            2
          );
        }
        const selected = await p.select({
          message: 'Select the Telegram account to log out and remove:',
          options: accounts.map((a) => ({
            value: a.phone,
            label: `${a.first_name || a.masked_phone}${a.username ? ` (@${a.username})` : ''} [${a.masked_phone}]`,
            hint: a.account_status || 'unknown',
          })),
        });
        if (p.isCancel(selected)) throw new CliCancelledError();
        target = accounts.find((a) => a.phone === String(selected)) || null;
      }

      if (!target) {
        throw new CliExitError('Could not resolve target account.');
      }

      const display = [
        target.first_name,
        target.username ? `@${target.username}` : '',
        target.masked_phone,
      ]
        .filter(Boolean)
        .join(' · ');

      if (!globalOpts.yes) {
        if (!interactive) {
          throw new CliExitError('Confirmation required. Pass -y / --yes to skip confirmation.', 2);
        }
        const confirmed = await p.confirm({
          message: `Remove account ${display} from tele_manager.db and terminate its session?`,
          initialValue: false,
        });
        if (p.isCancel(confirmed) || !confirmed) {
          throw new CliCancelledError('Logout cancelled.');
        }
      }

      if (globalOpts.dryRun) {
        const result = {
          dry_run: true,
          action: 'auth_logout',
          phone: target.phone,
          masked_phone: target.masked_phone,
          username: target.username,
        };
        if (globalOpts.json) {
          emitJson(result);
        } else {
          writeLog(globalOpts, 'info', `[dry-run] Would sign out and delete ${c.cyan(display)} from tele_manager.db.`);
        }
        return;
      }

      await logoutAccountSession(target.phone);
      db.deleteAccount(target.phone);
      appendDiagnosticLog('INFO', 'cli_account_deleted', { phone: target.phone });

      if (globalOpts.json) {
        emitJson({
          ok: true,
          removed: {
            phone: target.phone,
            masked_phone: target.masked_phone,
            username: target.username,
          },
        });
      } else {
        writeLog(globalOpts, 'success', `Removed account ${c.cyan(display)} from tele_manager.db.`);
      }
    });
}
