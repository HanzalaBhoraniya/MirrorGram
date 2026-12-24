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
  formatTelegramScheduleError,
  resolveCliActiveAccount,
  resolveTelegramChatPeer,
  truncatePreview,
} from '../../core/qol.ts';
import { accountDisplayName, toBigIntArg } from '../../../server/telegramClient.ts';

interface ScheduleListOpts {
  target?: string;
  account?: string;
}

export function registerScheduleListCommand(scheduleCmd: Command): void {
  scheduleCmd
    .command('list')
    .description('List pending server-side scheduled messages in a chat or Saved Messages')
    .option('-t, --target <target>', 'Target chat (@username, channel title/ID, or "me")')
    .option('--account <id>', 'Account phone, @username, or name')
    .action(async (cmdOpts: ScheduleListOpts, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      let targetRaw = (cmdOpts.target || '').trim();
      if (!targetRaw) {
        if (!interactive) {
          throw new CliExitError(
            'Target chat is required. Pass `-t <target>` (for example `-t me` or `-t @alice`).',
            2
          );
        }
        const entered = await p.text({
          message: 'Target chat ("me", @username, channel title, or ID):',
          initialValue: 'me',
          validate: (v) => (!v || !v.trim() ? 'Target chat is required.' : undefined),
        });
        if (p.isCancel(entered)) throw new CliCancelledError();
        targetRaw = String(entered).trim();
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
        let history: { messages?: Array<{ id?: number; date?: number; message?: string; media?: unknown }> };
        try {
          history = (await client.invoke(
            new Api.messages.GetScheduledHistory({
              peer: resolved.inputPeer,
              hash: toBigIntArg(0),
            })
          )) as typeof history;
        } catch (err) {
          throw new CliExitError(formatTelegramScheduleError(err), 1);
        }

        const items = (history.messages || [])
          .filter((m) => m && m.id !== undefined)
          .map((m) => {
            const ts = Number(m.date || 0);
            const iso = ts > 0 ? new Date(ts * 1000).toISOString() : null;
            const localStr = ts > 0 ? new Date(ts * 1000).toLocaleString() : 'n/a';
            const text = String(m.message || '').trim() || (m.media ? '[media]' : '[empty]');
            return {
              id: Number(m.id),
              schedule_unix: ts,
              schedule_iso: iso,
              schedule_local: localStr,
              has_media: Boolean(m.media),
              preview: truncatePreview(text, 64),
            };
          })
          .sort((a, b) => a.schedule_unix - b.schedule_unix);

        if (globalOpts.json) {
          emitJson({
            ok: true,
            account: accountDisplayName(account),
            target: resolved.displayLabel,
            count: items.length,
            scheduled: items,
          });
          return;
        }

        if (items.length === 0) {
          writeLog(
            globalOpts,
            'info',
            `No pending scheduled messages found for "${resolved.displayLabel}".`
          );
          return;
        }

        const rows = items.map((item) => [
          c.cyan(String(item.id)),
          item.schedule_local,
          item.has_media ? 'media' : 'text',
          item.preview,
        ]);
        process.stdout.write(
          `\n${c.bold(`Scheduled Messages for ${resolved.displayLabel}`)}\n` +
            `${renderTable(['ID', 'Scheduled Time', 'Kind', 'Preview'], rows, c)}\n\n`
        );
      } finally {
        await client.disconnect().catch(() => {});
      }
    });
}
