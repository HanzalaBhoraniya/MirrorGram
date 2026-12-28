import { type TelegramClient } from 'telegram';
import { db } from './db.ts';
import type { BroadcastCampaignDTO, BroadcastRecipientDTO } from '../types.ts';
import {
  accountDisplayName,
  createTelegramClient,
  ensureConnected,
  extractFloodSeconds,
  isFatalTelegramError,
  telegramErrorMessage,
  toBigIntArg,
} from '../../server/telegramClient.ts';
import { normalizePhoneNumber } from '../../server/paths.ts';
import type { AccountRecord } from '../../server/db.ts';

export interface RecipientProfile {
  user_id: string;
  username?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  phone?: string | null;
  is_mutual?: boolean;
  display_name?: string | null;
}

export interface DialogFilterOptions {
  mutualOnly?: boolean;
}

export interface RawTelegramUserLike {
  className?: string;
  id?: string | number | bigint | { toString(): string };
  username?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  phone?: string | null;
  bot?: boolean;
  deleted?: boolean;
  self?: boolean;
  mutualContact?: boolean;
}

export interface RawTelegramDialogLike {
  isChannel?: boolean;
  isGroup?: boolean;
  isUser?: boolean;
  entity?: RawTelegramUserLike | null;
}

/**
 * Formats a friendly display label for a recipient profile.
 */
export function formatRecipientDisplayName(r: RecipientProfile): string {
  const full = [r.first_name?.trim(), r.last_name?.trim()].filter(Boolean).join(' ');
  const uname = r.username ? `@${String(r.username).replace(/^@+/, '')}` : '';
  if (full && uname) return `${full} (${uname})`;
  if (full) return full;
  if (uname) return uname;
  if (r.display_name && r.display_name.trim()) return r.display_name.trim();
  return `User ${r.user_id}`;
}

/**
 * Expands nested or flat `{Option A|Option B|Option C}` spintax blocks.
 * Single-brace variable placeholders such as `{first_name}` (which contain no `|`)
 * are preserved untouched for subsequent personalization substitution.
 */
export function expandSpintax(template: string, rng: () => number = Math.random): string {
  let result = String(template || '');
  const innerSpintaxRe = /\{([^{}]*\|[^{}]*)\}/;
  let guard = 0;
  while (guard < 200) {
    const match = innerSpintaxRe.exec(result);
    if (!match) break;
    const options = match[1].split('|');
    const rawIdx = Math.floor(Math.max(0, Math.min(0.999999999, rng())) * options.length);
    const chosen = options[rawIdx] ?? options[0] ?? '';
    result =
      result.slice(0, match.index) +
      chosen +
      result.slice(match.index + match[0].length);
    guard++;
  }
  return result;
}

/**
 * Expands spintax and substitutes `{first_name}`, `{last_name}`, `{full_name}`, and `{username}`.
 */
export function renderPersonalizedMessage(
  template: string,
  recipient: RecipientProfile,
  rng: () => number = Math.random
): string {
  const expanded = expandSpintax(template, rng);

  const rawFirst = (recipient.first_name || '').trim();
  const rawLast = (recipient.last_name || '').trim();
  const firstName = rawFirst || 'there';
  const lastName = rawLast;
  const fullName =
    [rawFirst, rawLast].filter(Boolean).join(' ') ||
    (recipient.display_name || '').trim() ||
    firstName;
  const cleanHandle = (recipient.username || '').trim().replace(/^@+/, '');

  let rendered = expanded;
  // Handle explicit `@{username}` so it never doubles `@@` when username exists
  rendered = rendered.replace(/@\{username\}/gi, () => (cleanHandle ? `@${cleanHandle}` : firstName));
  rendered = rendered.replace(/\{username\}/gi, () => (cleanHandle ? `@${cleanHandle}` : firstName));
  rendered = rendered.replace(/\{first_name\}/gi, () => firstName);
  rendered = rendered.replace(/\{last_name\}/gi, () => lastName);
  rendered = rendered.replace(/\{full_name\}/gi, () => fullName);

  // Clean up accidental double spaces left when `{last_name}` is empty
  return rendered.replace(/[ \t]{2,}/g, ' ').replace(/ +([,.!?])/g, '$1').trim();
}

