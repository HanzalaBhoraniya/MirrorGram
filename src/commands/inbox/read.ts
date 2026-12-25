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
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { withSpinner } from '../../core/progress.ts';
import {
  normalizeDialogItem,
  resolveCliActiveAccount,
  resolveTelegramChatPeer,
  selectReadHistoryMethod,
  type NormalizedDialogItem,
  type RawDialogLike,
} from '../../core/qol.ts';
import { accountDisplayName, extractFloodSeconds } from '../../../server/telegramClient.ts';

interface InboxReadCmdOptions {
  channels?: boolean;
  bots?: boolean;
  groups?: boolean;
  dms?: boolean;
  chat?: string;
  account?: string;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function registerInboxReadCommand(inboxCmd: Command): void {
  inboxCmd
    .command('read')
    .alias('mark-read')
    .description('Bulk mark unread channels, bots, groups, DMs, or a specific chat as read (clears unread badges only)')
    .option('--channels', 'Mark all unread broadcast channels as read')
    .option('--bots', 'Mark all unread bot chats as read')
    .option('--groups', 'Mark all unread basic groups and supergroups as read')
    .option('--dms', 'Mark all unread private human DMs as read')
    .option('-c, --chat <chat>', 'Mark a specific chat as read (title, ID, @username, or t.me link)')
    .option('--account <id>', 'Account phone, @username, or name')
    .action(async (cmdOpts: InboxReadCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      let wantChannels = Boolean(cmdOpts.channels);
      let wantBots = Boolean(cmdOpts.bots);
      let wantGroups = Boolean(cmdOpts.groups);
      let wantDms = Boolean(cmdOpts.dms);
      const specificChat = cmdOpts.chat?.trim();

      if (!specificChat && !wantChannels && !wantBots && !wantGroups && !wantDms) {
        if (!interactive) {
          throw new CliExitError(
            'Specify at least one target: `--channels`, `--bots`, `--groups`, `--dms`, or `-c <chat>`.',
            2
          );
        }
        const picked = await p.multiselect({
          message: 'Which unread chat types should be marked as read?',
          options: [
            { value: 'channels', label: 'Channels', hint: 'Broadcast channels' },
            { value: 'groups', label: 'Groups', hint: 'Basic groups & supergroups' },
            { value: 'bots', label: 'Bots', hint: 'Telegram bots' },
            { value: 'dms', label: 'Private DMs', hint: 'Human direct messages' },
          ],
          required: true,
        });
        if (p.isCancel(picked)) throw new CliCancelledError();
        const set = new Set(picked.map(String));
        wantChannels = set.has('channels');
        wantBots = set.has('bots');
        wantGroups = set.has('groups');
        wantDms = set.has('dms');
      }

      await initializeCoreStorage();
      const account = await resolveCliActiveAccount(
        cmdOpts.account,
        interactive,
        'Select Telegram account to mark chats read:'
      );

      const { client } = await withSpinner(
        'Connecting to Telegram...',
        () => connectAccountClient(account),
        { json: globalOpts.json, color: globalOpts.color }
      );
      try {
        interface ReadTarget {
          id: string;
          title: string;
          type: string;
          unreadCount: number;
          maxId: number;
          method: 'messages.readHistory' | 'channels.readHistory';
          inputPeer: Api.TypeEntityLike;
        }

        const targets: ReadTarget[] = [];

        if (specificChat) {
          const resolved = await resolveTelegramChatPeer(client, specificChat);
          const method = selectReadHistoryMethod(resolved.entity);
          targets.push({
            id: specificChat,
            title: resolved.displayLabel,
            type: resolved.peerKind === 'channel' ? 'channel/supergroup' : 'chat',
            unreadCount: 1,
            maxId: 0,
            method,
            inputPeer: resolved.inputPeer,
          });
        } else {
          const rawDialogs = (await client.getDialogs({ limit: 500 })) as unknown as RawDialogLike[];
          const unread = rawDialogs
            .map((d) => normalizeDialogItem(d))
            .filter((d): d is NormalizedDialogItem => d !== null && d.unreadCount > 0);

          for (const d of unread) {
            const match =
              (wantChannels && d.type === 'channel') ||
              (wantBots && d.type === 'bot') ||
              (wantGroups && d.type === 'group') ||
              (wantDms && d.type === 'dm');
            if (!match) continue;
            targets.push({
              id: d.id,
              title: d.title,
              type: d.type,
              unreadCount: d.unreadCount,
              maxId: d.topMessageId || 0,
              method: selectReadHistoryMethod(d.entity),
              inputPeer: d.inputEntity,
            });
          }
        }

        if (targets.length === 0) {
          if (globalOpts.json) {
            emitJson({ ok: true, dry_run: globalOpts.dryRun, matched: 0, marked_read: 0, chats: [] });
          } else {
            writeLog(globalOpts, 'info', 'No matching unread chats found.');
          }
          return;
        }

        if (!globalOpts.json) {
          writeLog(
            globalOpts,
            'info',
            `Matched ${c.cyan(String(targets.length))} chat(s) for ${accountDisplayName(account)}:`
          );
          for (const t of targets.slice(0, 15)) {
            writeLog(
              globalOpts,
              'info',
              `  [${t.type}] ${t.title} (unread: ${t.unreadCount}, method: ${t.method})`
            );
          }
          if (targets.length > 15) {
            writeLog(globalOpts, 'info', c.dim(`  ...and ${targets.length - 15} more.`));
          }
        }

        if (globalOpts.dryRun) {
          const payload = {
            ok: true,
            dry_run: true,
            matched: targets.length,
            marked_read: 0,
            chats: targets.map((t) => ({
              id: t.id,
              title: t.title,
              type: t.type,
              unread_count: t.unreadCount,
              method: t.method,
            })),
          };
          if (globalOpts.json) emitJson(payload);
          else {
            writeLog(
              globalOpts,
              'info',
              `[dry-run] Would mark ${targets.length} chat(s) as read without modifying Telegram.`
            );
          }
          return;
        }

        if (!globalOpts.yes) {
          if (!interactive) {
            throw new CliExitError(
              `Marking ${targets.length} chat(s) as read requires confirmation. Re-run with \`--yes\` or \`--dry-run\`.`,
              2
            );
          }
          const ok = await p.confirm({
            message: `Mark ${targets.length} chat(s) as read?`,
            initialValue: true,
          });
          if (p.isCancel(ok) || !ok) {
            throw new CliCancelledError('Bulk mark-as-read cancelled.');
          }
        }

        let markedCount = 0;
        const errors: Array<{ title: string; error: string }> = [];

        for (const t of targets) {
          try {
            if (t.method === 'channels.readHistory') {
              await client.invoke(
                new Api.channels.ReadHistory({
                  channel: t.inputPeer,
                  maxId: t.maxId,
                })
              );
            } else {
              await client.invoke(
                new Api.messages.ReadHistory({
                  peer: t.inputPeer,
                  maxId: t.maxId,
                })
              );
            }
            markedCount++;
            await sleepMs(120);
          } catch (err) {
            const floodSec = extractFloodSeconds(err);
            if (floodSec !== null && floodSec <= 60) {
              await sleepMs((floodSec + 2) * 1000);
              try {
                if (t.method === 'channels.readHistory') {
                  await client.invoke(
                    new Api.channels.ReadHistory({ channel: t.inputPeer, maxId: t.maxId })
                  );
                } else {
                  await client.invoke(
                    new Api.messages.ReadHistory({ peer: t.inputPeer, maxId: t.maxId })
                  );
                }
                markedCount++;
                continue;
              } catch (retryErr) {
                errors.push({
                  title: t.title,
                  error: retryErr instanceof Error ? retryErr.message : String(retryErr),
                });
                continue;
              }
            }
            errors.push({
              title: t.title,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        if (globalOpts.json) {
          emitJson({
            ok: errors.length === 0,
            matched: targets.length,
            marked_read: markedCount,
            failed: errors.length,
            errors,
          });
        } else {
          writeLog(
            globalOpts,
            'success',
            `Marked ${markedCount}/${targets.length} chat(s) as read.${
              errors.length > 0 ? ` (${errors.length} failed)` : ''
            }`
          );
        }
      } finally {
        await client.disconnect().catch(() => {});
      }
    });
}
