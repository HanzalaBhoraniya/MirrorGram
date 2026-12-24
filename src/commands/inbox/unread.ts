import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { Api } from 'telegram';
import { connectAccountClient } from '../../core/broadcaster.ts';
import { initializeCoreStorage } from '../../core/db.ts';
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
  normalizeDialogItem,
  resolveCliActiveAccount,
  selectReadHistoryMethod,
  truncatePreview,
  type DialogCategory,
  type NormalizedDialogItem,
  type RawDialogLike,
} from '../../core/qol.ts';
import { accountDisplayName } from '../../../server/telegramClient.ts';

interface InboxUnreadCmdOptions {
  type?: string;
  limit?: string;
  interactive?: boolean;
  account?: string;
}

const VALID_TYPES = new Set(['dm', 'group', 'channel', 'bot', 'all']);

function parseLimit(raw?: string): number {
  if (!raw || !raw.trim()) return 50;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > 500) {
    throw new CliExitError(`Invalid --limit "${raw}". Expected an integer between 1 and 500.`, 2);
  }
  return n;
}

export function filterUnreadDialogs(
  items: NormalizedDialogItem[],
  typeFilter: DialogCategory | 'all' = 'all',
  limit = 50
): NormalizedDialogItem[] {
  return items
    .filter((d) => d.unreadCount > 0)
    .filter((d) => (typeFilter === 'all' ? true : d.type === typeFilter))
    .slice(0, limit);
}

export function registerInboxUnreadCommand(inboxCmd: Command): void {
  inboxCmd
    .command('unread')
    .description('List unread Telegram dialogs with counts, type badges, mute state, and previews')
    .option('--type <kind>', 'Filter dialog type: dm, group, channel, bot, or all', 'all')
    .option('--limit <n>', 'Maximum number of unread dialogs to display', '50')
    .option('--interactive', 'Select an unread chat to reply quickly or mark it read immediately')
    .option('--account <id>', 'Account phone, @username, or name')
    .action(async (cmdOpts: InboxUnreadCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactiveTty = canPromptInteractively(globalOpts);

      const typeNorm = String(cmdOpts.type || 'all').trim().toLowerCase();
      if (!VALID_TYPES.has(typeNorm)) {
        throw new CliExitError(
          `Invalid --type "${cmdOpts.type}". Expected one of: dm, group, channel, bot, all.`,
          2
        );
      }
      const limit = parseLimit(cmdOpts.limit);

      await initializeCoreStorage();
      const account = await resolveCliActiveAccount(
        cmdOpts.account,
        interactiveTty,
        'Select Telegram account to inspect unread inbox:'
      );

      const { client } = await withSpinner(
        `Connecting ${accountDisplayName(account)} to Telegram...`,
        () => connectAccountClient(account),
        { json: globalOpts.json, color: globalOpts.color }
      );

      try {
        const unread = await withSpinner(
          `Fetching unread dialogs for ${accountDisplayName(account)}...`,
          async () => {
            const rawDialogs = (await client.getDialogs({ limit: 500 })) as unknown as RawDialogLike[];
            const normalized = rawDialogs
              .map((d) => normalizeDialogItem(d))
              .filter((d): d is NormalizedDialogItem => d !== null);

            return filterUnreadDialogs(
              normalized,
              typeNorm as DialogCategory | 'all',
              limit
            );
          },
          { json: globalOpts.json, color: globalOpts.color }
        );

        if (globalOpts.json) {
          emitJson({
            ok: true,
            account: accountDisplayName(account),
            type: typeNorm,
            count: unread.length,
            dialogs: unread.map((d) => ({
              id: d.id,
              title: d.title,
              username: d.username ? `@${d.username}` : null,
              type: d.type,
              peer_kind: d.peerKind,
              unread_count: d.unreadCount,
              muted: d.muted,
              preview: truncatePreview(d.lastMessageText, 120),
            })),
          });
          return;
        }

        if (unread.length === 0) {
          writeLog(globalOpts, 'info', `No unread ${typeNorm === 'all' ? '' : `${typeNorm} `}dialogs found.`);
          return;
        }

        const rows = unread.map((d) => [
          c.cyan(String(d.unreadCount)),
          `[${d.type}]`,
          d.muted ? c.dim('muted') : c.green('active'),
          d.username ? `${d.title} (@${d.username})` : d.title,
          c.dim(truncatePreview(d.lastMessageText, 48)),
        ]);
        process.stdout.write(
          `\n${renderTable(['Unread', 'Type', 'Notify', 'Chat', 'Last Message'], rows, c)}\n\n`
        );

        if (cmdOpts.interactive) {
          if (!interactiveTty) {
            throw new CliExitError(
              'Interactive triage requires a TTY terminal (remove `--json`/`--yes`).',
              2
            );
          }

          const pickedId = await p.select({
            message: 'Pick an unread chat to triage (reply or mark read):',
            options: [
              ...unread.map((d) => ({
                value: d.id,
                label: `[${d.unreadCount}] [${d.type}] ${d.title}`,
                hint: truncatePreview(d.lastMessageText, 42),
              })),
              { value: '__done__', label: 'Done', hint: 'Exit without changes' },
            ],
          });
          if (p.isCancel(pickedId) || pickedId === '__done__') return;

          const target = unread.find((d) => d.id === String(pickedId));
          if (!target) return;

          const action = await p.select({
            message: `Action for "${target.title}":`,
            options: [
              ...(target.type !== 'channel'
                ? [{ value: 'reply', label: 'Quick reply', hint: 'Send a reply and mark chat as read' }]
                : []),
              { value: 'read', label: 'Mark as read', hint: 'Clear unread badge immediately' },
              { value: '__cancel__', label: 'Cancel', hint: 'Leave unread' },
            ],
          });
          if (p.isCancel(action) || action === '__cancel__') {
            throw new CliCancelledError('Inbox triage cancelled.');
          }

          if (action === 'reply') {
            const replyText = await p.text({
              message: `Reply to ${target.title}:`,
              validate: (v) => (!v || !v.trim() ? 'Reply cannot be empty.' : undefined),
            });
            if (p.isCancel(replyText)) throw new CliCancelledError();

            if (globalOpts.dryRun) {
              writeLog(globalOpts, 'info', `[dry-run] Would send reply to "${target.title}" and mark read.`);
              return;
            }
            await client.sendMessage(target.inputEntity, {
              message: String(replyText).trim(),
            });
            writeLog(globalOpts, 'success', `Sent reply to "${target.title}".`);
          } else if (globalOpts.dryRun) {
            writeLog(globalOpts, 'info', `[dry-run] Would mark "${target.title}" as read.`);
            return;
          }

          const method = selectReadHistoryMethod(target.entity);
          if (method === 'channels.readHistory') {
            await client.invoke(
              new Api.channels.ReadHistory({
                channel: target.inputEntity,
                maxId: target.topMessageId || 0,
              })
            );
          } else {
            await client.invoke(
              new Api.messages.ReadHistory({
                peer: target.inputEntity,
                maxId: target.topMessageId || 0,
              })
            );
          }
          writeLog(globalOpts, 'success', `Marked "${target.title}" as read (${method}).`);
        }
      } finally {
        await client.disconnect().catch(() => {});
      }
    });
}
