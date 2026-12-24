import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { Api, type TelegramClient } from 'telegram';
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
  matchesMyMessageCleanFilter,
  parseBeforeDate,
  resolveCliActiveAccount,
  resolveTelegramChatPeer,
  selectDeleteMessagesMethod,
  truncatePreview,
  type CleanableMessageLike,
} from '../../core/qol.ts';
import {
  accountDisplayName,
  extractFloodSeconds,
  telegramErrorMessage,
} from '../../../server/telegramClient.ts';

interface CleanMyMessagesOpts {
  chat?: string;
  before?: string;
  match?: string;
  limit?: string;
  account?: string;
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseScanLimit(raw?: string): number {
  if (!raw || !raw.trim()) return 500;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0 || n > 10000) {
    throw new CliExitError(`Invalid --limit "${raw}". Expected an integer between 1 and 10000.`, 2);
  }
  return n;
}

export async function deleteMessageIdsInBatches(
  client: TelegramClient,
  entity: unknown,
  inputPeer: Api.TypeEntityLike,
  ids: number[]
): Promise<{ method: 'channels.deleteMessages' | 'messages.deleteMessages'; deleted: number }> {
  const method = selectDeleteMessagesMethod(entity);
  let deleted = 0;

  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    let done = false;
    for (let attempt = 0; attempt < 3 && !done; attempt++) {
      try {
        if (method === 'channels.deleteMessages') {
          await client.invoke(
            new Api.channels.DeleteMessages({
              channel: inputPeer,
              id: chunk,
            })
          );
        } else {
          await client.invoke(
            new Api.messages.DeleteMessages({
              id: chunk,
              revoke: true,
            })
          );
        }
        deleted += chunk.length;
        done = true;
      } catch (err) {
        const floodSec = extractFloodSeconds(err);
        if (floodSec !== null && floodSec <= 120 && attempt < 2) {
          await sleepMs((floodSec + 2) * 1000);
          continue;
        }
        throw err;
      }
    }
    if (i + 100 < ids.length) {
      await sleepMs(350);
    }
  }

  return { method, deleted };
}

export function registerCleanMyMessagesCommand(cleanCmd: Command): void {
  cleanCmd
    .command('my-messages')
    .description('Safely delete messages authored by you inside a chat (supports --before & --match)')
    .option('-c, --chat <chat>', 'Target chat (title, -100... ID, @username, t.me link, or "me")')
    .option('--before <date>', 'Only match messages strictly before YYYY-MM-DD (or ISO timestamp)')
    .option('--match <regex>', 'Only match messages whose text matches a regular expression')
    .option('--limit <n>', 'Maximum recent messages to scan inside the chat', '500')
    .option('--account <id>', 'Account phone, @username, or name')
    .action(async (cmdOpts: CleanMyMessagesOpts, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      let chatInput = cmdOpts.chat?.trim() || '';
      if (!chatInput) {
        if (!interactive) {
          throw new CliExitError(
            'Target chat is required. Pass `-c <chat>` (for example `-c @alice` or `-c me`).',
            2
          );
        }
        const entered = await p.text({
          message: 'Target chat (@username, title, ID, or "me"):',
          validate: (v) => (!v || !v.trim() ? 'Target chat is required.' : undefined),
        });
        if (p.isCancel(entered)) throw new CliCancelledError();
        chatInput = String(entered).trim();
      }

      const beforeDate = cmdOpts.before ? parseBeforeDate(cmdOpts.before) : undefined;
      const beforeMs = beforeDate ? beforeDate.getTime() : undefined;
      let matchRegex: RegExp | undefined;
      if (cmdOpts.match !== undefined && cmdOpts.match !== '') {
        try {
          matchRegex = new RegExp(cmdOpts.match, 'i');
        } catch (err) {
          throw new CliExitError(
            `Invalid --match regular expression "${cmdOpts.match}": ${
              err instanceof Error ? err.message : String(err)
            }`,
            2
          );
        }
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
        const me = (await client.getMe()) as { id?: unknown };
        const selfId = me?.id !== undefined && me?.id !== null ? String(me.id) : null;
        const resolved = await resolveTelegramChatPeer(client, chatInput);
        const method = selectDeleteMessagesMethod(resolved.entity);

        const matched: Array<{ id: number; date: number; preview: string }> = [];
        let scanned = 0;

        for await (const msg of client.iterMessages(resolved.inputPeer, {
          limit: scanLimit,
          offsetDate: beforeMs ? Math.floor(beforeMs / 1000) : undefined,
        })) {
          scanned++;
          const m = msg as unknown as CleanableMessageLike;
          if (matchesMyMessageCleanFilter(m, selfId, { beforeMs, matchRegex })) {
            matched.push({
              id: Number(m.id),
              date: Number(m.date || 0),
              preview: truncatePreview(String(m.message ?? m.text ?? ''), 64),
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
              `Scanned ${scanned} message(s) in "${resolved.displayLabel}" — 0 authored matches found.`
            );
          }
          return;
        }

        const samples = matched.slice(0, 5).map((item) => ({
          id: item.id,
          date: item.date ? new Date(item.date * 1000).toISOString() : null,
          preview: item.preview,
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
            `Matched ${c.cyan(String(matched.length))} of your message(s) · Delete method: ${method}`
          );
          for (const s of samples) {
            writeLog(globalOpts, 'info', `  #${s.id} (${s.date || 'n/a'}): ${c.dim(s.preview)}`);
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
              `[dry-run] Would permanently delete ${matched.length} of your message(s). No changes made.`
            );
          }
          return;
        }

        if (!globalOpts.yes) {
          if (!interactive) {
            throw new CliExitError(
              `Deleting ${matched.length} message(s) requires confirmation. Re-run with \`--yes\` or \`--dry-run\`.`,
              2
            );
          }
          const ok = await p.confirm({
            message: `Permanently delete ${matched.length} of your message(s) in "${resolved.displayLabel}" (cannot be undone)?`,
            initialValue: false,
          });
          if (p.isCancel(ok) || !ok) {
            throw new CliCancelledError('Message cleanup cancelled.');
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
              `Deleted ${res.deleted} of your message(s) in "${resolved.displayLabel}" (${res.method}).`
            );
          }
        } catch (err) {
          throw new CliExitError(
            `Failed deleting messages in "${resolved.displayLabel}": ${telegramErrorMessage(err)}`,
            1
          );
        }
      } finally {
        await client.disconnect().catch(() => {});
      }
    });
}
