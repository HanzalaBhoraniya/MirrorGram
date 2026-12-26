import * as p from '@clack/prompts';
import type { Command } from 'commander';
import fs from 'fs';
import path from 'path';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  checkLatestMessageIsIncoming,
  connectAccountClient,
  deduplicateRecipients,
  fetchPrivateDialogsFromTelegram,
  formatDurationSeconds,
  formatRecipientDisplayName,
  renderPersonalizedMessage,
  resolveUsersViaTelegram,
  runBroadcastCampaign,
  selectActiveAccountRecord,
  type RecipientProfile,
} from '../../core/broadcaster.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
} from '../../core/output.ts';
import { MissingPrerequisiteError } from '../../core/prerequisites.ts';
import { createItemProgress, withSpinner } from '../../core/progress.ts';
import { accountDisplayName, toBigIntArg } from '../../../server/telegramClient.ts';
import type { AccountRecord } from '../../../server/db.ts';

export interface BroadcastRunCmdOptions {
  group?: string;
  allChats?: boolean;
  mutualOnly?: boolean;
  to?: string;
  name?: string;
  message?: string;
  messageFile?: string;
  file?: string;
  minDelay?: string;
  maxDelay?: string;
  limit?: string;
  skipReplied?: boolean;
  resume?: string;
  account?: string;
}

function splitCommaList(raw?: string): string[] {
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function parsePositiveDelay(raw: string | undefined, fallback: number, label: string): number {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new CliExitError(`Invalid ${label}: "${raw}". Expected a non-negative number of seconds.`, 2);
  }
  return n;
}

function parseLimitOpt(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) {
    throw new CliExitError(`Invalid --limit "${raw}". Expected a positive integer.`, 2);
  }
  return n;
}

async function resolveSendingAccount(
  accountQuery: string | undefined,
  interactive: boolean
): Promise<AccountRecord> {
  const accounts = db
    .listAccountsRaw()
    .filter((a) => !a.decryption_error && Boolean(a.session_string && a.session_string.trim()));

  if (accounts.length === 0) {
    throw new MissingPrerequisiteError('telegram_account', {
      message: 'No active Telegram accounts found. Run `mirrorgram auth login` first.',
      actionLabel: 'run a broadcast campaign',
    });
  }

  if (accountQuery && accountQuery.trim()) {
    const matched = selectActiveAccountRecord(accountQuery);
    if (!matched) {
      throw new CliExitError(`Account "${accountQuery}" not found or missing active session.`);
    }
    return matched;
  }

  if (accounts.length === 1) {
    return accounts[0];
  }

  if (!interactive) {
    throw new CliExitError(
      'Multiple Telegram accounts connected. Specify `--account <phone|@username>` in non-interactive mode.',
      2
    );
  }

  const chosen = await p.select({
    message: 'Select Telegram account to send DMs from:',
    options: accounts.map((a) => ({
      value: a.phone,
      label: accountDisplayName(a),
      hint: a.account_status || 'active',
    })),
  });
  if (p.isCancel(chosen)) throw new CliCancelledError();
  const picked = accounts.find((a) => a.phone === String(chosen));
  if (!picked) throw new CliExitError('Could not resolve selected Telegram account.');
  return picked;
}

export function attachBroadcastOptions(cmd: Command): Command {
  return cmd
    .option('-g, --group <names>', 'Target one or more comma-separated saved contact groups')
    .option('--all-chats', 'Target all private DM dialogs from Telegram (excludes bots, channels, groups)')
    .option('--mutual-only', 'Restrict recipients strictly to mutual Telegram contacts')
    .option('--to <users>', 'Target ad-hoc comma-separated @usernames or numeric user IDs')
    .option('-n, --name <campaign_name>', 'Optional name label for campaign history')
    .option('-m, --message <text>', 'Message template with optional {spintax|variants} and {first_name}')
    .option('--message-file <path>', 'Read message template from a UTF-8 text file')
    .option('--file <attachment_path>', 'Optional local media/document file path to attach with caption')
    .option('--min-delay <sec>', 'Minimum random delay in seconds between sends (default: 35)')
    .option('--max-delay <sec>', 'Maximum random delay in seconds between sends (default: 75)')
    .option('--limit <n>', 'Maximum number of messages to send in this run')
    .option('--skip-replied', 'Skip recipients whose latest DM message is an incoming reply from them')
    .option('--resume <campaign_id>', 'Resume an interrupted or paused campaign ID (sends pending rows only)')
    .option('--account <id>', 'Sending Telegram account phone, @username, or name');
}

