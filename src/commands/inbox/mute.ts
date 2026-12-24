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
  parseDurationSeconds,
  resolveCliActiveAccount,
  resolveTelegramChatPeer,
  type NormalizedDialogItem,
  type RawDialogLike,
} from '../../core/qol.ts';
import { accountDisplayName } from '../../../server/telegramClient.ts';

interface InboxMuteCmdOptions {
  inactive?: string;
  chat?: string;
  unmute?: boolean;
  account?: string;
}

export const MUTE_FOREVER_UNTIL = 2147483647;

export function registerInboxMuteCommand(inboxCmd: Command): void {
  inboxCmd
    .command('mute')
    .description('Mute (or unmute) specific chats or chats inactive longer than --inactive <duration>')
    .option('--inactive <duration>', 'Target chats with no activity older than duration (e.g. 30d, 7d, 12h)')
    .option('-c, --chat <chat>', 'Target a specific chat by title, ID, @username, or t.me link')
    .option('--unmute', 'Unmute matching chat(s) instead of muting (sets muteUntil = 0)')
    .option('--account <id>', 'Account phone, @username, or name')
    .action(async (cmdOpts: InboxMuteCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);
      const unmute = Boolean(cmdOpts.unmute);

      let inactiveRaw = cmdOpts.inactive?.trim();
      let specificChat = cmdOpts.chat?.trim();

      if (!inactiveRaw && !specificChat) {
        if (!interactive) {
          throw new CliExitError(
            'Specify `-c <chat>` or `--inactive <duration>` (for example `--inactive 30d`).',
            2
          );
        }
        const mode = await p.select({
          message: `How do you want to ${unmute ? 'unmute' : 'mute'} chats?`,
          options: [
            { value: 'inactive', label: 'Inactive chats', hint: 'Older than a duration like 30d or 7d' },
            { value: 'chat', label: 'Specific chat', hint: 'Enter title, ID, or @username' },
          ],
        });
        if (p.isCancel(mode)) throw new CliCancelledError();

        if (mode === 'inactive') {
          const dur = await p.text({
            message: 'Inactivity threshold duration (e.g. 30d, 14d, 12h):',
            initialValue: '30d',
            validate: (v) => (!v || !v.trim() ? 'Duration is required.' : undefined),
          });
          if (p.isCancel(dur)) throw new CliCancelledError();
          inactiveRaw = String(dur).trim();
        } else {
          const chatInput = await p.text({
            message: 'Target chat (@username, title, or -100... ID):',
            validate: (v) => (!v || !v.trim() ? 'Chat target is required.' : undefined),
          });
          if (p.isCancel(chatInput)) throw new CliCancelledError();
          specificChat = String(chatInput).trim();
        }
      }

      const inactiveSeconds = inactiveRaw
        ? parseDurationSeconds(inactiveRaw, '--inactive')
        : null;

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
        interface MuteTarget {
          id: string;
          title: string;
          type: string;
          mutedBefore: boolean;
          inputPeer: Api.TypeEntityLike;
        }

        const targets: MuteTarget[] = [];
        const nowSec = Math.floor(Date.now() / 1000);

        if (specificChat) {
          const resolved = await resolveTelegramChatPeer(client, specificChat);
          targets.push({
            id: specificChat,
            title: resolved.displayLabel,
            type: resolved.peerKind === 'channel' ? 'channel/supergroup' : 'chat',
            mutedBefore: unmute,
            inputPeer: resolved.inputPeer,
          });
        } else if (inactiveSeconds !== null) {
          const cutoffSec = nowSec - inactiveSeconds;
          const rawDialogs = (await client.getDialogs({ limit: 500 })) as unknown as RawDialogLike[];
          const normalized = rawDialogs
            .map((d) => normalizeDialogItem(d, nowSec))
            .filter((d): d is NormalizedDialogItem => d !== null && !d.isSelf);

          for (const d of normalized) {
            if (d.lastMessageDateSec <= 0 || d.lastMessageDateSec > cutoffSec) continue;
            if (!unmute && d.muted) continue;
            if (unmute && !d.muted) continue;
            targets.push({
              id: d.id,
              title: d.title,
              type: d.type,
              mutedBefore: d.muted,
              inputPeer: d.inputEntity,
            });
          }
        }

        if (targets.length === 0) {
          if (globalOpts.json) {
            emitJson({
              ok: true,
              dry_run: globalOpts.dryRun,
              action: unmute ? 'unmute' : 'mute',
              matched: 0,
              updated: 0,
              chats: [],
            });
          } else {
            writeLog(
              globalOpts,
              'info',
              `No matching chats found to ${unmute ? 'unmute' : 'mute'}.`
            );
          }
          return;
        }

        const muteUntil = unmute ? 0 : MUTE_FOREVER_UNTIL;
        if (!globalOpts.json) {
          writeLog(
            globalOpts,
            'info',
            `${unmute ? 'Unmute' : 'Mute'} plan for ${accountDisplayName(account)} (${targets.length} chat(s), muteUntil=${muteUntil}):`
          );
          for (const t of targets.slice(0, 15)) {
            writeLog(globalOpts, 'info', `  [${t.type}] ${t.title}`);
          }
          if (targets.length > 15) {
            writeLog(globalOpts, 'info', c.dim(`  ...and ${targets.length - 15} more.`));
          }
        }

        if (globalOpts.dryRun) {
          const payload = {
            ok: true,
            dry_run: true,
            action: unmute ? 'unmute' : 'mute',
            mute_until: muteUntil,
            matched: targets.length,
            updated: 0,
            chats: targets.map((t) => ({ id: t.id, title: t.title, type: t.type })),
          };
          if (globalOpts.json) emitJson(payload);
          else {
            writeLog(
              globalOpts,
              'info',
              `[dry-run] Would ${unmute ? 'unmute' : 'mute'} ${targets.length} chat(s).`
            );
          }
          return;
        }

        if (!globalOpts.yes) {
          if (!interactive) {
            throw new CliExitError(
              `${unmute ? 'Unmuting' : 'Muting'} ${targets.length} chat(s) requires confirmation. Re-run with \`--yes\` or \`--dry-run\`.`,
              2
            );
          }
          const ok = await p.confirm({
            message: `${unmute ? 'Unmute' : 'Mute'} ${targets.length} chat(s) (muteUntil=${muteUntil})?`,
            initialValue: true,
          });
          if (p.isCancel(ok) || !ok) {
            throw new CliCancelledError('Notify settings update cancelled.');
          }
        }

        let updated = 0;
        const errors: Array<{ title: string; error: string }> = [];

        for (const t of targets) {
          try {
            const peer = await client.getInputEntity(t.inputPeer);
            await client.invoke(
              new Api.account.UpdateNotifySettings({
                peer: new Api.InputNotifyPeer({ peer }),
                settings: new Api.InputPeerNotifySettings({
                  muteUntil,
                  silent: !unmute,
                }),
              })
            );
            updated++;
          } catch (err) {
            errors.push({
              title: t.title,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        if (globalOpts.json) {
          emitJson({
            ok: errors.length === 0,
            action: unmute ? 'unmute' : 'mute',
            mute_until: muteUntil,
            matched: targets.length,
            updated,
            errors,
          });
        } else {
          writeLog(
            globalOpts,
            'success',
            `${unmute ? 'Unmuted' : 'Muted'} ${updated}/${targets.length} chat(s).`
          );
        }
      } finally {
        await client.disconnect().catch(() => {});
      }
    });
}