/**
 * Pure filter converting raw Telegram dialog/user objects into deduplicated private DM recipients.
 * Excludes channels, groups, bots, deleted accounts, self, and Telegram service account (777000).
 */
export function filterPrivateUserDialogs(
  dialogs: RawTelegramDialogLike[],
  options: DialogFilterOptions = {}
): RecipientProfile[] {
  const out: RecipientProfile[] = [];
  const seen = new Set<string>();

  for (const dialog of dialogs) {
    if (!dialog || dialog.isChannel || dialog.isGroup) continue;
    const entity = dialog.entity;
    if (!entity || (entity.className && entity.className !== 'User')) continue;
    if (entity.bot || entity.deleted || entity.self) continue;
    const uid = entity.id !== undefined && entity.id !== null ? String(entity.id).trim() : '';
    if (!uid || uid === '777000' || uid.startsWith('-')) continue;
    if (options.mutualOnly && !entity.mutualContact) continue;
    if (seen.has(uid)) continue;
    seen.add(uid);

    const profile: RecipientProfile = {
      user_id: uid,
      username: entity.username ? String(entity.username).replace(/^@+/, '') : null,
      first_name: entity.firstName ? String(entity.firstName).trim() : null,
      last_name: entity.lastName ? String(entity.lastName).trim() : null,
      phone: entity.phone ? normalizePhoneNumber(String(entity.phone)) : null,
      is_mutual: Boolean(entity.mutualContact),
    };
    profile.display_name = formatRecipientDisplayName(profile);
    out.push(profile);
  }

  return out;
}

/**
 * Deduplicates an arbitrary list of recipients by `user_id`, preserving first order
 * and merging missing profile metadata.
 */
export function deduplicateRecipients(recipients: RecipientProfile[]): RecipientProfile[] {
  const map = new Map<string, RecipientProfile>();
  for (const r of recipients) {
    const uid = String(r.user_id || '').trim();
    if (!uid) continue;
    const prev = map.get(uid);
    if (!prev) {
      map.set(uid, {
        ...r,
        user_id: uid,
        display_name: r.display_name || formatRecipientDisplayName(r),
      });
    } else {
      const merged: RecipientProfile = {
        user_id: uid,
        username: prev.username || r.username || null,
        first_name: prev.first_name || r.first_name || null,
        last_name: prev.last_name || r.last_name || null,
        phone: prev.phone || r.phone || null,
        is_mutual: Boolean(prev.is_mutual || r.is_mutual),
        display_name: prev.display_name || r.display_name || null,
      };
      merged.display_name = merged.display_name || formatRecipientDisplayName(merged);
      map.set(uid, merged);
    }
  }
  return Array.from(map.values());
}

/**
 * Picks an active AccountRecord from tele_manager.db by query (phone, masked phone, @username,
 * telegram_user_id, first_name, or unique full display name like "Hanzala Bhoraniya").
 * Returns null if no match or if a display-name match is genuinely ambiguous.
 */