export async function executeBroadcastRunAction(
  rawOpts: BroadcastRunCmdOptions,
  command: Command
): Promise<void> {
  const parentOpts =
    command.parent && command.parent.name() === 'broadcast'
      ? command.parent.opts<BroadcastRunCmdOptions>()
      : {};
  const cmdOpts: BroadcastRunCmdOptions = { ...parentOpts };
  for (const [k, v] of Object.entries(rawOpts) as Array<
    [keyof BroadcastRunCmdOptions, BroadcastRunCmdOptions[keyof BroadcastRunCmdOptions]]
  >) {
    if (v !== undefined) {
      (cmdOpts as Record<string, unknown>)[k] = v;
    }
  }
  const globalOpts = resolveGlobalOptions(command);
  const c = createColorizer(globalOpts.color);
  const interactive = canPromptInteractively(globalOpts);

  await initializeCoreStorage();

  const minDelaySec = parsePositiveDelay(cmdOpts.minDelay, 35, '--min-delay');
  const rawMaxDelaySec = parsePositiveDelay(cmdOpts.maxDelay, 75, '--max-delay');
  if (rawMaxDelaySec < minDelaySec) {
    throw new CliExitError(
      `Invalid delay range: --min-delay (${minDelaySec}s) cannot be greater than --max-delay (${rawMaxDelaySec}s).`,
      2
    );
  }
  const maxDelaySec = rawMaxDelaySec;
  const limit = parseLimitOpt(cmdOpts.limit);

  let mediaPath: string | null = null;
  if (cmdOpts.file && cmdOpts.file.trim()) {
    const resolvedMedia = path.resolve(cmdOpts.file.trim());
    if (!fs.existsSync(resolvedMedia) || !fs.statSync(resolvedMedia).isFile()) {
      throw new CliExitError(`Attachment file not found: ${resolvedMedia}`, 1);
    }
    mediaPath = resolvedMedia;
  }

  // Branch A: Resume an existing campaign
  if (cmdOpts.resume !== undefined && String(cmdOpts.resume).trim() !== '') {
    const campaignId = Number(String(cmdOpts.resume).trim().replace(/^#/, ''));
    if (!Number.isInteger(campaignId) || campaignId <= 0) {
      throw new CliExitError(`Invalid campaign ID for --resume: "${cmdOpts.resume}".`, 2);
    }

    const campaign = db.getBroadcastCampaign(campaignId);
    if (!campaign) {
      throw new CliExitError(`Broadcast campaign #${campaignId} not found.`);
    }

    const pendingRows = db.listBroadcastRecipients(campaign.id, 'pending');
    if (pendingRows.length === 0) {
      if (globalOpts.json) {
        emitJson({
          ok: true,
          resumed: true,
          campaign,
          remaining_pending: 0,
          message: `Campaign #${campaign.id} already has 0 pending recipients.`,
        });
      } else {
        writeLog(
          globalOpts,
          'success',
          `Campaign #${campaign.id} already completed (${campaign.sent_count}/${campaign.total_count} sent, 0 pending).`
        );
      }
      return;
    }

    const sendBatchCount = limit ? Math.min(limit, pendingRows.length) : pendingRows.length;
    const avgDelaySec = (minDelaySec + maxDelaySec) / 2;
    const estDurationSec = Math.max(0, sendBatchCount - 1) * avgDelaySec;
    const sampleRecipient: RecipientProfile = {
      user_id: pendingRows[0].user_id,
      username: pendingRows[0].username,
      first_name: pendingRows[0].first_name,
      last_name: pendingRows[0].last_name,
      display_name: pendingRows[0].display_name,
    };
    const sampleMessage = renderPersonalizedMessage(campaign.message_template, sampleRecipient);

    if (!globalOpts.json) {
      writeLog(globalOpts, 'info', `${c.bold(`Resuming Campaign #${campaign.id}`)} (${campaign.target_summary})`);
      writeLog(
        globalOpts,
        'info',
        `Pending recipients: ${c.cyan(String(pendingRows.length))}${limit ? ` (capping this run to ${limit})` : ''} · Already sent: ${c.green(String(campaign.sent_count))}`
      );
      writeLog(
        globalOpts,
        'info',
        `Pacing: ${minDelaySec}s–${maxDelaySec}s per DM · Est. duration: ~${formatDurationSeconds(estDurationSec)}`
      );
      writeLog(globalOpts, 'info', `Sample rendered message:\n  ${c.dim(sampleMessage.replace(/\n/g, '\n  '))}`);
    }

    if (globalOpts.dryRun) {
      const preview = {
        ok: true,
        dry_run: true,
        resumed: true,
        campaign_id: campaign.id,
        pending_count: pendingRows.length,
        batch_count: sendBatchCount,
        estimated_duration_seconds: Math.round(estDurationSec),
        sample_recipient: formatRecipientDisplayName(sampleRecipient),
        sample_message: sampleMessage,
      };
      if (globalOpts.json) emitJson(preview);
      else {
        writeLog(
          globalOpts,
          'info',
          `[dry-run] Would resume campaign #${campaign.id} for ${sendBatchCount} pending recipient(s).`
        );
      }
      return;
    }

    if (!globalOpts.yes) {
      if (!interactive) {
        throw new CliExitError(
          `Pass \`--yes\` to resume campaign #${campaign.id} (${sendBatchCount} pending) non-interactively.`,
          2
        );
      }
      const okConfirm = await p.confirm({
        message: `Resume campaign #${campaign.id} and send to ${sendBatchCount} pending recipient(s)?`,
        initialValue: true,
      });
      if (p.isCancel(okConfirm) || !okConfirm) {
        throw new CliCancelledError('Broadcast resume cancelled.');
      }
    }

    const account = await resolveSendingAccount(cmdOpts.account, interactive);
    await executeLiveCampaign(account, campaign.id, {
      minDelaySec,
      maxDelaySec,
      limit,
      skipReplied: Boolean(cmdOpts.skipReplied),
      globalOpts,
      c,
    });
    return;
  }

  // Branch B: New Campaign — resolve targeting flags or prompt interactively
  let groupNames = splitCommaList(cmdOpts.group);
  let useAllChats = Boolean(cmdOpts.allChats);
  let mutualOnly = Boolean(cmdOpts.mutualOnly);
  let adhocUsers = splitCommaList(cmdOpts.to);

  if (groupNames.length === 0 && !useAllChats && !mutualOnly && adhocUsers.length === 0) {
    if (!interactive) {
      throw new CliExitError(
        'No recipients specified. Use `--group <names>`, `--all-chats`, `--mutual-only`, `--to <users>`, or `--resume <id>`.',
        2
      );
    }
    const mode = await p.select({
      message: 'Who should receive this broadcast?',
      options: [
        { value: 'group', label: 'Saved Group(s)', hint: 'Target one or more reusable contact groups' },
        { value: 'all_chats', label: 'All Past DM Chats', hint: 'Fetch all private DM contacts from Telegram' },
        { value: 'mutual', label: 'Mutual Contacts Only', hint: 'Only people where both of you saved contacts' },
        { value: 'users', label: 'Enter Usernames', hint: 'Comma-separated @usernames or user IDs' },
      ],
    });
    if (p.isCancel(mode)) throw new CliCancelledError();

    if (mode === 'group') {
      const groups = db.listContactGroups();
      if (groups.length === 0) {
        throw new CliExitError(
          'No saved contact groups found. Create one first with `mirrorgram group add <name> --from-dialogs`.'
        );
      }
      const selectedGroups = await p.multiselect({
        message: 'Select one or more contact groups:',
        options: groups.map((g) => ({
          value: g.name,
          label: g.name,
          hint: `${g.member_count} member(s)`,
        })),
        required: true,
      });
      if (p.isCancel(selectedGroups)) throw new CliCancelledError();
      groupNames = selectedGroups.map(String);
    } else if (mode === 'all_chats') {
      useAllChats = true;
    } else if (mode === 'mutual') {
      useAllChats = true;
      mutualOnly = true;
    } else if (mode === 'users') {
      const entered = await p.text({
        message: 'Enter @usernames or user IDs (comma-separated):',
        placeholder: '@alice,@bob,123456789',
        validate: (v) => (!v || !v.trim() ? 'Enter at least one recipient.' : undefined),
      });
      if (p.isCancel(entered)) throw new CliCancelledError();
      adhocUsers = splitCommaList(String(entered));
    }
  }

  // If only `--mutual-only` was passed without `-g` / `--all-chats` / `--to`, scan private DM dialogs filtered to mutual contacts
  if (mutualOnly && groupNames.length === 0 && adhocUsers.length === 0) {
    useAllChats = true;
  }

  // Resolve message template
  let messageTemplate = '';
  if (cmdOpts.messageFile && cmdOpts.messageFile.trim()) {
    const filePath = path.resolve(cmdOpts.messageFile.trim());
    if (!fs.existsSync(filePath)) {
      throw new CliExitError(`Message template file not found: ${filePath}`, 1);
    }
    messageTemplate = fs.readFileSync(filePath, 'utf8').trim();
  } else if (cmdOpts.message !== undefined) {
    messageTemplate = String(cmdOpts.message).trim();
  } else if (interactive) {
    const enteredMsg = await p.text({
      message: 'Message template (supports {Hi|Hello} spintax and {first_name}, {username}):',
      placeholder: '{Hi|Hey} {first_name}, quick update from MirrorGram!',
      validate: (v) => (!v || !v.trim() ? 'Message template cannot be empty.' : undefined),
    });
    if (p.isCancel(enteredMsg)) throw new CliCancelledError();
    messageTemplate = String(enteredMsg).trim();
  }

  if (!messageTemplate) {
    throw new CliExitError(
      'Message template is required. Pass `-m, --message <text>` or `--message-file <path>`.',
      2
    );
  }

  // Resolve recipients
  let recipients: RecipientProfile[] = [];
  const targetParts: string[] = [];

  if (groupNames.length > 0) {
    const groupLookup = db.getDeduplicatedMembersForGroups(groupNames);
    if (groupLookup.missingGroups.length > 0) {
      throw new CliExitError(
        `Contact group(s) not found: ${groupLookup.missingGroups.join(', ')}. Run \`mirrorgram group list\` to inspect saved groups.`,
        1
      );
    }
    let groupRecipients: RecipientProfile[] = groupLookup.members.map((m) => ({
      user_id: m.user_id,
      username: m.username,
      first_name: m.first_name,
      last_name: m.last_name,
      phone: m.phone,
      is_mutual: Boolean(m.is_mutual),
    }));
    if (mutualOnly) {
      groupRecipients = groupRecipients.filter((r) => r.is_mutual);
    }
    recipients.push(...groupRecipients);
    targetParts.push(`groups:${groupLookup.groups.map((g) => g.name).join(',')}`);
  }

  let preSelectedAccount: AccountRecord | null = null;
  const needsTelegramLookup = useAllChats || adhocUsers.length > 0;

  if (needsTelegramLookup) {
    if (globalOpts.dryRun && db.listAccountsRaw().length === 0) {
      // Allow offline dry-run preview without throwing on missing live Telegram account
      if (useAllChats) {
        targetParts.push(mutualOnly ? 'mutual-dialogs' : 'all-dialogs');
      }
      if (adhocUsers.length > 0) {
        for (const u of adhocUsers) {
          recipients.push({
            user_id: u.replace(/^@+/, ''),
            username: u.startsWith('@') ? u.slice(1) : null,
            first_name: u.replace(/^@+/, ''),
          });
        }
        targetParts.push(`to:${adhocUsers.join(',')}`);
      }
    } else {
      preSelectedAccount = await resolveSendingAccount(cmdOpts.account, interactive);
      await withSpinner(
        `Connecting ${accountDisplayName(preSelectedAccount)} to resolve recipients...`,
        async (update) => {
          const { client } = await connectAccountClient(preSelectedAccount!);
          try {
            if (useAllChats) {
              update(
                mutualOnly ? 'Fetching mutual private DM dialogs...' : 'Fetching all private DM dialogs...'
              );
              const dialogs = await fetchPrivateDialogsFromTelegram(client, { mutualOnly });
              recipients.push(...dialogs);
              targetParts.push(mutualOnly ? 'mutual-dialogs' : 'all-dialogs');
            }
            if (adhocUsers.length > 0) {
              update(`Resolving ${adhocUsers.length} @username/ID target(s)...`);
              const res = await resolveUsersViaTelegram(client, adhocUsers);
              let resolvedUsers = res.resolved;
              if (mutualOnly) {
                resolvedUsers = resolvedUsers.filter((r) => r.is_mutual);
              }
              recipients.push(...resolvedUsers);
              targetParts.push(`to:${adhocUsers.join(',')}`);
              for (const f of res.failed) {
                if (!globalOpts.json) {
                  writeLog(globalOpts, 'warn', `Skipped unresolved target "${f.query}": ${f.reason}`);
                }
              }
            }
          } finally {
            await client.disconnect().catch(() => {});
          }
        },
        { json: globalOpts.json, color: globalOpts.color }
      );
    }
  }

  recipients = deduplicateRecipients(recipients);
  const targetSummary = targetParts.join(' + ') || 'custom';

  if (recipients.length === 0 && !(globalOpts.dryRun && useAllChats && !preSelectedAccount)) {
    throw new CliExitError('No eligible recipients found after deduplication and filtering.', 1);
  }

  const effectiveBatchCount = limit
    ? Math.min(limit, recipients.length)
    : recipients.length;
  const avgDelaySec = (minDelaySec + maxDelaySec) / 2;
  const estDurationSec = Math.max(0, effectiveBatchCount - 1) * avgDelaySec;
  const sampleRecipient: RecipientProfile = recipients[0] || {
    user_id: '0',
    first_name: 'Alice',
    last_name: 'Demo',
    username: 'alice_demo',
  };
  const sampleMessage = renderPersonalizedMessage(messageTemplate, sampleRecipient);

  if (!globalOpts.json) {
    writeLog(globalOpts, 'info', `${c.bold('Broadcast Pre-Flight Summary')}`);
    writeLog(globalOpts, 'info', `Targets: ${c.cyan(targetSummary)}`);
    writeLog(
      globalOpts,
      'info',
      `Deduplicated recipients: ${c.cyan(String(recipients.length))}${limit ? ` (run limit: ${limit})` : ''}${mutualOnly ? ' · mutual-only' : ''}${cmdOpts.skipReplied ? ' · skip-replied' : ''}`
    );
    if (mediaPath) {
      writeLog(globalOpts, 'info', `Attachment: ${c.cyan(mediaPath)}`);
    }
    writeLog(
      globalOpts,
      'info',
      `Pacing: ${minDelaySec}s–${maxDelaySec}s between sends · Est. duration: ~${formatDurationSeconds(estDurationSec)}`
    );
    writeLog(
      globalOpts,
      'info',
      `Sample rendered message (for ${formatRecipientDisplayName(sampleRecipient)}):\n  ${c.dim(sampleMessage.replace(/\n/g, '\n  '))}`
    );
  }

  if (globalOpts.dryRun) {
    const payload = {
      ok: true,
      dry_run: true,
      target_summary: targetSummary,
      recipient_count: recipients.length,
      batch_count: effectiveBatchCount,
      min_delay_sec: minDelaySec,
      max_delay_sec: maxDelaySec,
      estimated_duration_seconds: Math.round(estDurationSec),
      skip_replied: Boolean(cmdOpts.skipReplied),
      mutual_only: mutualOnly,
      media_path: mediaPath,
      sample_recipient: formatRecipientDisplayName(sampleRecipient),
      sample_message: sampleMessage,
      recipients: recipients.map((r) => ({
        user_id: r.user_id,
        display_name: formatRecipientDisplayName(r),
        username: r.username ? `@${r.username}` : null,
        is_mutual: Boolean(r.is_mutual),
      })),
    };
    if (globalOpts.json) {
      emitJson(payload);
    } else {
      writeLog(
        globalOpts,
        'info',
        `[dry-run] Ready to broadcast to ${recipients.length} deduplicated recipient(s). No DMs were sent and no campaign row was created.`
      );
    }
    return;
  }

  const sendingAccount =
    preSelectedAccount || (await resolveSendingAccount(cmdOpts.account, interactive));

  if (!globalOpts.yes) {
    if (!interactive) {
      throw new CliExitError(
        `Broadcast requires confirmation (${recipients.length} recipient(s)). Re-run with \`--yes\` or \`--dry-run\`.`,
        2
      );
    }
    const confirmed = await p.confirm({
      message: `Start sending to ${effectiveBatchCount} deduplicated recipient(s) from ${accountDisplayName(sendingAccount)}?`,
      initialValue: false,
    });
    if (p.isCancel(confirmed) || !confirmed) {
      throw new CliCancelledError('Broadcast cancelled before sending.');
    }
  }

  const campaign = db.createBroadcastCampaign({
    name: cmdOpts.name || null,
    target_summary: targetSummary,
    message_template: messageTemplate,
    media_path: mediaPath,
    status: 'running',
    recipients: recipients.map((r) => ({
      user_id: r.user_id,
      display_name: formatRecipientDisplayName(r),
      username: r.username,
      first_name: r.first_name,
      last_name: r.last_name,
    })),
  });

  if (!globalOpts.json) {
    writeLog(globalOpts, 'info', `Created Campaign #${c.cyan(String(campaign.id))} in tele_manager.db.`);
  }

  await executeLiveCampaign(sendingAccount, campaign.id, {
    minDelaySec,
    maxDelaySec,
    limit,
    skipReplied: Boolean(cmdOpts.skipReplied),
    globalOpts,
    c,
  });
}

async function executeLiveCampaign(
  account: AccountRecord,
  campaignId: number,
  params: {
    minDelaySec: number;
    maxDelaySec: number;
    limit?: number;
    skipReplied: boolean;
    globalOpts: ReturnType<typeof resolveGlobalOptions>;
    c: ReturnType<typeof createColorizer>;
  }
): Promise<void> {
  const { globalOpts, c } = params;
  const controller = new AbortController();
  let interruptedBySignal = false;

  const onSignal = () => {
    interruptedBySignal = true;
    controller.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const { client, label } = await withSpinner(
    `Connecting sender account ${accountDisplayName(account)}...`,
    () => connectAccountClient(account),
    { json: globalOpts.json, color: globalOpts.color }
  );
  if (!globalOpts.json) {
    writeLog(globalOpts, 'info', `Connected sender account ${c.bold(label)}. Starting paced delivery...`);
  }

  let broadcastBar: ReturnType<typeof createItemProgress> | null = null;
  let countdownTimer: ReturnType<typeof setInterval> | null = null;
  const clearCountdown = () => {
    if (countdownTimer) {
      clearInterval(countdownTimer);
      countdownTimer = null;
    }
  };
  const startCountdown = (msg: string, totalSec: number) => {
    clearCountdown();
    if (!broadcastBar || globalOpts.json) return;
    let rem = Math.max(0, Math.ceil(totalSec));
    broadcastBar.renderPause(msg, rem);
    if (!process.stderr.isTTY) return;
    countdownTimer = setInterval(() => {
      rem--;
      if (rem <= 0) {
        clearCountdown();
        return;
      }
      broadcastBar?.renderPause(msg, rem);
    }, 1000);
    if (typeof countdownTimer.unref === 'function') countdownTimer.unref();
  };

  try {
    const summary = await runBroadcastCampaign({
      campaignId,
      minDelaySec: params.minDelaySec,
      maxDelaySec: params.maxDelaySec,
      limit: params.limit,
      skipReplied: params.skipReplied,
      signal: controller.signal,
      checkIncomingReply: (recipient) => checkLatestMessageIsIncoming(client, recipient),
      sendMessage: async ({ recipient, text, mediaPath }) => {
        const target = recipient.username
          ? `@${recipient.username.replace(/^@+/, '')}`
          : toBigIntArg(recipient.user_id);
        const entity = await client.getInputEntity(target);
        if (mediaPath) {
          await client.sendFile(entity, {
            file: mediaPath,
            caption: text,
          });
        } else {
          await client.sendMessage(entity, {
            message: text,
          });
        }
      },
      onEvent: (ev) => {
        if (globalOpts.json) return;
        if (!broadcastBar) {
          broadcastBar = createItemProgress('Broadcast', ev.total, {
            json: globalOpts.json,
            color: globalOpts.color,
          });
        }
        const labelRecip = formatRecipientDisplayName(ev.recipient);
        if (ev.type === 'sent') {
          clearCountdown();
          broadcastBar.set(ev.index, `sent ${labelRecip}`);
        } else if (ev.type === 'skipped') {
          clearCountdown();
          broadcastBar.skip(ev.reason || 'skipped', 1);
          broadcastBar.set(ev.index, `skip ${labelRecip}`);
        } else if (ev.type === 'failed') {
          clearCountdown();
          broadcastBar.fail(ev.reason || 'error', 1);
          broadcastBar.set(ev.index, `fail ${labelRecip}`);
        } else if (ev.type === 'flood_wait') {
          startCountdown(`FloodWait on ${labelRecip}`, ev.waitSeconds || 5);
        } else if (ev.type === 'peer_flood') {
          clearCountdown();
          broadcastBar.abort(`PEER_FLOOD on ${labelRecip}`);
          writeLog(
            globalOpts,
            'error',
            `[${ev.index}/${ev.total}] PEER_FLOOD circuit-breaker triggered on ${labelRecip} (${ev.reason}).`
          );
        } else if (ev.type === 'delay') {
          startCountdown('Pacing cooldown', ev.waitSeconds || 1);
        }
      },
    });
    clearCountdown();
    if (broadcastBar) {
      if (summary.halted_reason === 'completed') {
        (broadcastBar as ReturnType<typeof createItemProgress>).finish(
          `Broadcast #${summary.campaign.id}: ${summary.campaign.sent_count} sent, ${summary.campaign.skipped_count} skipped, ${summary.campaign.failed_count} failed`
        );
      } else {
        (broadcastBar as ReturnType<typeof createItemProgress>).clear();
      }
    }

    db.flush();

    if (globalOpts.json) {
      emitJson({
        ok: summary.halted_reason !== 'peer_flood' && summary.halted_reason !== 'fatal_auth',
        ...summary,
        resume_command:
          summary.remaining_pending > 0
            ? `mirrorgram broadcast run --resume ${summary.campaign.id}`
            : null,
      });
    } else {
      if (summary.warning) {
        writeLog(globalOpts, 'warn', c.yellow(summary.warning));
      }
      if (interruptedBySignal || summary.halted_reason === 'interrupted') {
        writeLog(globalOpts, 'warn', `Broadcast #${summary.campaign.id} paused cleanly on interrupt.`);
      } else if (summary.halted_reason === 'completed') {
        writeLog(
          globalOpts,
          'success',
          `Campaign #${summary.campaign.id} completed: ${summary.campaign.sent_count} sent, ${summary.campaign.skipped_count} skipped, ${summary.campaign.failed_count} failed.`
        );
      } else {
        writeLog(
          globalOpts,
          'info',
          `Campaign #${summary.campaign.id} status=${summary.campaign.status}: ${summary.sent_this_run} sent this run (${summary.remaining_pending} pending).`
        );
      }
      if (summary.remaining_pending > 0) {
        writeLog(
          globalOpts,
          'info',
          `Resume remaining recipients anytime with: ${c.cyan(`mirrorgram broadcast run --resume ${summary.campaign.id}`)}`
        );
      }
    }

    if (summary.halted_reason === 'peer_flood' || summary.halted_reason === 'fatal_auth') {
      if (!globalOpts.json) {
        throw new CliExitError(summary.warning || 'Broadcast halted.', 1);
      }
      process.exitCode = 1;
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await client.disconnect().catch(() => {});
  }
}

export function registerBroadcastRunCommand(broadcastCmd: Command): void {
  const runCmd = broadcastCmd
    .command('run')
    .description('Run or resume a paced, spintax-enabled DM broadcast campaign');

  attachBroadcastOptions(runCmd).action(executeBroadcastRunAction);
}
