import * as p from '@clack/prompts';
import { Api, type TelegramClient } from 'telegram';
import type { AccountRecord } from '../../server/db.ts';
import { normalizePhoneNumber } from '../../server/paths.ts';
import {
  accountDisplayName,
  telegramErrorMessage,
  toBigIntArg,
} from '../../server/telegramClient.ts';
import {
  formatRecipientDisplayName,
  selectActiveAccountRecord,
  type RawTelegramUserLike,
  type RecipientProfile,
} from './broadcaster.ts';
import { db } from './db.ts';
import { CliCancelledError, CliExitError } from './output.ts';
import { MissingPrerequisiteError } from './prerequisites.ts';
import { parseChannelInput, resolveChannelTarget } from './resolver.ts';

export type DialogCategory = 'dm' | 'group' | 'channel' | 'bot';
export type PeerHistoryKind = 'user_or_chat' | 'channel';

export interface NormalizedDialogItem {
  id: string;
  title: string;
  username: string | null;
  type: DialogCategory;
  peerKind: PeerHistoryKind;
  unreadCount: number;
  muted: boolean;
  muteUntil: number;
  isDeleted: boolean;
  isBot: boolean;
  isSelf: boolean;
  isContact: boolean;
  isMutualContact: boolean;
  topMessageId: number;
  lastMessageDateSec: number;
  lastMessageText: string;
  folderId: number;
  isArchived: boolean;
  entity: unknown;
  inputEntity: Api.TypeEntityLike;
}

export interface RawDialogLike {
  id?: unknown;
  name?: string;
  title?: string;
  unreadCount?: number;
  folderId?: number;
  archived?: boolean;
  isUser?: boolean;
  isGroup?: boolean;
  isChannel?: boolean;
  entity?: {
    className?: string;
    id?: unknown;
    title?: string;
    firstName?: string | null;
    lastName?: string | null;
    username?: string | null;
    phone?: string | null;
    bot?: boolean;
    deleted?: boolean;
    self?: boolean;
    contact?: boolean;
    mutualContact?: boolean;
    megagroup?: boolean;
    broadcast?: boolean;
    accessHash?: unknown;
  } | null;
  inputEntity?: Api.TypeEntityLike;
  dialog?: {
    topMessage?: number;
    folderId?: number;
    notifySettings?: {
      silent?: boolean;
      muteUntil?: number;
    };
  };
  message?: {
    id?: number;
    date?: number;
    message?: string;
    text?: string;
  };
}

/**
 * Resolves an active Telegram account from tele_manager.db, prompting interactively if needed.
 */
export async function resolveCliActiveAccount(
  accountQuery: string | undefined,
  interactive: boolean,
  promptLabel = 'Select a Telegram account:',
  options: { multiAccountError?: string } = {}
): Promise<AccountRecord> {
  const accounts = db
    .listAccountsRaw()
    .filter((a) => !a.decryption_error && Boolean(a.session_string && a.session_string.trim()));

  if (accounts.length === 0) {
    throw new MissingPrerequisiteError('telegram_account', {
      message: 'No active Telegram accounts found. Run `mirrorgram auth login` first.',
      actionLabel: 'access Telegram',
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
      options.multiAccountError ||
        'Multiple Telegram accounts connected. Specify `--account <phone|@username>` in non-interactive mode.',
      2
    );
  }

  const chosen = await p.select({
    message: promptLabel,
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

/**
 * Parses human durations such as `30d`, `7d`, `12h`, `45m`, `90s`, `+2h`, `+1d`, `1.5h`
 * into positive seconds.
 */
export function parseDurationSeconds(raw: string, label = 'duration'): number {
  const trimmed = String(raw || '').trim();
  const match = trimmed.match(/^\+?(\d+(?:\.\d+)?)\s*([smhdw])$/i);
  if (!match) {
    throw new CliExitError(
      `Invalid ${label}: "${raw}". Expected formats like 30m, 2h, 7d, +1d, or 90s.`,
      2
    );
  }
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = {
    s: 1,
    m: 60,
    h: 3600,
    d: 86400,
    w: 7 * 86400,
  };
  const seconds = Math.round(amount * (multipliers[unit] || 0));
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new CliExitError(`Invalid ${label}: "${raw}" must resolve to a positive duration.`, 2);
  }
  return seconds;
}

/**
 * Parses relative (`+30m`, `+2h`, `+1d`, `90m`) or absolute (`2026-12-18 09:00`, `2026-12-18T09:00`)
 * future timestamps and rejects past timestamps cleanly.
 */
export function parseFutureDateTime(
  raw: string,
  nowMs: number = Date.now(),
  label = '--at'
): Date {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new CliExitError(`${label} is required (e.g. "+30m", "+2h", or "2026-12-18 09:00").`, 2);
  }

  if (/^\+?\d+(?:\.\d+)?\s*[smhdw]$/i.test(trimmed)) {
    const secs = parseDurationSeconds(trimmed, label);
    return new Date(nowMs + secs * 1000);
  }

  let normalized = trimmed;
  // Normalize "YYYY-MM-DD HH:mm" or "YYYY-MM-DD HH:mm:ss" into ISO-like local string
  if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(:\d{2})?$/.test(normalized)) {
    normalized = normalized.replace(/\s+/, 'T');
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    normalized = `${normalized}T00:00:00`;
  }

  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    throw new CliExitError(
      `Invalid ${label} timestamp: "${raw}". Use relative offsets (+30m, +2h, +1d) or "YYYY-MM-DD HH:mm".`,
      2
    );
  }

  if (parsed.getTime() <= nowMs) {
    throw new CliExitError(
      `Invalid ${label}: "${raw}" is in the past (${parsed.toLocaleString()}). Specify a future time.`,
      2
    );
  }

  return parsed;
}

