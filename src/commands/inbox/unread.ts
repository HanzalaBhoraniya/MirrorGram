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
import {
  accountDisplayName,
  forceDisconnectTelegramClient,
} from '../../../server/telegramClient.ts';
import { db } from '../../core/db.ts';

interface InboxUnreadCmdOptions {
  type?: string;
  limit?: string;
  sortBy?: string;
  summaryOnly?: boolean;
  compact?: boolean;
  interactive?: boolean;
  account?: string;
}

const VALID_TYPES = new Set(['dm', 'group', 'channel', 'bot', 'all']);
const VALID_SORT_BY = new Set(['default', 'unread_desc']);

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
  limit = 50,
  sortBy: 'default' | 'unread_desc' = 'default'
): NormalizedDialogItem[] {
  const filtered = items
    .filter((d) => d.unreadCount > 0)
    .filter((d) => (typeFilter === 'all' ? true : d.type === typeFilter));
  if (sortBy === 'unread_desc') {
    filtered.sort((a, b) => b.unreadCount - a.unreadCount);
  }
  return filtered.slice(0, limit);
}

export function serializeUnreadDialog(
  d: NormalizedDialogItem,
  compact: boolean,
  accountLabel?: string
): Record<string, unknown> {
  if (compact) {
    return {
      ...(accountLabel ? { account: accountLabel } : {}),
      id: d.id,
      title: d.title,
      type: d.type,
      unread_count: d.unreadCount,
      ...(d.muted ? { muted: true } : {}),
    };
  }
  return {
    ...(accountLabel ? { account: accountLabel } : {}),
    id: d.id,
    title: d.title,
    ...(d.username ? { username: `@${d.username}` } : {}),
    type: d.type,
    peer_kind: d.peerKind,
    unread_count: d.unreadCount,
    muted: d.muted,
    preview: truncatePreview(d.lastMessageText, 120),
  };
}

export function registerInboxUnreadCommand(inboxCmd: Command): void {
  inboxCmd
    .command('unread')
    .description('List unread Telegram dialogs with counts, type badges, mute state, and previews')
    .option('--type <kind>', 'Filter dialog type: dm, group, channel, bot, or all', 'all')
    .option('--limit <n>', 'Maximum number of unread dialogs to display', '50')
    .option('--sort-by <mode>', 'Sort order: default or unread_desc', 'default')
    .option('--summary-only', 'Return compact counts & top unread ranking without message previews')
    .option('--compact', 'Alias for --summary-only')
    .option('--interactive', 'Select an unread chat to reply quickly or mark it read immediately')
    .option('--account <id>', 'Account phone, @username, name, or "all" for parallel fan-out')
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
      const sortRaw = String(cmdOpts.sortBy || 'default').trim().toLowerCase();
      if (!VALID_SORT_BY.has(sortRaw)) {
        throw new CliExitError(
          `Invalid --sort-by "${cmdOpts.sortBy}". Expected: default or unread_desc.`,
          2
        );
      }
      const sortBy = sortRaw as 'default' | 'unread_desc';
      const compact = Boolean(cmdOpts.summaryOnly || cmdOpts.compact);
      const limit = parseLimit(cmdOpts.limit);

      await initializeCoreStorage();

      // Multi-account fan-out when --account all (or comma-separated list)
      const acctRaw = String(cmdOpts.account || '').trim();
      const isFanOut =
        acctRaw.toLowerCase() === 'all' || (acctRaw.includes(',') && !cmdOpts.interactive);
      if (isFanOut) {
        const allUsable = db
          .listAccountsRaw()
          .filter((a) => !a.decryption_error && Boolean(a.session_string && a.session_string.trim()));
        const targetAccounts =
          acctRaw.toLowerCase() === 'all'
            ? allUsable.slice(0, 12)
            : (() => {
                const needles = acctRaw
                  .split(',')
                  .map((s) => s.trim().toLowerCase().replace(/^@+/, ''))
                  .filter(Boolean);
                return allUsable
                  .filter((a) => {
                    const hay = [accountDisplayName(a), a.first_name || '', a.username || '', a.phone || '']
                      .join(' ')
                      .toLowerCase();
                    return needles.some((n) => hay.includes(n));
                  })
                  .slice(0, 12);
              })();

        const settled = await Promise.allSettled(
          targetAccounts.map(async (acc) => {
            const { client } = await connectAccountClient(acc);
            try {
              const rawDialogs = (await client.getDialogs({ limit: 500 })) as unknown as RawDialogLike[];
              const normalized = rawDialogs
                .map((d) => normalizeDialogItem(d))
                .filter((d): d is NormalizedDialogItem => d !== null);
              const unread = filterUnreadDialogs(
                normalized,
                typeNorm as DialogCategory | 'all',
                limit,
                sortBy
              );
              const totalUnread = unread.reduce((sum, d) => sum + d.unreadCount, 0);
              return {
                account: accountDisplayName(acc),
                count: unread.length,
                total_unread: totalUnread,
                top_unread: unread[0]
                  ? { id: unread[0].id, title: unread[0].title, unread_count: unread[0].unreadCount }
                  : null,
                dialogs: unread
                  .slice(0, compact ? Math.min(limit, 15) : limit)
                  .map((d) => serializeUnreadDialog(d, compact, accountDisplayName(acc))),
              };
            } finally {
              await forceDisconnectTelegramClient(client);
            }
          })
        );

        const per_account = settled.map((res, idx) =>
          res.status === 'fulfilled'
            ? { ok: true, ...res.value }
            : {
                ok: false,
                account: accountDisplayName(targetAccounts[idx]),
                error: res.reason instanceof Error ? res.reason.message : String(res.reason),
              }
        );

        if (globalOpts.json) {
          emitJson({
            ok: true,
            mode: 'fan_out',
            type: typeNorm,
            sort_by: sortBy,
            accounts_searched: per_account.length,
            per_account,
          });
          return;
        }
        for (const row of per_account) {
          if (row.ok && 'count' in row) {
            writeLog(globalOpts, 'info', `${row.account}: ${row.count} unread dialog(s), ${row.total_unread} total unread msg(s)`);
          } else if ('error' in row) {
            writeLog(globalOpts, 'warn', `${row.account}: failed (${row.error})`);
          }
        }
        return;
      }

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
              limit,
              sortBy
            );
          },
          { json: globalOpts.json, color: globalOpts.color }
        );

        if (globalOpts.json) {
          const totalUnread = unread.reduce((sum, d) => sum + d.unreadCount, 0);
          emitJson({
            ok: true,
            account: accountDisplayName(account),
            type: typeNorm,
            sort_by: sortBy,
            count: unread.length,
            total_unread: totalUnread,
            ...(unread[0]
              ? {
                  top_unread: {
                    id: unread[0].id,
                    title: unread[0].title,
                    type: unread[0].type,
                    unread_count: unread[0].unreadCount,
                  },
                }
              : {}),
            dialogs: unread.map((d) => serializeUnreadDialog(d, compact, accountDisplayName(account))),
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
          c.dim(compact ? '-' : truncatePreview(d.lastMessageText, 48)),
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
        await forceDisconnectTelegramClient(client);
      }
    });
}
