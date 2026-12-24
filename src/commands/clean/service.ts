import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { connectAccountClient } from '../../core/broadcaster.ts';
import { initializeCoreStorage } from '../../core/db.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { withSpinner } from '../../core/progress.ts';
import {
  isServiceActionMessage,
  resolveCliActiveAccount,
  resolveTelegramChatPeer,
  selectDeleteMessagesMethod,
  type CleanableMessageLike,
} from '../../core/qol.ts';
import { accountDisplayName, telegramErrorMessage } from '../../../server/telegramClient.ts';
import { deleteMessageIdsInBatches } from './my-messages.ts';

interface CleanServiceOpts {
  channel?: string;
  limit?: string;
  account?: string;
}

function parseScanLimit(raw?: string): number {
  if (!raw || !raw.trim()) return 500;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > 10000) {
    throw new CliExitError(`Invalid --limit "${raw}". Expected an integer between 1 and 10000.`, 2);
  }
  return n;
}

export function registerCleanServiceCommand(cleanCmd: Command): void {
  cleanCmd
    .command('service')
    .description('Remove join/leave/pin/title-change service notices from a group or channel')
    .option('-c, --channel <channel_or_group>', 'Target channel or group (title, -100... ID, @username)')
    .option('--limit <n>', 'Maximum recent messages to scan', '500')
    .option('--account <id>', 'Account phone, @username, or name')
    .action(async (cmdOpts: CleanServiceOpts, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      let targetInput = cmdOpts.channel?.trim() || '';
      if (!targetInput) {
        if (!interactive) {
          throw new CliExitError(
            'Target channel or group is required. Pass `-c <channel_or_group>`.',
            2
          );
        }
        const entered = await p.text({
          message: 'Target channel or group (title, -100... ID, or @username):',
          validate: (v) => (!v || !v.trim() ? 'Target channel or group is required.' : undefined),
        });
        if (p.isCancel(entered)) throw new CliCancelledError();
        targetInput = String(entered).trim();
      }

      const scanLimit = parseScanLimit(cmdOpts.limit);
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
        const resolved = await resolveTelegramChatPeer(client, targetInput);
        const method = selectDeleteMessagesMethod(resolved.entity);

        const matched: Array<{ id: number; actionType: string; date: number }> = [];
        let scanned = 0;

        for await (const msg of client.iterMessages(resolved.inputPeer, { limit: scanLimit })) {
          scanned++;
          const m = msg as unknown as CleanableMessageLike & {
            action?: { className?: string };
          };
          if (isServiceActionMessage(m)) {
            matched.push({
              id: Number(m.id),
              actionType: m.action?.className || 'MessageService',
              date: Number(m.date || 0),
            });
          }
        }

        if (matched.length === 0) {
          if (globalOpts.json) {
            emitJson({
              ok: true,
              dry_run: globalOpts.dryRun,
              chat: resolved.displayLabel,
              method,
              scanned,
              matched: 0,
              deleted: 0,
              samples: [],
            });
          } else {
            writeLog(
              globalOpts,
              'info',
              `Scanned ${scanned} message(s) in "${resolved.displayLabel}" — 0 service notices found.`
            );
          }
          return;
        }

        const samples = matched.slice(0, 5).map((item) => ({
          id: item.id,
          action: item.actionType,
          date: item.date ? new Date(item.date * 1000).toISOString() : null,
        }));

        if (!globalOpts.json) {
          writeLog(
            globalOpts,
            'info',
            `Scanned ${scanned} message(s) in ${c.bold(resolved.displayLabel)} (${accountDisplayName(account)}):`
          );
          writeLog(
            globalOpts,
            'info',
            `Found ${c.cyan(String(matched.length))} service action message(s) · Delete method: ${method}`
          );
          for (const s of samples) {
            writeLog(globalOpts, 'info', `  #${s.id} [${s.action}] (${s.date || 'n/a'})`);
          }
        }

        if (globalOpts.dryRun) {
          const payload = {
            ok: true,
            dry_run: true,
            chat: resolved.displayLabel,
            method,
            scanned,
            matched: matched.length,
            deleted: 0,
            samples,
          };
          if (globalOpts.json) emitJson(payload);
          else {
            writeLog(
              globalOpts,
              'info',
              `[dry-run] Would delete ${matched.length} service action message(s). No changes made.`
            );
          }
          return;
        }

        if (!globalOpts.yes) {
          if (!interactive) {
            throw new CliExitError(
              `Deleting ${matched.length} service notice(s) requires confirmation. Re-run with \`--yes\` or \`--dry-run\`.`,
              2
            );
          }
          const ok = await p.confirm({
            message: `Delete ${matched.length} service action notice(s) in "${resolved.displayLabel}"?`,
            initialValue: false,
          });
          if (p.isCancel(ok) || !ok) {
            throw new CliCancelledError('Service message cleanup cancelled.');
          }
        }

        try {
          const res = await deleteMessageIdsInBatches(
            client,
            resolved.entity,
            resolved.inputPeer,
            matched.map((m) => m.id)
          );
          if (globalOpts.json) {
            emitJson({
              ok: true,
              chat: resolved.displayLabel,
              method: res.method,
              scanned,
              matched: matched.length,
              deleted: res.deleted,
            });
          } else {
            writeLog(
              globalOpts,
              'success',
              `Removed ${res.deleted} service notice(s) from "${resolved.displayLabel}" (${res.method}).`
            );
          }
        } catch (err) {
          throw new CliExitError(
            `Could not delete service notices in "${resolved.displayLabel}" (check admin delete permissions): ${telegramErrorMessage(err)}`,
            1
          );
        }
      } finally {
        await client.disconnect().catch(() => {});
      }
    });
}