/**
 * Parses `--before <YYYY-MM-DD>` or ISO datetime for `clean my-messages`.
 */
export function parseBeforeDate(raw: string): Date {
  const trimmed = String(raw || '').trim();
  const ymd = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    const d = new Date(year, month - 1, day, 0, 0, 0, 0);
    if (
      d.getFullYear() !== year ||
      d.getMonth() !== month - 1 ||
      d.getDate() !== day
    ) {
      throw new CliExitError(`Invalid --before date: "${raw}". Expected YYYY-MM-DD.`, 2);
    }
    return d;
  }

  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(:\d{2})?$/.test(trimmed)
    ? trimmed.replace(/\s+/, 'T')
    : trimmed;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    throw new CliExitError(`Invalid --before date: "${raw}". Expected YYYY-MM-DD.`, 2);
  }
  return parsed;
}

/**
 * Determines whether an entity requires `channels.*` or `messages.*` MTProto calls.
 * Note: Supergroups (`Channel` with `megagroup: true`) require `channels.*` methods,
 * whereas users and legacy basic `Chat` groups require `messages.*` methods.
 */
export function isChannelOrSupergroupEntity(entity: unknown): boolean {
  if (!entity || typeof entity !== 'object') return false;
  const e = entity as {
    className?: string;
    megagroup?: boolean;
    broadcast?: boolean;
  };
  return (
    e.className === 'Channel' ||
    e.className === 'ChannelForbidden' ||
    Boolean(e.megagroup) ||
    Boolean(e.broadcast)
  );
}

export function selectReadHistoryMethod(
  entity: unknown
): 'channels.readHistory' | 'messages.readHistory' {
  return isChannelOrSupergroupEntity(entity) ? 'channels.readHistory' : 'messages.readHistory';
}

export function selectDeleteMessagesMethod(
  entity: unknown
): 'channels.deleteMessages' | 'messages.deleteMessages' {
  return isChannelOrSupergroupEntity(entity) ? 'channels.deleteMessages' : 'messages.deleteMessages';
}

export function isDialogMuted(
  notifySettings: { silent?: boolean; muteUntil?: number } | undefined,
  nowSec: number = Math.floor(Date.now() / 1000)
): boolean {
  if (!notifySettings) return false;
  if (notifySettings.silent) return true;
  const until = Number(notifySettings.muteUntil || 0);
  return until > nowSec;
}

/**
 * Normalizes a GramJS Dialog object into structured metadata for `inbox` and `clean` commands.
 */
