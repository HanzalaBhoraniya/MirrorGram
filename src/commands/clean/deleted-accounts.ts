import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { Api } from 'telegram';
import { connectAccountClient } from '../../core/broadcaster.ts';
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
import {
  isDeletedAccountDialog,
  normalizeDialogItem,
  resolveCliActiveAccount,
  type NormalizedDialogItem,
  type RawDialogLike,
} from '../../core/qol.ts';
import {
  accountDisplayName,
  forceDisconnectTelegramClient,
} from '../../../server/telegramClient.ts';

interface CleanDeletedAccountsOpts {
  removeFromGroups?: boolean;
  countOnly?: boolean;
  account?: string;
}

export function registerCleanDeletedAccountsCommand(cleanCmd: Command): void {
  cleanCmd
    .command('deleted-accounts')
    .description('Find and purge dead DM chats with deleted Telegram accounts (and optionally saved groups)')
    .option('--remove-from-groups', 'Also remove deleted user IDs from saved contact_groups in tele_manager.db')
    .option('--count-only', 'Return only the count of deleted accounts without listing every dialog object')
    .option('--account <id>', 'Account phone, @username, or name')
    .action(async (cmdOpts: CleanDeletedAccountsOpts, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);
      const removeFromGroups = Boolean(cmdOpts.removeFromGroups);

      await initializeCoreStorage();
      const account = await resolveCliActiveAccount(
        cmdOpts.account,
        interactive,
        'Select Telegram account to scan for deleted-account DMs:'
      );

      const { client } = await withSpinner(
        'Connecting to Telegram to scan deleted accounts...',
        () => connectAccountClient(account),
        { json: globalOpts.json, color: globalOpts.color }
      );
      try {
        const rawDialogs = (await client.getDialogs({ limit: 500 })) as unknown as RawDialogLike[];
        const deletedDialogs = rawDialogs
          .map((d) => normalizeDialogItem(d))
          .filter((d): d is NormalizedDialogItem => d !== null && isDeletedAccountDialog(d));

        if (deletedDialogs.length === 0) {
          if (globalOpts.json) {
            emitJson({
              ok: true,
              dry_run: globalOpts.dryRun,
              found: 0,
              deleted_chats: 0,
              removed_group_rows: 0,
              accounts: [],
            });
          } else {
            writeLog(
              globalOpts,
              'info',
              `No deleted-account DMs found for ${accountDisplayName(account)}.`
            );
          }
          return;
        }

        if (!globalOpts.json) {
          const rows = deletedDialogs.map((d) => [
            c.cyan(d.id),
            d.title,
            d.lastMessageDateSec
              ? new Date(d.lastMessageDateSec * 1000).toISOString().slice(0, 10)
              : 'n/a',
            String(d.unreadCount),
          ]);
          process.stdout.write(
            `\n${renderTable(['User ID', 'Label', 'Last Activity', 'Unread'], rows, c)}\n\n`
          );
        }

        if (cmdOpts.countOnly) {
          const countPayload = {
            ok: true,
            dry_run: globalOpts.dryRun,
            count: deletedDialogs.length,
            found: deletedDialogs.length,
          };
          if (globalOpts.json) emitJson(countPayload);
          else writeLog(globalOpts, 'info', `Found ${deletedDialogs.length} deleted-account DM dialog(s).`);
          return;
        }

        if (globalOpts.dryRun) {
          const payload = {
            ok: true,
            dry_run: true,
            found: deletedDialogs.length,
            remove_from_groups: removeFromGroups,
            deleted_chats: 0,
            removed_group_rows: 0,
            accounts: deletedDialogs.map((d) => ({
              user_id: d.id,
              title: d.title,
              unread_count: d.unreadCount,
            })),
          };
          if (globalOpts.json) emitJson(payload);
          else {
            writeLog(
              globalOpts,
              'info',
              `[dry-run] Would delete ${deletedDialogs.length} dead DM history dialog(s)${
                removeFromGroups ? ' and prune matching saved contact_groups rows' : ''
              }.`
            );
          }
          return;
        }

        if (!globalOpts.yes) {
          if (!interactive) {
            throw new CliExitError(
              `Deleting ${deletedDialogs.length} dead DM chat(s) requires confirmation. Re-run with \`--yes\` or \`--dry-run\`.`,
              2
            );
          }
          const ok = await p.confirm({
            message: `Delete ${deletedDialogs.length} deleted-account DM history thread(s)${
              removeFromGroups ? ' and clean saved contact groups' : ''
            }?`,
            initialValue: false,
          });
          if (p.isCancel(ok) || !ok) {
            throw new CliCancelledError('Deleted-account cleanup cancelled.');
          }
        }

        let deletedChats = 0;
        const errors: Array<{ user_id: string; error: string }> = [];

        for (const d of deletedDialogs) {
          try {
            let offset = 1;
            let guard = 0;
            while (offset > 0 && guard < 20) {
              const res = (await client.invoke(
                new Api.messages.DeleteHistory({
                  justClear: false,
                  revoke: false,
                  peer: d.inputEntity,
                  maxId: 0,
                })
              )) as { offset?: number };
              offset = Number(res?.offset || 0);
              guard++;
            }
            deletedChats++;
          } catch (err) {
            errors.push({
              user_id: d.id,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        let groupCleanup = { removed_rows: 0, affected_groups: 0 };
        if (removeFromGroups) {
          groupCleanup = db.removeUsersFromAllContactGroups(deletedDialogs.map((d) => d.id));
        }

        if (globalOpts.json) {
          emitJson({
            ok: errors.length === 0,
            found: deletedDialogs.length,
            deleted_chats: deletedChats,
            removed_group_rows: groupCleanup.removed_rows,
            affected_groups: groupCleanup.affected_groups,
            errors,
          });
        } else {
          writeLog(
            globalOpts,
            'success',
            `Purged ${deletedChats}/${deletedDialogs.length} deleted-account DM chat(s).${
              removeFromGroups
                ? ` Removed ${groupCleanup.removed_rows} entry row(s) across ${groupCleanup.affected_groups} saved contact group(s).`
                : ''
            }`
          );
        }
      } finally {
        await forceDisconnectTelegramClient(client);
      }
    });
}
