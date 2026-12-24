import * as p from '@clack/prompts';
import type { Command } from 'commander';
import fs from 'fs';
import path from 'path';
import {
  abortableSleep,
  classifyBroadcastError,
  computeRandomDelayMs,
  connectAccountClient,
  formatRecipientDisplayName,
  renderPersonalizedMessage,
  type RecipientProfile,
} from '../../core/broadcaster.ts';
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
import { withSpinner } from '../../core/progress.ts';
import {
  formatTelegramScheduleError,
  parseFutureDateTime,
  resolveCliActiveAccount,
  resolveTelegramChatPeer,
} from '../../core/qol.ts';
import { accountDisplayName, toBigIntArg } from '../../../server/telegramClient.ts';

interface ScheduleAddOpts {
  target?: string;
  group?: string;
  at?: string;
  message?: string;
  messageFile?: string;
  file?: string;
  minDelay?: string;
  maxDelay?: string;
  account?: string;
}

function splitCommaList(raw?: string): string[] {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseDelaySeconds(raw: string | undefined, fallback: number, label: string): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new CliExitError(`Invalid ${label}: "${raw}".`, 2);
  }
  return n;
}

export function registerScheduleAddCommand(scheduleCmd: Command): void {
  scheduleCmd
    .command('add')
    .description('Schedule a native Telegram server-side message or file for future delivery')
    .option('-t, --target <target>', 'Target chat (@username, title, ID, "me", or saved contact group)')
    .option('-g, --group <names>', 'Target one or more comma-separated saved contact groups')
    .option('--at <datetime_or_duration>', 'Delivery time (e.g. "+30m", "+2h", "+1d", "2026-12-18 09:00")')
    .option('-m, --message <text>', 'Message text or caption (supports {spintax} and {first_name} for groups)')
    .option('--message-file <path>', 'Read message text from a UTF-8 file')
    .option('--file <attachment_path>', 'Optional local file/media path to schedule with caption')
    .option('--min-delay <sec>', 'Minimum pacing delay between scheduled group DMs (default: 10)')
    .option('--max-delay <sec>', 'Maximum pacing delay between scheduled group DMs (default: 20)')
    .option('--account <id>', 'Sending Telegram account phone, @username, or name')
    .action(async (cmdOpts: ScheduleAddOpts, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      await initializeCoreStorage();

      let targetRaw = (cmdOpts.target || '').trim();
      let explicitGroups = splitCommaList(cmdOpts.group);

      if (!targetRaw && explicitGroups.length === 0) {
        if (!interactive) {
          throw new CliExitError(
            'Target is required. Pass `-t <target>` (e.g. `-t me`, `-t @alice`) or `-g <group>`.',
            2
          );
        }
        const entered = await p.text({
          message: 'Target ("me" for Saved Messages, @username, channel, or saved group name):',
          initialValue: 'me',
          validate: (v) => (!v || !v.trim() ? 'Target is required.' : undefined),
        });
        if (p.isCancel(entered)) throw new CliCancelledError();
        targetRaw = String(entered).trim();
      }

      let atRaw = (cmdOpts.at || '').trim();
      if (!atRaw) {
        if (!interactive) {
          throw new CliExitError(
            'Schedule time is required. Pass `--at <datetime_or_duration>` (e.g. `+2h` or `2026-12-18 09:00`).',
            2
          );
        }
        const enteredAt = await p.text({
          message: 'Deliver at (+30m, +2h, +1d, or "YYYY-MM-DD HH:mm"):',
          initialValue: '+1h',
          validate: (v) => (!v || !v.trim() ? 'Schedule time is required.' : undefined),
        });
        if (p.isCancel(enteredAt)) throw new CliCancelledError();
        atRaw = String(enteredAt).trim();
      }

      const scheduledDateObj = parseFutureDateTime(atRaw, Date.now(), '--at');
      const scheduleUnixSec = Math.floor(scheduledDateObj.getTime() / 1000);

      let mediaPath: string | null = null;
      if (cmdOpts.file && cmdOpts.file.trim()) {
        const resolved = path.resolve(cmdOpts.file.trim());
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
          throw new CliExitError(`Attachment file not found: ${resolved}`, 1);
        }
        mediaPath = resolved;
      }

      let messageText = '';
      if (cmdOpts.messageFile && cmdOpts.messageFile.trim()) {
        const msgFile = path.resolve(cmdOpts.messageFile.trim());
        if (!fs.existsSync(msgFile)) {
          throw new CliExitError(`Message file not found: ${msgFile}`, 1);
        }
        messageText = fs.readFileSync(msgFile, 'utf8').trim();
      } else if (cmdOpts.message !== undefined) {
        messageText = String(cmdOpts.message).trim();
      } else if (!mediaPath && interactive) {
        const enteredMsg = await p.text({
          message: 'Message text to schedule:',
          validate: (v) => (!v || !v.trim() ? 'Message text is required.' : undefined),
        });
        if (p.isCancel(enteredMsg)) throw new CliCancelledError();
        messageText = String(enteredMsg).trim();
      }

      if (!messageText && !mediaPath) {
        throw new CliExitError(
          'Provide `-m, --message <text>`, `--message-file <path>`, or `--file <path>`.',
          2
        );
      }

      // Check if -t refers to a saved contact_groups entry (when explicit -g wasn't used)
      if (explicitGroups.length === 0 && targetRaw) {
        const maybeGroup = db.getContactGroup(targetRaw);
        if (maybeGroup) {
          explicitGroups = [maybeGroup.name];
        }
      }

      // Branch A: Saved Contact Group(s) with personalization + pacing
      if (explicitGroups.length > 0) {
        const lookup = db.getDeduplicatedMembersForGroups(explicitGroups);
        if (lookup.missingGroups.length > 0) {
          throw new CliExitError(
            `Contact group(s) not found: ${lookup.missingGroups.join(', ')}.`,
            1
          );
        }
        const recipients: RecipientProfile[] = lookup.members.map((m) => ({
          user_id: m.user_id,
          username: m.username,
          first_name: m.first_name,
          last_name: m.last_name,
          phone: m.phone,
          is_mutual: Boolean(m.is_mutual),
        }));
        if (recipients.length === 0) {
          throw new CliExitError('Selected contact group(s) contain 0 members.', 1);
        }

        const minDelay = parseDelaySeconds(cmdOpts.minDelay, 10, '--min-delay');
        const maxDelay = Math.max(minDelay, parseDelaySeconds(cmdOpts.maxDelay, 20, '--max-delay'));
        const sampleMsg = renderPersonalizedMessage(messageText, recipients[0]);

        if (!globalOpts.json) {
          writeLog(
            globalOpts,
            'info',
            `Schedule Plan (Contact Groups): ${c.cyan(explicitGroups.join(', '))} -> ${recipients.length} recipient(s)`
          );
          writeLog(
            globalOpts,
            'info',
            `Scheduled delivery: ${c.bold(scheduledDateObj.toLocaleString())} (${scheduledDateObj.toISOString()})`
          );
          if (sampleMsg) {
            writeLog(
              globalOpts,
              'info',
              `Sample message (${formatRecipientDisplayName(recipients[0])}): ${c.dim(sampleMsg)}`
            );
          }
        }

        if (globalOpts.dryRun) {
          const payload = {
            ok: true,
            dry_run: true,
            mode: 'group_schedule',
            groups: lookup.groups.map((g) => g.name),
            recipient_count: recipients.length,
            schedule_date: scheduledDateObj.toISOString(),
            schedule_unix: scheduleUnixSec,
            sample_message: sampleMsg,
            media_path: mediaPath,
          };
          if (globalOpts.json) emitJson(payload);
          else {
            writeLog(
              globalOpts,
              'info',
              `[dry-run] Would schedule ${recipients.length} personalized DM(s) on Telegram servers.`
            );
          }
          return;
        }

        if (!globalOpts.yes) {
          if (!interactive) {
            throw new CliExitError(
              `Scheduling to ${recipients.length} group member(s) requires confirmation. Re-run with \`--yes\` or \`--dry-run\`.`,
              2
            );
          }
          const ok = await p.confirm({
            message: `Schedule ${recipients.length} personalized DM(s) for ${scheduledDateObj.toLocaleString()}?`,
            initialValue: false,
          });
          if (p.isCancel(ok) || !ok) {
            throw new CliCancelledError('Group schedule cancelled.');
          }
        }

        const account = await resolveCliActiveAccount(
          cmdOpts.account,
          interactive,
          'Select Telegram account to schedule messages from:'
        );
        const { client } = await withSpinner(
          'Connecting to Telegram to schedule messages...',
          () => connectAccountClient(account),
          { json: globalOpts.json, color: globalOpts.color }
        );
        let scheduledCount = 0;
        let skippedCount = 0;
        let failedCount = 0;
        let peerFlood = false;

        try {
          for (let i = 0; i < recipients.length; i++) {
            const r = recipients[i];
            const personalized = renderPersonalizedMessage(messageText, r);
            try {
              const target = r.username
                ? `@${r.username.replace(/^@+/, '')}`
                : toBigIntArg(r.user_id);
              const entity = await client.getInputEntity(target);
              if (mediaPath) {
                await client.sendFile(entity, {
                  file: mediaPath,
                  caption: personalized || undefined,
                  scheduleDate: scheduleUnixSec,
                });
              } else {
                await client.sendMessage(entity, {
                  message: personalized,
                  schedule: scheduleUnixSec,
                });
              }
              scheduledCount++;
              if (!globalOpts.json) {
                writeLog(
                  globalOpts,
                  'success',
                  `[${i + 1}/${recipients.length}] Scheduled for ${formatRecipientDisplayName(r)}`
                );
              }
            } catch (err) {
              const classified = classifyBroadcastError(err);
              if (classified.kind === 'peer_flood') {
                peerFlood = true;
                if (!globalOpts.json) {
                  writeLog(
                    globalOpts,
                    'error',
                    `PEER_FLOOD / long FloodWait triggered on ${formatRecipientDisplayName(r)}. Halting remaining schedule calls — check @SpamBot.`
                  );
                }
                break;
              }
              if (classified.kind === 'skip') {
                skippedCount++;
              } else {
                failedCount++;
                if (!globalOpts.json) {
                  writeLog(
                    globalOpts,
                    'warn',
                    `Failed for ${formatRecipientDisplayName(r)}: ${formatTelegramScheduleError(err)}`
                  );
                }
              }
            }

            if (i + 1 < recipients.length && !peerFlood) {
              const delayMs = computeRandomDelayMs(minDelay, maxDelay);
              if (delayMs > 0) await abortableSleep(delayMs);
            }
          }
        } finally {
          await client.disconnect().catch(() => {});
        }

        if (globalOpts.json) {
          emitJson({
            ok: !peerFlood && failedCount === 0,
            mode: 'group_schedule',
            scheduled: scheduledCount,
            skipped: skippedCount,
            failed: failedCount,
            peer_flood: peerFlood,
            schedule_date: scheduledDateObj.toISOString(),
          });
        } else {
          writeLog(
            globalOpts,
            peerFlood ? 'warn' : 'success',
            `Scheduled ${scheduledCount}/${recipients.length} message(s) (skipped: ${skippedCount}, failed: ${failedCount}).`
          );
        }
        if (peerFlood) {
          throw new CliExitError('Halted due to PEER_FLOOD / extended FloodWait.', 1);
        }
        return;
      }

      // Branch B: Single target (`me`, `@username`, channel, or DM chat)
      if (globalOpts.dryRun) {
        const payload = {
          ok: true,
          dry_run: true,
          mode: 'single_schedule',
          target: targetRaw,
          schedule_date: scheduledDateObj.toISOString(),
          schedule_unix: scheduleUnixSec,
          message: messageText || null,
          media_path: mediaPath,
        };
        if (globalOpts.json) emitJson(payload);
        else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would schedule ${mediaPath ? `file "${path.basename(mediaPath)}"` : 'message'} to "${targetRaw}" for ${scheduledDateObj.toLocaleString()}.`
          );
        }
        return;
      }

      const account = await resolveCliActiveAccount(
        cmdOpts.account,
        interactive,
        'Select Telegram account to schedule message from:'
      );
      const { client } = await withSpinner(
        'Connecting to Telegram...',
        () => connectAccountClient(account),
        { json: globalOpts.json, color: globalOpts.color }
      );
      try {
        const resolved = await resolveTelegramChatPeer(client, targetRaw);
        let sentMsg: { id?: number } | null = null;
        try {
          if (mediaPath) {
            sentMsg = (await client.sendFile(resolved.inputPeer, {
              file: mediaPath,
              caption: messageText || undefined,
              scheduleDate: scheduleUnixSec,
            })) as { id?: number };
          } else {
            sentMsg = (await client.sendMessage(resolved.inputPeer, {
              message: messageText,
              schedule: scheduleUnixSec,
            })) as { id?: number };
          }
        } catch (err) {
          throw new CliExitError(formatTelegramScheduleError(err), 1);
        }

        const payload = {
          ok: true,
          target: resolved.displayLabel,
          account: accountDisplayName(account),
          scheduled_msg_id: sentMsg?.id ?? null,
          schedule_date: scheduledDateObj.toISOString(),
          schedule_unix: scheduleUnixSec,
          media_path: mediaPath,
        };
        if (globalOpts.json) emitJson(payload);
        else {
          writeLog(
            globalOpts,
            'success',
            `Scheduled message${sentMsg?.id ? ` #${sentMsg.id}` : ''} to "${resolved.displayLabel}" for ${c.cyan(scheduledDateObj.toLocaleString())}.`
          );
        }
      } finally {
        await client.disconnect().catch(() => {});
      }
    });
}