export function normalizeDialogItem(
  dialog: RawDialogLike,
  nowSec: number = Math.floor(Date.now() / 1000)
): NormalizedDialogItem | null {
  if (!dialog) return null;
  const entity = dialog.entity || null;
  const className = entity?.className || '';
  const isChannelEntity =
    className === 'Channel' ||
    className === 'ChannelForbidden' ||
    Boolean(dialog.isChannel && !dialog.isGroup);

  let type: DialogCategory = 'dm';
  if (className === 'Channel' || className === 'ChannelForbidden') {
    type = entity?.megagroup ? 'group' : 'channel';
  } else if (className === 'Chat' || className === 'ChatForbidden' || dialog.isGroup) {
    type = 'group';
  } else if (dialog.isChannel) {
    type = 'channel';
  } else if (entity?.bot) {
    type = 'bot';
  } else {
    type = 'dm';
  }

  const peerKind: PeerHistoryKind = isChannelEntity ? 'channel' : 'user_or_chat';
  const rawId =
    dialog.id !== undefined && dialog.id !== null
      ? String(dialog.id)
      : entity?.id !== undefined && entity?.id !== null
        ? String(entity.id)
        : '';

  if (!rawId) return null;

  const userFullName = [entity?.firstName, entity?.lastName].filter(Boolean).join(' ').trim();
  const title =
    (entity?.deleted ? `Deleted Account (${entity?.id ?? rawId})` : '') ||
    (entity?.title || '').trim() ||
    userFullName ||
    (dialog.title || dialog.name || '').trim() ||
    (entity?.username ? `@${entity.username}` : '') ||
    `Chat ${rawId}`;

  const muteUntil = Number(dialog.dialog?.notifySettings?.muteUntil || 0);
  const muted = isDialogMuted(dialog.dialog?.notifySettings, nowSec);
  const rawFolderId = Number(dialog.folderId ?? dialog.dialog?.folderId ?? (dialog.archived ? 1 : 0));
  const folderId = Number.isFinite(rawFolderId) && rawFolderId > 0 ? Math.trunc(rawFolderId) : 0;
  const isArchived = Boolean(dialog.archived || folderId === 1);
  const msgText = String(dialog.message?.message ?? dialog.message?.text ?? '').trim();

  return {
    id: rawId,
    title,
    username: entity?.username ? String(entity.username).replace(/^@+/, '') : null,
    type,
    peerKind,
    unreadCount: Math.max(0, Number(dialog.unreadCount || 0)),
    muted,
    muteUntil,
    isDeleted: Boolean(entity?.deleted),
    isBot: Boolean(entity?.bot),
    isSelf: Boolean(entity?.self),
    isContact: Boolean(entity?.contact),
    isMutualContact: Boolean(entity?.mutualContact),
    topMessageId: Math.max(0, Number(dialog.dialog?.topMessage || dialog.message?.id || 0)),
    lastMessageDateSec: Math.max(0, Number(dialog.message?.date || 0)),
    lastMessageText: msgText,
    folderId,
    isArchived,
    entity,
    inputEntity: (dialog.inputEntity || entity || rawId) as Api.TypeEntityLike,
  };
}

export function truncatePreview(text: string, maxLen = 56): string {
  const singleLine = String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!singleLine) return '[media / empty]';
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * Resolves a flexible `-c <chat>` or `-t <target>` reference to a connected GramJS entity/peer.
 * Supports: `me`, saved channels via fuzzy `resolveChannelTarget()`, `@username`, `t.me/...`, numeric IDs,
 * and fuzzy matching across recent live dialogs (DMs, groups, channels).
 */
