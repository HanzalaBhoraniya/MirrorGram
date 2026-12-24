import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { Api } from 'telegram';
import { connectAccountClient } from '../../core/broadcaster.ts';
import { initializeCoreStorage } from '../../core/db.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { withSpinner } from '../../core/progress.ts';
import {
  formatTelegramScheduleError,
  resolveCliActiveAccount,
  resolveTelegramChatPeer,
} from '../../core/qol.ts';
import { accountDisplayName } from '../../../server/telegramClient.ts';

interface ScheduleRemoveOpts {
  target?: string;
  id?: string;
  account?: string;
}

function parseScheduledIds(raw: string): number[] {
  const parts = String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new CliExitError('Specify at least one scheduled message ID via `--id <ids>`.', 2);
  }
  const ids: number[] = [];
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n <= 0) {
      throw new CliExitError(`Invalid scheduled message ID "${part}". Expected positive integers.`, 2);
    }
    ids.push(n);
  }
  return Array.from(new Set(ids));
}

export function registerScheduleRemoveCommand(scheduleCmd: Command): void {
  scheduleCmd
    .command('remove')
    .description('Cancel one or more pending scheduled messages by ID')
    .option('-t, --target <target>', 'Target chat (@username, channel title/ID, or "me")')
    .option('--id <msg_ids>', 'Comma-separated scheduled message IDs to cancel')
    .option('--account <id>', 'Account phone, @username, or name')
    .action(async (cmdOpts: ScheduleRemoveOpts, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const interactive = canPromptInteractively(globalOpts);

      let targetRaw = (cmdOpts.target || '').trim();
      if (!targetRaw) {
        if (!interactive) {
          throw new CliExitError('Target chat is required. Pass `-t <target>`.', 2);
        }
        const entered = await p.text({
          message: 'Target chat ("me", @username, channel title, or ID):',
          initialValue: 'me',
          validate: (v) => (!v || !v.trim() ? 'Target chat is required.' : undefined),
        });
        if (p.isCancel(entered)) throw new CliCancelledError();
        targetRaw = String(entered).trim();
      }

      let idRaw = (cmdOpts.id || '').trim();
      if (!idRaw) {
        if (!interactive) {
          throw new CliExitError('Scheduled message ID(s) required. Pass `--id <id1,id2>`.', 2);
        }
        const enteredId = await p.text({
          message: 'Scheduled message ID(s) to cancel (comma-separated):',
          validate: (v) => (!v || !v.trim() ? 'Enter at least one message ID.' : undefined),
        });
        if (p.isCancel(enteredId)) throw new CliCancelledError();
        idRaw = String(enteredId).trim();
      }

      const ids = parseScheduledIds(idRaw);

      if (globalOpts.dryRun) {
        const payload = {
          ok: true,
          dry_run: true,
          target: targetRaw,
          ids,
          cancelled: 0,
        };
        if (globalOpts.json) emitJson(payload);
        else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would cancel ${ids.length} scheduled message(s) (${ids.join(', ')}) in "${targetRaw}".`
          );
        }
        return;
      }

      if (!globalOpts.yes) {
        if (!interactive) {
          throw new CliExitError(
            `Cancelling scheduled message(s) requires confirmation. Re-run with \`--yes\` or \`--dry-run\`.`,
            2
          );
        }
        const ok = await p.confirm({
          message: `Cancel scheduled message ID(s) [${ids.join(', ')}] in "${targetRaw}"?`,
          initialValue: true,
        });
        if (p.isCancel(ok) || !ok) {
          throw new CliCancelledError('Cancel scheduled message operation aborted.');
        }
      }

      await initializeCoreStorage();
      const account = await resolveCliActiveAccount(
        cmdOpts.account,
        interactive,
        'Select Telegram account:'
      );
      const { client } = await withSpinner(
        'Connecting to Telegram...',
        () => connectAccountClient(account),
        { json: globalOpts.json, color: globalOpts.color }
      );
      try {
        const resolved = await resolveTelegramChatPeer(client, targetRaw);
        try {
          await client.invoke(
            new Api.messages.DeleteScheduledMessages({
              peer: resolved.inputPeer,
              id: ids,
            })
          );
        } catch (err) {
          throw new CliExitError(formatTelegramScheduleError(err), 1);
        }

        if (globalOpts.json) {
          emitJson({
            ok: true,
            account: accountDisplayName(account),
            target: resolved.displayLabel,
            cancelled_ids: ids,
          });
        } else {
          writeLog(
            globalOpts,
            'success',
            `Cancelled ${ids.length} scheduled message(s) (${ids.join(', ')}) in "${resolved.displayLabel}".`
          );
        }
      } finally {
        await client.disconnect().catch(() => {});
      }
    });
}
