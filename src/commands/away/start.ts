import * as p from '@clack/prompts';
import type { Command } from 'commander';
import { Api, type TelegramClient } from 'telegram';
import { NewMessage, type NewMessageEvent } from 'telegram/events/index.js';
import {
  connectAccountClient,
  formatRecipientDisplayName,
  renderPersonalizedMessage,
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
  buildAwayExcludeSet,
  evaluateAwayIncomingEvent,
  parseFutureDateTime,
  resolveCliActiveAccount,
  truncatePreview,
  type AwayUserLike,
} from '../../core/qol.ts';
import {
  accountDisplayName,
  extractFloodSeconds,
  telegramErrorMessage,
  toBigIntArg,
} from '../../../server/telegramClient.ts';

export interface AwayCmdOptions {
  message?: string;
  cooldown?: string;
  until?: string;
  contactsOnly?: boolean;
  mutualOnly?: boolean;
  exclude?: string;
  account?: string;
}

function splitCommaList(raw?: string): string[] {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseCooldownHours(raw?: string): number {
  if (raw === undefined || raw === '') return 12;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new CliExitError(
      `Invalid --cooldown "${raw}". Expected a non-negative number of hours (default: 12).`,
      2
    );
  }
  return n;
}

export function attachAwayOptions(cmd: Command): Command {
  return cmd
    .option('-m, --message <text>', 'Auto-reply template (supports {Hi|Hello} spintax and {first_name})')
    .option('--cooldown <hours>', 'Minimum hours before replying to the same user again (default: 12)')
    .option('--until <duration_or_datetime>', 'Auto-stop after duration or timestamp (e.g. "2h", "2026-12-17 18:00")')
    .option('--contacts-only', 'Reply only to users saved in your Telegram contacts')
    .option('--mutual-only', 'Reply only to mutual Telegram contacts')
    .option('--exclude <users>', 'Comma-separated user IDs, @usernames, or phones to never auto-reply to')
    .option('--account <id>', 'Account phone, @username, or name');
}