export async function resolveTelegramChatPeer(
  client: TelegramClient,
  targetInput: string
): Promise<{
  inputPeer: Api.TypeEntityLike;
  entity: unknown;
  displayLabel: string;
  peerKind: PeerHistoryKind;
  isMe: boolean;
}> {
  const trimmed = String(targetInput || '').trim();
  if (!trimmed) {
    throw new CliExitError('Target chat is required.', 2);
  }

  if (trimmed.toLowerCase() === 'me' || trimmed.toLowerCase() === 'saved') {
    const me = await client.getMe();
    const inputPeer = await client.getInputEntity('me');
    return {
      inputPeer,
      entity: me,
      displayLabel: 'Saved Messages (me)',
      peerKind: 'user_or_chat',
      isMe: true,
    };
  }

  // 1. Check saved channels in tele_manager.db using fuzzy resolveChannelTarget()
  const savedMatch = resolveChannelTarget(trimmed);
  if (savedMatch.matched) {
    const ch = savedMatch.channel;
    const candidates: Array<Api.TypeEntityLike> = [];
    if (ch.username) candidates.push(`@${ch.username.replace(/^@+/, '')}`);
    candidates.push(toBigIntArg(ch.channel_id));
    for (const cand of candidates) {
      try {
        const entity = await client.getEntity(cand);
        const inputPeer = await client.getInputEntity(entity);
        return {
          inputPeer,
          entity,
          displayLabel: ch.title || formatEntityLabel(entity, String(ch.channel_id)),
          peerKind: isChannelOrSupergroupEntity(entity) ? 'channel' : 'user_or_chat',
          isMe: false,
        };
      } catch {
        // try next locator
      }
    }
  }

  // 2. Try parsing as numeric ID, t.me link, or @username directly
  const parsed = parseChannelInput(trimmed);
  if (parsed.kind === 'id') {
    try {
      const entity = await client.getEntity(toBigIntArg(parsed.markedId));
      const inputPeer = await client.getInputEntity(entity);
      return {
        inputPeer,
        entity,
        displayLabel: formatEntityLabel(entity, trimmed),
        peerKind: isChannelOrSupergroupEntity(entity) ? 'channel' : 'user_or_chat',
        isMe: false,
      };
    } catch {
      // fall through to raw numeric / dialog scan
    }
  }

  if (/^-?\d+$/.test(trimmed)) {
    try {
      const entity = await client.getEntity(toBigIntArg(trimmed));
      const inputPeer = await client.getInputEntity(entity);
      return {
        inputPeer,
        entity,
        displayLabel: formatEntityLabel(entity, trimmed),
        peerKind: isChannelOrSupergroupEntity(entity) ? 'channel' : 'user_or_chat',
        isMe: false,
      };
    } catch {
      // fall through to dialog scan
    }
  }

  if (parsed.kind === 'username') {
    const entity = await client.getEntity(parsed.username);
    const inputPeer = await client.getInputEntity(entity);
    return {
      inputPeer,
      entity,
      displayLabel: formatEntityLabel(entity, parsed.username),
      peerKind: isChannelOrSupergroupEntity(entity) ? 'channel' : 'user_or_chat',
      isMe: false,
    };
  }

  // 3. Direct getEntity for phones/other slugs, then fallback to fuzzy live dialogs scan
  try {
    const directQuery =
      trimmed.startsWith('+') || /^\d[\d\s-]{6,}$/.test(trimmed)
        ? normalizePhoneNumber(trimmed)
        : trimmed;
    const entity = await client.getEntity(directQuery);
    const inputPeer = await client.getInputEntity(entity);
    return {
      inputPeer,
      entity,
      displayLabel: formatEntityLabel(entity, trimmed),
      peerKind: isChannelOrSupergroupEntity(entity) ? 'channel' : 'user_or_chat',
      isMe: false,
    };
  } catch {
    // fallback to live dialog title search
  }

  const rawDialogs = (await client.getDialogs({ limit: 300 })) as unknown as RawDialogLike[];
  const lower = trimmed.toLowerCase();
  const normalizedDialogs = rawDialogs
    .map((d) => normalizeDialogItem(d))
    .filter((d): d is NormalizedDialogItem => d !== null);

  const exact = normalizedDialogs.find(
    (d) =>
      d.id === trimmed ||
      d.title.toLowerCase() === lower ||
      (d.username && d.username.toLowerCase() === lower.replace(/^@+/, ''))
  );
  const partial =
    exact ||
    normalizedDialogs.find((d) => d.title.toLowerCase().includes(lower));

  if (!partial) {
    throw new CliExitError(
      `Could not resolve Telegram chat "${targetInput}". Pass a saved channel title, -100... ID, @username, or "me".`,
      1
    );
  }

  const inputPeer = await client.getInputEntity(partial.inputEntity);
  return {
    inputPeer,
    entity: partial.entity,
    displayLabel: partial.title,
    peerKind: partial.peerKind,
    isMe: partial.isSelf,
  };
}