export function selectActiveAccountRecord(query?: string): AccountRecord | null {
  const accounts = db
    .listAccountsRaw()
    .filter((a) => !a.decryption_error && Boolean(a.session_string && a.session_string.trim()));

  if (accounts.length === 0) return null;
  if (!query || !query.trim()) {
    return accounts[0];
  }

  const trimmed = query.trim();
  const normalizedPhone = normalizePhoneNumber(trimmed);
  const lower = trimmed.toLowerCase().replace(/^@+/, '');
  const collapsed = lower.replace(/\s+/g, ' ');

  const byPhone = accounts.find((a) => a.phone === normalizedPhone || a.phone === trimmed);
  if (byPhone) return byPhone;

  const byUsername = accounts.find(
    (a) => (a.username || '').replace(/^@+/, '').toLowerCase() === lower
  );
  if (byUsername) return byUsername;

  const byUserId = accounts.find(
    (a) =>
      a.telegram_user_id !== undefined &&
      a.telegram_user_id !== null &&
      String(a.telegram_user_id).trim() === trimmed
  );
  if (byUserId) return byUserId;

  const fullNameMatches = accounts.filter((a) => {
    const first = (a.first_name || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const session = (a.session_name || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const display = accountDisplayName(a).trim().toLowerCase().replace(/\s+/g, ' ');
    return (
      (first.length > 0 && first === collapsed) ||
      (session.length > 0 && session === collapsed) ||
      (display.length > 0 && display === collapsed)
    );
  });
  if (fullNameMatches.length === 1) return fullNameMatches[0];
  if (fullNameMatches.length > 1) return null;

  const firstTokenMatches = accounts.filter((a) => {
    const first = (a.first_name || '').trim().toLowerCase().replace(/\s+/g, ' ');
    return first.length > 0 && first.split(' ')[0] === collapsed;
  });
  if (firstTokenMatches.length === 1) return firstTokenMatches[0];

  return null;
}

/**
 * Returns a canonical non-ambiguous selector for an account (@username, phone, or numeric ID).
 */
export function resolveCanonicalAccountIdentifier(account: AccountRecord): string {
  const username = (account.username || '').replace(/^@+/, '').trim();
  if (username) return `@${username}`;
  if (account.phone && account.phone.trim()) return account.phone.trim();
  if (account.telegram_user_id !== undefined && account.telegram_user_id !== null) {
    const idStr = String(account.telegram_user_id).trim();
    if (idStr) return idStr;
  }
  return accountDisplayName(account);
}

/**
 * Opens a connected GramJS TelegramClient for a saved account.
 */
export async function connectAccountClient(account: AccountRecord): Promise<{
  client: TelegramClient;
  label: string;
}> {
  const client = createTelegramClient(account);
  await ensureConnected(client);
  return {
    client,
    label: accountDisplayName(account),
  };
}

/**
 * Fetches private DM dialogs from Telegram via `messages.getDialogs` (client.getDialogs).
 */
export async function fetchPrivateDialogsFromTelegram(
  client: TelegramClient,
  options: DialogFilterOptions = {}
): Promise<RecipientProfile[]> {
  const dialogs = (await client.getDialogs({ limit: 500 })) as unknown as RawTelegramDialogLike[];
  return filterPrivateUserDialogs(dialogs, options);
}

/**
 * Converts a GramJS User entity to RecipientProfile, rejecting non-users, bots, and deleted accounts.
 */
export function recipientFromTelegramEntity(entity: unknown): RecipientProfile | null {
  if (!entity || typeof entity !== 'object') return null;
  const u = entity as RawTelegramUserLike;
  if (u.className && u.className !== 'User') return null;
  if (u.bot || u.deleted || u.self) return null;
  const uid = u.id !== undefined && u.id !== null ? String(u.id).trim() : '';
  if (!uid || uid === '777000' || uid.startsWith('-')) return null;
  const profile: RecipientProfile = {
    user_id: uid,
    username: u.username ? String(u.username).replace(/^@+/, '') : null,
    first_name: u.firstName ? String(u.firstName).trim() : null,
    last_name: u.lastName ? String(u.lastName).trim() : null,
    phone: u.phone ? normalizePhoneNumber(String(u.phone)) : null,
    is_mutual: Boolean(u.mutualContact),
  };
  profile.display_name = formatRecipientDisplayName(profile);
  return profile;
}

/**
 * Resolves a list of `@username`, phone number, or numeric Telegram user IDs into RecipientProfile[].
 */
export async function resolveUsersViaTelegram(
  client: TelegramClient,
  queries: string[]
): Promise<{
  resolved: RecipientProfile[];
  failed: Array<{ query: string; reason: string }>;
}> {
  const resolved: RecipientProfile[] = [];
  const failed: Array<{ query: string; reason: string }> = [];

  for (const rawQuery of queries) {
    const q = String(rawQuery || '').trim();
    if (!q) continue;

    let entity: unknown = null;
    try {
      if (/^\d+$/.test(q)) {
        try {
          entity = await client.getEntity(toBigIntArg(q));
        } catch {
          entity = await client.getEntity(Number(q));
        }
      } else {
        const cleaned = q.startsWith('+') || /^\d[\d\s-]{6,}$/.test(q) ? normalizePhoneNumber(q) : q;
        entity = await client.getEntity(cleaned);
      }
    } catch (err) {
      failed.push({ query: q, reason: telegramErrorMessage(err) });
      continue;
    }

    const profile = recipientFromTelegramEntity(entity);
    if (!profile) {
      failed.push({ query: q, reason: 'Target is not an active human Telegram user.' });
      continue;
    }
    resolved.push(profile);
  }

  return {
    resolved: deduplicateRecipients(resolved),
    failed,
  };
}

/**
 * Checks whether the latest DM message with `recipient` was sent by them (`!msg.out`).
 */
export async function checkLatestMessageIsIncoming(
  client: TelegramClient,
  recipient: RecipientProfile
): Promise<boolean> {
  try {
    const target = recipient.username
      ? `@${recipient.username.replace(/^@+/, '')}`
      : toBigIntArg(recipient.user_id);
    const msgs = await client.getMessages(target, { limit: 1 });
    if (!msgs || msgs.length === 0) return false;
    const latest = msgs[0] as { out?: boolean };
    return latest.out === false;
  } catch {
    return false;
  }
}

export type BroadcastErrorClassification =
  | { kind: 'peer_flood'; reason: string; seconds?: number }
  | { kind: 'flood_wait'; reason: string; seconds: number }
  | { kind: 'skip'; reason: string }
  | { kind: 'fatal_auth'; reason: string }
  | { kind: 'failed'; reason: string };

/**
 * Classifies Telegram send errors according to MirrorGram broadcast safety guardrails:
 * - `PEER_FLOOD` or `FloodWaitError > 120s` => immediate campaign halt (`paused_peer_flood`)
 * - `FloodWaitError <= 120s` => timed wait + 5s buffer
 * - `USER_PRIVACY_RESTRICTED` / `INPUT_USER_DEACTIVATED` => mark recipient `skipped` and continue
 * - Fatal session errors => pause campaign cleanly
 */
export function classifyBroadcastError(err: unknown): BroadcastErrorClassification {
  const msg = telegramErrorMessage(err);
  const upper = msg.toUpperCase();

  if (upper.includes('PEER_FLOOD')) {
    return { kind: 'peer_flood', reason: 'PEER_FLOOD' };
  }

  const floodSec = extractFloodSeconds(err);
  if (floodSec !== null) {
    if (floodSec > 120) {
      return {
        kind: 'peer_flood',
        seconds: floodSec,
        reason: `FLOOD_WAIT_${floodSec}`,
      };
    }
    return {
      kind: 'flood_wait',
      seconds: floodSec,
      reason: `FLOOD_WAIT_${floodSec}`,
    };
  }

  if (upper.includes('USER_PRIVACY_RESTRICTED')) {
    return { kind: 'skip', reason: 'USER_PRIVACY_RESTRICTED' };
  }
  if (upper.includes('INPUT_USER_DEACTIVATED')) {
    return { kind: 'skip', reason: 'INPUT_USER_DEACTIVATED' };
  }

  if (isFatalTelegramError(err)) {
    return { kind: 'fatal_auth', reason: msg || 'AUTH_ERROR' };
  }

  return { kind: 'failed', reason: msg || 'UNKNOWN_ERROR' };
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      resolve(false);
    };
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function computeRandomDelayMs(
  minDelaySec: number,
  maxDelaySec: number,
  rng: () => number = Math.random
): number {
  const min = Math.max(0, minDelaySec);
  const max = Math.max(min, maxDelaySec);
  const val = min + Math.max(0, Math.min(1, rng())) * (max - min);
  return Math.round(val * 1000);
}

export function formatDurationSeconds(totalSeconds: number): string {
  const sec = Math.max(0, Math.round(totalSeconds));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m ${remSec}s` : `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

export interface BroadcastSendParams {
  recipient: RecipientProfile;
  text: string;
  mediaPath?: string | null;
}

export interface BroadcastExecutionOptions {
  campaignId: number;
  minDelaySec: number;
  maxDelaySec: number;
  limit?: number;
  skipReplied?: boolean;
  signal?: AbortSignal;
  rng?: () => number;
  sendMessage: (params: BroadcastSendParams) => Promise<void>;
  checkIncomingReply?: (recipient: RecipientProfile) => Promise<boolean>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<boolean>;
  onEvent?: (event: {
    type: 'sent' | 'skipped' | 'failed' | 'flood_wait' | 'peer_flood' | 'delay';
    index: number;
    total: number;
    recipient: RecipientProfile;
    message?: string;
    waitSeconds?: number;
    reason?: string;
  }) => void;
}

export interface BroadcastExecutionSummary {
  campaign: BroadcastCampaignDTO;
  halted_reason: 'completed' | 'limit_reached' | 'peer_flood' | 'interrupted' | 'fatal_auth';
  processed_this_run: number;
  sent_this_run: number;
  skipped_this_run: number;
  failed_this_run: number;
  remaining_pending: number;
  warning?: string;
}

function recipientFromRow(row: BroadcastRecipientDTO): RecipientProfile {
  return {
    user_id: row.user_id,
    username: row.username,
    first_name: row.first_name,
    last_name: row.last_name,
    display_name: row.display_name,
  };
}

/**
 * Executes (or resumes) a broadcast campaign directly against SQLite state,
 * enforcing pacing delays, `--limit`, `--skip-replied`, privacy skips, and `PEER_FLOOD` circuit-breaking.
 */
export async function runBroadcastCampaign(
  opts: BroadcastExecutionOptions
): Promise<BroadcastExecutionSummary> {
  const campaign = db.getBroadcastCampaign(opts.campaignId);
  if (!campaign) {
    throw new Error(`Broadcast campaign #${opts.campaignId} not found.`);
  }

  db.updateBroadcastCampaignStatus(campaign.id, 'running');

  const pendingRows = db.listBroadcastRecipients(campaign.id, 'pending');
  const rng = opts.rng || Math.random;
  const sleep = opts.sleep || abortableSleep;

  let processedThisRun = 0;
  let sentThisRun = 0;
  let skippedThisRun = 0;
  let failedThisRun = 0;
  let haltedReason: BroadcastExecutionSummary['halted_reason'] = 'completed';
  let warning: string | undefined;

  const targetList =
    typeof opts.limit === 'number' && opts.limit > 0
      ? pendingRows.slice(0, opts.limit)
      : pendingRows;

  for (let i = 0; i < targetList.length; i++) {
    if (opts.signal?.aborted) {
      haltedReason = 'interrupted';
      break;
    }

    const row = targetList[i];
    const profile = recipientFromRow(row);

    // Optional --skip-replied check
    if (opts.skipReplied && opts.checkIncomingReply) {
      const hasIncoming = await opts.checkIncomingReply(profile);
      if (hasIncoming) {
        db.updateBroadcastRecipientStatus(
          campaign.id,
          profile.user_id,
          'skipped',
          'latest_message_incoming'
        );
        processedThisRun++;
        skippedThisRun++;
        opts.onEvent?.({
          type: 'skipped',
          index: i + 1,
          total: targetList.length,
          recipient: profile,
          reason: 'latest_message_incoming',
        });
        continue;
      }
    }

    const text = renderPersonalizedMessage(campaign.message_template, profile, rng);

    let sendSucceeded = false;
    let shouldHalt = false;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (opts.signal?.aborted) {
        haltedReason = 'interrupted';
        shouldHalt = true;
        break;
      }

      try {
        await opts.sendMessage({
          recipient: profile,
          text,
          mediaPath: campaign.media_path,
        });
        sendSucceeded = true;
        break;
      } catch (err) {
        const classified = classifyBroadcastError(err);

        if (classified.kind === 'peer_flood') {
          // Leave current recipient pending so --resume can retry after cooldown, and record reason
          db.updateBroadcastRecipientStatus(
            campaign.id,
            profile.user_id,
            'pending',
            classified.reason
          );
          haltedReason = 'peer_flood';
          warning =
            'Telegram returned PEER_FLOOD (or FloodWait > 120s). Campaign halted immediately to protect your account — check @SpamBot before resuming.';
          opts.onEvent?.({
            type: 'peer_flood',
            index: i + 1,
            total: targetList.length,
            recipient: profile,
            reason: classified.reason,
          });
          shouldHalt = true;
          break;
        }

        if (classified.kind === 'flood_wait' && attempt === 0) {
          const waitSec = classified.seconds + 5;
          opts.onEvent?.({
            type: 'flood_wait',
            index: i + 1,
            total: targetList.length,
            recipient: profile,
            waitSeconds: waitSec,
            reason: classified.reason,
          });
          const completedWait = await sleep(waitSec * 1000, opts.signal);
          if (!completedWait) {
            haltedReason = 'interrupted';
            shouldHalt = true;
            break;
          }
          continue;
        }

        if (classified.kind === 'skip') {
          db.updateBroadcastRecipientStatus(
            campaign.id,
            profile.user_id,
            'skipped',
            classified.reason
          );
          processedThisRun++;
          skippedThisRun++;
          opts.onEvent?.({
            type: 'skipped',
            index: i + 1,
            total: targetList.length,
            recipient: profile,
            reason: classified.reason,
          });
          break;
        }

        if (classified.kind === 'fatal_auth') {
          db.updateBroadcastRecipientStatus(
            campaign.id,
            profile.user_id,
            'pending',
            classified.reason
          );
          haltedReason = 'fatal_auth';
          warning = `Telegram session error (${classified.reason}). Campaign paused safely.`;
          shouldHalt = true;
          break;
        }

        // Regular single-recipient failure (or second consecutive FloodWait)
        db.updateBroadcastRecipientStatus(
          campaign.id,
          profile.user_id,
          'failed',
          classified.reason
        );
        processedThisRun++;
        failedThisRun++;
        opts.onEvent?.({
          type: 'failed',
          index: i + 1,
          total: targetList.length,
          recipient: profile,
          reason: classified.reason,
        });
        break;
      }
    }

    if (sendSucceeded) {
      db.updateBroadcastRecipientStatus(campaign.id, profile.user_id, 'sent', null);
      processedThisRun++;
      sentThisRun++;
      opts.onEvent?.({
        type: 'sent',
        index: i + 1,
        total: targetList.length,
        recipient: profile,
        message: text,
      });
    }

    if (shouldHalt) {
      break;
    }

    // Wait between outgoing sends (skip trailing delay after final recipient)
    const hasMoreInBatch = i + 1 < targetList.length;
    if (hasMoreInBatch && sendSucceeded) {
      const delayMs = computeRandomDelayMs(opts.minDelaySec, opts.maxDelaySec, rng);
      if (delayMs > 0) {
        opts.onEvent?.({
          type: 'delay',
          index: i + 1,
          total: targetList.length,
          recipient: profile,
          waitSeconds: Math.round(delayMs / 1000),
        });
        const ok = await sleep(delayMs, opts.signal);
        if (!ok) {
          haltedReason = 'interrupted';
          break;
        }
      }
    }
  }

  const remainingPending = db.listBroadcastRecipients(campaign.id, 'pending').length;
  if (haltedReason === 'completed' && remainingPending > 0 && typeof opts.limit === 'number' && opts.limit > 0) {
    haltedReason = 'limit_reached';
  }

  const finalStatus =
    haltedReason === 'peer_flood'
      ? 'paused_peer_flood'
      : remainingPending === 0
        ? 'completed'
        : 'paused';

  db.updateBroadcastCampaignStatus(campaign.id, finalStatus);
  const updatedCampaign = db.getBroadcastCampaign(campaign.id)!;

  return {
    campaign: updatedCampaign,
    halted_reason: haltedReason,
    processed_this_run: processedThisRun,
    sent_this_run: sentThisRun,
    skipped_this_run: skippedThisRun,
    failed_this_run: failedThisRun,
    remaining_pending: remainingPending,
    warning,
  };
}