export async function executeAwayAction(
  rawOpts: AwayCmdOptions,
  command: Command
): Promise<void> {
  const parentOpts =
    command.parent && command.parent.name() === 'away'
      ? command.parent.opts<AwayCmdOptions>()
      : {};
  const cmdOpts: AwayCmdOptions = { ...parentOpts };
  for (const [k, v] of Object.entries(rawOpts) as Array<
    [keyof AwayCmdOptions, AwayCmdOptions[keyof AwayCmdOptions]]
  >) {
    if (v !== undefined) {
      (cmdOpts as Record<string, unknown>)[k] = v;
    }
  }

  const globalOpts = resolveGlobalOptions(command);
  const c = createColorizer(globalOpts.color);
  const interactive = canPromptInteractively(globalOpts);

  let messageTemplate = (cmdOpts.message || '').trim();
  if (!messageTemplate) {
    if (!interactive) {
      throw new CliExitError(
        'Auto-reply message is required. Pass `-m, --message <text>`.',
        2
      );
    }
    const entered = await p.text({
      message: 'Away auto-reply message (supports {spintax} and {first_name}):',
      placeholder: '{Hey|Hi} {first_name}, I am away right now and will reply soon!',
      validate: (v) => (!v || !v.trim() ? 'Message template cannot be empty.' : undefined),
    });
    if (p.isCancel(entered)) throw new CliCancelledError();
    messageTemplate = String(entered).trim();
  }

  const cooldownHours = parseCooldownHours(cmdOpts.cooldown);
  const untilDate = cmdOpts.until ? parseFutureDateTime(cmdOpts.until, Date.now(), '--until') : null;
  const excludeList = splitCommaList(cmdOpts.exclude);
  const excludeSet = buildAwayExcludeSet(excludeList);
  const contactsOnly = Boolean(cmdOpts.contactsOnly);
  const mutualOnly = Boolean(cmdOpts.mutualOnly);

  const sampleReply = renderPersonalizedMessage(messageTemplate, {
    user_id: '1001',
    first_name: 'Alice',
    last_name: 'Demo',
    username: 'alice_demo',
  });

  if (globalOpts.dryRun) {
    const payload = {
      ok: true,
      dry_run: true,
      daemon: 'away',
      cooldown_hours: cooldownHours,
      until: untilDate ? untilDate.toISOString() : null,
      contacts_only: contactsOnly,
      mutual_only: mutualOnly,
      exclude: excludeList,
      guards: [
        'private_dm_only',
        'ignore_outgoing',
        'ignore_bots',
        'ignore_deleted_accounts',
        'ignore_telegram_777000',
        'ignore_groups_channels',
      ],
      sample_reply: sampleReply,
    };
    if (globalOpts.json) {
      emitJson(payload);
    } else {
      writeLog(globalOpts, 'info', `[dry-run] ${c.bold('Away Auto-Responder Configuration')}`);
      writeLog(globalOpts, 'info', `  Cooldown: ${c.cyan(`${cooldownHours}h`)} per user`);
      writeLog(
        globalOpts,
        'info',
        `  Auto-stop: ${untilDate ? c.cyan(untilDate.toLocaleString()) : 'manual (Ctrl+C)'}`
      );
      writeLog(
        globalOpts,
        'info',
        `  Filters: private DMs only | contactsOnly=${contactsOnly} | mutualOnly=${mutualOnly} | excluded=${excludeList.length}`
      );
      writeLog(globalOpts, 'info', `  Sample reply (Alice): ${c.dim(sampleReply)}`);
    }
    return;
  }

  await initializeCoreStorage();
  const account = await resolveCliActiveAccount(
    cmdOpts.account,
    interactive,
    'Select Telegram account for Away auto-responder:'
  );
  const { client, label } = await withSpinner(
    'Connecting Away auto-responder to Telegram...',
    () => connectAccountClient(account),
    { json: globalOpts.json, color: globalOpts.color }
  );

  let repliesSent = 0;
  let suppressedCooldown = 0;
  let ignoredNonEligible = 0;
  let stopReason: 'signal' | 'until_reached' = 'signal';

  let resolveDone: (() => void) | null = null;
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  let stopping = false;
  const triggerStop = (reason: 'signal' | 'until_reached', labelMsg: string) => {
    if (stopping) return;
    stopping = true;
    stopReason = reason;
    writeLog(globalOpts, 'warn', labelMsg);
    resolveDone?.();
  };

  const onSigInt = () =>
    triggerStop('signal', 'Received SIGINT — flushing away SQLite logs & stopping cleanly...');
  const onSigTerm = () =>
    triggerStop('signal', 'Received SIGTERM — flushing away SQLite logs & stopping cleanly...');
  process.on('SIGINT', onSigInt);
  process.on('SIGTERM', onSigTerm);

  let untilTimer: ReturnType<typeof setInterval> | null = null;
  if (untilDate) {
    const checkUntil = () => {
      if (Date.now() >= untilDate.getTime()) {
        triggerStop(
          'until_reached',
          `Reached --until (${untilDate.toLocaleString()}) — stopping Away auto-responder cleanly...`
        );
      }
    };
    untilTimer = setInterval(checkUntil, 1000);
    untilTimer.unref();
  }

  let eventHandler: ((event: NewMessageEvent) => void) | null = null;
  let eventBuilder: NewMessage | null = null;
  let queue: Promise<void> = Promise.resolve();

  const handleIncomingEvent = async (event: NewMessageEvent, activeClient: TelegramClient) => {
    if (stopping) return;
    const msg = event.message;
    if (!(msg instanceof Api.Message)) return;

    let sender: AwayUserLike | null = null;
    try {
      const rawSender = msg.sender || (await msg.getSender());
      if (rawSender && typeof rawSender === 'object') {
        sender = rawSender as unknown as AwayUserLike;
      }
    } catch {
      sender = null;
    }

    const uid = sender?.id !== undefined && sender?.id !== null ? String(sender.id).trim() : '';
    const existingCooldown = uid ? db.getAwayCooldown(uid) : null;

    const decision = evaluateAwayIncomingEvent({
      isPrivate: Boolean(event.isPrivate),
      isChannel: Boolean(event.isChannel),
      isGroup: Boolean(event.isGroup),
      out: Boolean(msg.out),
      sender,
      excludeSet,
      contactsOnly,
      mutualOnly,
      cooldownHours,
      existingCooldown,
      nowMs: Date.now(),
    });

    if (!decision.shouldReply || !decision.recipient) {
      if (decision.reason === 'within_cooldown') {
        suppressedCooldown++;
      } else if (decision.reason !== 'outgoing_message') {
        ignoredNonEligible++;
      }
      return;
    }

    const recipient = decision.recipient;
    const replyText = renderPersonalizedMessage(messageTemplate, recipient);
    const incomingPreview = truncatePreview(String(msg.message || ''), 120);

    try {
      const inputChat = await msg.getInputChat().catch(() => undefined);
      const targetPeer: Api.TypeEntityLike =
        inputChat ??
        (recipient.username
          ? await activeClient.getInputEntity(`@${recipient.username}`)
          : await activeClient.getInputEntity(toBigIntArg(recipient.user_id)));
      await activeClient.sendMessage(targetPeer, {
        message: replyText,
      });

      db.recordAwayReply({
        user_id: recipient.user_id,
        display_name: formatRecipientDisplayName(recipient),
        incoming_preview: incomingPreview,
      });
      repliesSent++;

      if (globalOpts.json) {
        process.stdout.write(
          `${JSON.stringify({
            event: 'replied',
            user_id: recipient.user_id,
            display_name: formatRecipientDisplayName(recipient),
            timestamp: new Date().toISOString(),
          })}\n`
        );
      } else {
        writeLog(
          globalOpts,
          'success',
          `Auto-replied to ${c.bold(formatRecipientDisplayName(recipient))} (next cooldown: ${cooldownHours}h)`
        );
      }
    } catch (err) {
      const floodSec = extractFloodSeconds(err);
      if (floodSec !== null) {
        if (globalOpts.json) {
          process.stdout.write(
            `${JSON.stringify({
              event: 'flood_wait',
              user_id: recipient.user_id,
              display_name: formatRecipientDisplayName(recipient),
              seconds: floodSec,
              timestamp: new Date().toISOString(),
            })}\n`
          );
        } else {
          writeLog(
            globalOpts,
            'warn',
            `Telegram FloodWait (${floodSec}s) while replying to ${formatRecipientDisplayName(recipient)}. Skipping retry.`
          );
        }
      } else if (globalOpts.json) {
        process.stdout.write(
          `${JSON.stringify({
            event: 'error',
            user_id: recipient.user_id,
            display_name: formatRecipientDisplayName(recipient),
            error: telegramErrorMessage(err),
            timestamp: new Date().toISOString(),
          })}\n`
        );
      } else {
        writeLog(
          globalOpts,
          'error',
          `Auto-reply error for ${formatRecipientDisplayName(recipient)}: ${telegramErrorMessage(err)}`
        );
      }
    }
  };

  try {
    eventBuilder = new NewMessage({ incoming: true });
    eventHandler = (event: NewMessageEvent) => {
      queue = queue
        .then(() => handleIncomingEvent(event, client))
        .catch(() => {});
    };
    client.addEventHandler(eventHandler, eventBuilder);

    if (globalOpts.json) {
      process.stdout.write(
        `${JSON.stringify({
          event: 'ready',
          ok: true,
          daemon: 'away',
          account: label,
          cooldown_hours: cooldownHours,
          until: untilDate ? untilDate.toISOString() : null,
          timestamp: new Date().toISOString(),
        })}\n`
      );
    } else {
      writeLog(
        globalOpts,
        'success',
        `Away auto-responder active for ${c.bold(label)} (cooldown: ${cooldownHours}h${
          untilDate ? ` · until ${untilDate.toLocaleString()}` : ''
        }). Press Ctrl+C to stop cleanly.`
      );
    }

    await donePromise;
    await queue;
  } finally {
    if (untilTimer) clearInterval(untilTimer);
    if (eventHandler && eventBuilder) {
      try {
        client.removeEventHandler(eventHandler, eventBuilder);
      } catch {
        // Ignore handler cleanup errors
      }
    }
    process.off('SIGINT', onSigInt);
    process.off('SIGTERM', onSigTerm);
    db.flush();
    await client.disconnect().catch(() => {});
  }

  const summary = {
    ok: true,
    daemon: 'away',
    stopped_cleanly: true,
    stop_reason: stopReason,
    account: label,
    replies_sent: repliesSent,
    suppressed_cooldown: suppressedCooldown,
    ignored_non_eligible: ignoredNonEligible,
  };

  if (globalOpts.json) {
    emitJson({ event: 'stopped', ...summary });
  } else {
    writeLog(
      globalOpts,
      'success',
      `Away auto-responder stopped cleanly | replies sent: ${repliesSent} | cooldown skips: ${suppressedCooldown}`
    );
  }
  process.exitCode = 0;
}

export function registerAwayStartCommand(awayCmd: Command): void {
  const startCmd = awayCmd
    .command('start')
    .description('Start the cooldown-protected incoming DM auto-responder');

  attachAwayOptions(startCmd).action(executeAwayAction);
}