export function formatEntityLabel(entity: unknown, fallback = 'Chat'): string {
  if (!entity || typeof entity !== 'object') return fallback;
  const e = entity as {
    title?: string;
    firstName?: string | null;
    lastName?: string | null;
    username?: string | null;
  };
  if (e.title && e.title.trim()) return e.title.trim();
  const full = [e.firstName, e.lastName].filter(Boolean).join(' ').trim();
  if (full && e.username) return `${full} (@${e.username})`;
  if (full) return full;
  if (e.username) return `@${e.username}`;
  return fallback;
}

// ---------------- CLEAN FILTERS ----------------

export interface CleanableMessageLike {
  id: number;
  className?: string;
  out?: boolean;
  senderId?: unknown;
  date?: number;
  message?: string;
  text?: string;
  action?: unknown;
}

export function isServiceActionMessage(msg: CleanableMessageLike | null | undefined): boolean {
  if (!msg) return false;
  return msg.className === 'MessageService' || (msg.action !== undefined && msg.action !== null);
}

export function isMessageAuthoredBySelf(
  msg: CleanableMessageLike | null | undefined,
  selfId?: string | null
): boolean {
  if (!msg) return false;
  if (msg.out === true) return true;
  if (selfId && msg.senderId !== undefined && msg.senderId !== null) {
    return String(msg.senderId) === String(selfId);
  }
  return false;
}

export function matchesMyMessageCleanFilter(
  msg: CleanableMessageLike,
  selfId: string | null | undefined,
  options: { beforeMs?: number; matchRegex?: RegExp } = {}
): boolean {
  if (isServiceActionMessage(msg)) return false;
  if (!isMessageAuthoredBySelf(msg, selfId)) return false;

  if (options.beforeMs !== undefined) {
    const msgDateMs = Number(msg.date || 0) * 1000;
    if (msgDateMs <= 0 || msgDateMs >= options.beforeMs) {
      return false;
    }
  }

  if (options.matchRegex) {
    const content = String(msg.message ?? msg.text ?? '');
    options.matchRegex.lastIndex = 0;
    if (!options.matchRegex.test(content)) {
      return false;
    }
  }

  return true;
}

export function isDeletedAccountDialog(dialog: RawDialogLike | NormalizedDialogItem | null | undefined): boolean {
  if (!dialog) return false;
  if ('isDeleted' in dialog && typeof dialog.isDeleted === 'boolean') {
    return dialog.isDeleted;
  }
  const raw = dialog as RawDialogLike;
  return raw.entity?.className === 'User' && Boolean(raw.entity.deleted);
}

// ---------------- SCHEDULE ERROR FORMATTING ----------------

export function formatTelegramScheduleError(err: unknown): string {
  const raw = telegramErrorMessage(err);
  const upper = raw.toUpperCase();

  if (upper.includes('SCHEDULE_DATE_TOO_LATE')) {
    return 'Scheduled time is too far in the future (Telegram limits scheduled messages to 365 days ahead).';
  }
  if (upper.includes('SCHEDULE_DATE_INVALID')) {
    return 'Telegram rejected the scheduled timestamp (it must be in the future and within 365 days).';
  }
  if (upper.includes('SCHEDULE_TOO_MUCH')) {
    return 'This chat already has the maximum of 100 pending scheduled messages.';
  }
  if (upper.includes('SCHEDULE_STATUS_PRIVATE')) {
    return 'Cannot schedule "when online" because this recipient hides their online status.';
  }
  if (upper.includes('SCHEDULE_BOT_NOT_ALLOWED')) {
    return 'Telegram does not allow scheduled messages in chats with bots.';
  }
  if (upper.includes('CHAT_WRITE_FORBIDDEN') || upper.includes('CHAT_SEND_PLAIN_FORBIDDEN')) {
    return 'This account does not have permission to send scheduled messages in the target chat.';
  }
  return raw;
}

// ---------------- AWAY AUTO-RESPONDER GUARDS ----------------

export interface AwayUserLike extends RawTelegramUserLike {
  contact?: boolean;
}

export interface AwayGuardInput {
  isPrivate: boolean;
  isChannel?: boolean;
  isGroup?: boolean;
  out?: boolean;
  sender: AwayUserLike | null;
  excludeSet?: Set<string>;
  contactsOnly?: boolean;
  mutualOnly?: boolean;
  cooldownHours: number;
  existingCooldown?: { last_replied_at: string } | null;
  nowMs?: number;
}

export interface AwayGuardDecision {
  shouldReply: boolean;
  reason:
    | 'eligible'
    | 'outgoing_message'
    | 'non_private_chat'
    | 'missing_sender'
    | 'bot_account'
    | 'deleted_account'
    | 'self_message'
    | 'telegram_service_account'
    | 'excluded_user'
    | 'non_contact'
    | 'non_mutual_contact'
    | 'within_cooldown';
  recipient?: RecipientProfile;
  nextEligibleAt?: string;
}

export function isWithinAwayCooldown(
  lastRepliedAtIso: string | null | undefined,
  cooldownHours: number,
  nowMs: number = Date.now()
): boolean {
  if (!lastRepliedAtIso) return false;
  const lastMs = Date.parse(lastRepliedAtIso);
  if (Number.isNaN(lastMs)) return false;
  const windowMs = Math.max(0, cooldownHours) * 3600_000;
  return nowMs - lastMs < windowMs;
}

export function buildAwayExcludeSet(rawEntries: string[]): Set<string> {
  const set = new Set<string>();
  for (const item of rawEntries) {
    const trimmed = String(item || '').trim();
    if (!trimmed) continue;
    set.add(trimmed.toLowerCase());
    set.add(trimmed.replace(/^@+/, '').toLowerCase());
    const phone = normalizePhoneNumber(trimmed);
    if (phone) set.add(phone);
  }
  return set;
}

export function evaluateAwayIncomingEvent(input: AwayGuardInput): AwayGuardDecision {
  if (input.out) {
    return { shouldReply: false, reason: 'outgoing_message' };
  }
  if (!input.isPrivate || input.isChannel || input.isGroup) {
    return { shouldReply: false, reason: 'non_private_chat' };
  }

  const s = input.sender;
  if (!s || (s.className && s.className !== 'User')) {
    return { shouldReply: false, reason: 'missing_sender' };
  }
  if (s.bot) {
    return { shouldReply: false, reason: 'bot_account' };
  }
  if (s.deleted) {
    return { shouldReply: false, reason: 'deleted_account' };
  }
  if (s.self) {
    return { shouldReply: false, reason: 'self_message' };
  }

  const uid = s.id !== undefined && s.id !== null ? String(s.id).trim() : '';
  if (!uid || uid === '777000' || uid.startsWith('-')) {
    return { shouldReply: false, reason: 'telegram_service_account' };
  }

  const cleanUsername = s.username ? String(s.username).replace(/^@+/, '') : null;
  const cleanPhone = s.phone ? normalizePhoneNumber(String(s.phone)) : null;

  if (input.excludeSet && input.excludeSet.size > 0) {
    if (
      input.excludeSet.has(uid.toLowerCase()) ||
      (cleanUsername && input.excludeSet.has(cleanUsername.toLowerCase())) ||
      (cleanPhone && input.excludeSet.has(cleanPhone))
    ) {
      return { shouldReply: false, reason: 'excluded_user' };
    }
  }

  if (input.contactsOnly && !(s.contact || s.mutualContact)) {
    return { shouldReply: false, reason: 'non_contact' };
  }
  if (input.mutualOnly && !s.mutualContact) {
    return { shouldReply: false, reason: 'non_mutual_contact' };
  }

  const nowMs = input.nowMs ?? Date.now();
  if (
    input.existingCooldown &&
    isWithinAwayCooldown(input.existingCooldown.last_replied_at, input.cooldownHours, nowMs)
  ) {
    const lastMs = Date.parse(input.existingCooldown.last_replied_at);
    return {
      shouldReply: false,
      reason: 'within_cooldown',
      nextEligibleAt: new Date(lastMs + input.cooldownHours * 3600_000).toISOString(),
    };
  }

  const recipient: RecipientProfile = {
    user_id: uid,
    username: cleanUsername,
    first_name: s.firstName ? String(s.firstName).trim() : null,
    last_name: s.lastName ? String(s.lastName).trim() : null,
    phone: cleanPhone,
    is_mutual: Boolean(s.mutualContact),
  };
  recipient.display_name = formatRecipientDisplayName(recipient);

  return {
    shouldReply: true,
    reason: 'eligible',
    recipient,
  };
}
