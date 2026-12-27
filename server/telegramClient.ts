import crypto from 'crypto';
import { createRequire } from 'module';
import { Api, TelegramClient, helpers, password as tlPassword, utils as tlUtils } from 'telegram';
import { Logger, LogLevel } from 'telegram/extensions/Logger.js';
import { StringSession } from 'telegram/sessions/index.js';
import type { RoleDiscoveryResult } from '../src/types.ts';
import {
  type AccountRecord,
  type RawChannelRecord,
  db,
  normalizeChannelId,
  rawChannelIdFromMarked,
} from './db.ts';
import { jobManager } from './jobManager.ts';
import { appendDiagnosticLog, maskPhone, normalizePhoneNumber } from './paths.ts';
import { buildGramJsSession, serializeTelethonCompatibleSession } from './sessionBridge.ts';
import {
  classifyTelegramError,
  extractFloodSeconds,
  isFatalTelegramError,
  isForwardsRestrictedError,
} from './telegramErrors.ts';

export {
  classifyTelegramError,
  extractFloodSeconds,
  isChannelInvalidError,
  isFatalTelegramError,
  isForwardsRestrictedError,
  isTelegramPermissionError,
  telegramErrorMessage,
} from './telegramErrors.ts';

// Guard against GramJS RequestIter's `lastLoad = 0` bug that passes `-Date.now()/1000`
// into `Helpers.sleep` and triggers Node/Bun TimeoutNegativeWarning on every iterMessages/iterDialogs call.
function installGramJsSleepClamp(): void {
  const clampMs = (ms: number): number => (Number.isFinite(ms) && ms > 0 ? ms : 0);
  const patchTarget = (mod: { sleep?: (ms: number, isUnref?: boolean) => Promise<void> } | null | undefined) => {
    if (!mod || typeof mod.sleep !== 'function') return;
    const current = mod.sleep as ((ms: number, isUnref?: boolean) => Promise<void>) & { __mgClamped?: boolean };
    if (current.__mgClamped) return;
    const wrapped = ((ms: number, isUnref?: boolean) => current(clampMs(ms), isUnref)) as typeof current;
    wrapped.__mgClamped = true;
    mod.sleep = wrapped;
  };
  try {
    patchTarget(helpers as unknown as { sleep?: (ms: number, isUnref?: boolean) => Promise<void> });
  } catch {
    // ignore if frozen
  }
  try {
    const req = createRequire(import.meta.url);
    const cjsHelpers = req('telegram/Helpers.js') as {
      sleep?: (ms: number, isUnref?: boolean) => Promise<void>;
    };
    patchTarget(cjsHelpers);
  } catch {
    // ignore in environments where CJS subpath is not mutable
  }
}

installGramJsSleepClamp();

export interface RightsSnapshot {
  can_read: boolean;
  can_post: boolean;
  can_pin: boolean;
  is_admin: boolean;
  is_owner: boolean;
  restricted: boolean;
  broadcast: boolean;
  left: boolean;
  title: string | null;
  username: string | null;
}

interface PendingAuth {
  client: TelegramClient;
  phone: string;
  apiId: number;
  apiHash: string;
  phoneCodeHash: string;
  createdAt: number;
}

const pendingAuths = new Map<string, PendingAuth>();

// Cleanup expired auth flows periodically
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [id, entry] of pendingAuths.entries()) {
    if (entry.createdAt < cutoff) {
      pendingAuths.delete(id);
      void entry.client.disconnect().catch(() => {});
    }
  }
}, 60_000).unref();

export function toBigIntArg(value: string | number | bigint): ReturnType<typeof helpers.returnBigInt> {
  return helpers.returnBigInt(String(value));
}

export function accountDisplayName(acc: Pick<AccountRecord, 'first_name' | 'username' | 'phone'>): string {
  if (acc.first_name && acc.username) return `${acc.first_name} (@${acc.username})`;
  if (acc.first_name) return acc.first_name;
  if (acc.username) return `@${acc.username}`;
  return maskPhone(acc.phone);
}

/**
 * Forcefully disconnects and destroys a GramJS TelegramClient with a bounded timeout
 * so lingering reconnect timers or keep-alive sockets never hang short-lived CLI commands.
 */
export async function forceDisconnectTelegramClient(
  client: TelegramClient | null | undefined,
  timeoutMs = 1500
): Promise<void> {
  if (!client) return;
  try {
    const c = client as unknown as {
      _autoReconnect?: boolean;
      autoReconnect?: boolean;
      _destroyed?: boolean;
      destroy?: () => Promise<void>;
      disconnect?: () => Promise<void>;
    };
    c._autoReconnect = false;
    c.autoReconnect = false;
    const teardown = async () => {
      if (typeof c.destroy === 'function') {
        await c.destroy().catch(() => {});
      } else if (typeof c.disconnect === 'function') {
        await c.disconnect().catch(() => {});
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      teardown(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(200, timeoutMs));
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
    if (timer) clearTimeout(timer);
  } catch {
    // Best-effort shutdown
  }
}

export function createTelegramClient(acc: Pick<AccountRecord, 'session_string' | 'api_id' | 'api_hash'>): TelegramClient {
  const session = buildGramJsSession(acc.session_string);
  const client = new TelegramClient(session, Number(acc.api_id), acc.api_hash, {
    connectionRetries: 5,
    retryDelay: 2000,
    autoReconnect: true,
    baseLogger: new Logger(LogLevel.NONE),
  });
  client.floodSleepThreshold = 0;
  client.setParseMode(undefined);
  return client;
}

export async function ensureConnected(client: TelegramClient): Promise<void> {
  if (!client.connected) {
    await client.connect();
  }
}

export function markedChannelIdFromEntity(entity: unknown): number | null {
  if (!entity || typeof entity !== 'object') return null;
  const e = entity as { className?: string; id?: { toString(): string } | number | bigint };
  if (e.className === 'Channel' || e.className === 'ChannelForbidden') {
    const raw = Number(String(e.id));
    if (Number.isSafeInteger(raw) && raw > 0) {
      return -1000000000000 - raw;
    }
  }
  try {
    const peerId = Number(tlUtils.getPeerId(entity as Api.TypeEntityLike));
    if (Number.isSafeInteger(peerId) && peerId < -1000000000000) {
      return peerId;
    }
  } catch {
    // ignore
  }
  return null;
}

export function inspectRightsFromEntity(entity: unknown): RightsSnapshot {
  const e = (entity || {}) as {
    className?: string;
    creator?: boolean;
    adminRights?: Record<string, unknown>;
    bannedRights?: Record<string, unknown>;
    defaultBannedRights?: Record<string, unknown>;
    broadcast?: boolean;
    left?: boolean;
    noforwards?: boolean;
    title?: string;
    username?: string;
  };
  if (!entity || e.className === 'ChannelForbidden') {
    return {
      can_read: false,
      can_post: false,
      can_pin: false,
      is_admin: false,
      is_owner: false,
      restricted: true,
      broadcast: false,
      left: true,
      title: e.title || null,
      username: null,
    };
  }
  const isOwner = Boolean(e.creator);
  const admin = e.adminRights || null;
  const banned = e.bannedRights || null;
  const defaultBanned = e.defaultBannedRights || null;
  const broadcast = Boolean(e.broadcast);
  const left = Boolean(e.left);

  let canPost = false;
  if (isOwner) {
    canPost = true;
  } else if (admin) {
    canPost = broadcast ? Boolean(admin.postMessages) : true;
  } else if (broadcast) {
    canPost = false;
  } else {
    canPost = !left && !Boolean(banned?.sendMessages) && !Boolean(defaultBanned?.sendMessages);
  }

  let canPin = false;
  if (isOwner) {
    canPin = true;
  } else if (admin) {
    canPin = broadcast ? Boolean(admin.pinMessages || admin.editMessages) : Boolean(admin.pinMessages);
  } else if (!broadcast) {
    canPin = !left && !Boolean(banned?.pinMessages) && !Boolean(defaultBanned?.pinMessages);
  }

  return {
    can_read: Boolean(!left || e.username),
    can_post: Boolean(canPost),
    can_pin: Boolean(canPin),
    is_admin: Boolean(admin) || isOwner,
    is_owner: isOwner,
    restricted: Boolean(e.noforwards),
    broadcast,
    left,
    title: e.title || null,
    username: e.username || null,
  };
}

export function describeRights(r: RightsSnapshot | null): string {
  if (!r) return 'No access';
  const base = r.is_owner
    ? 'Owner'
    : r.is_admin
      ? 'Admin'
      : r.can_post
        ? 'Can Post'
        : r.can_read
          ? 'Read-Only'
          : 'No access';
  return r.restricted ? `${base} · Protected` : base;
}

// ---------------- ACCOUNT AUTH WIZARD (Options 2 & 10) ----------------

export async function startAccountAuth(params: {
  phone: string;
  api_id: number;
  api_hash: string;
}): Promise<{ authId: string; phone: string }> {
  const phone = normalizePhoneNumber(params.phone);
  const apiId = Number(params.api_id);
  const apiHash = params.api_hash.trim();

  if (!phone || !Number.isInteger(apiId) || apiId <= 0 || !apiHash) {
    throw new Error('Phone number, numeric API ID, and API Hash are all required.');
  }

  const client = new TelegramClient(new StringSession(''), apiId, apiHash, {
    connectionRetries: 5,
    baseLogger: new Logger(LogLevel.NONE),
  });
  client.floodSleepThreshold = 0;

  try {
    await client.connect();
    const sent = await client.invoke(
      new Api.auth.SendCode({
        phoneNumber: phone,
        apiId,
        apiHash,
        settings: new Api.CodeSettings({}),
      })
    );

    const phoneCodeHash = (sent as { phoneCodeHash?: string }).phoneCodeHash;
    if (!phoneCodeHash) {
      throw new Error('Telegram did not return a verification code hash.');
    }

    const authId = crypto.randomBytes(12).toString('hex');
    pendingAuths.set(authId, {
      client,
      phone,
      apiId,
      apiHash,
      phoneCodeHash,
      createdAt: Date.now(),
    });
    appendDiagnosticLog('INFO', 'account_auth_code_sent', { phone });
    return { authId, phone };
  } catch (err) {
    await client.disconnect().catch(() => {});
    throw err;
  }
}

export async function verifyAccountAuth(params: {
  authId: string;
  phoneCode?: string;
  password2fa?: string;
}): Promise<{ needsPassword?: boolean; account?: ReturnType<typeof db.listAccountsDTO>[number] }> {
  const entry = pendingAuths.get(params.authId);
  if (!entry) {
    throw new Error('Login session expired. Please request a new verification code.');
  }

  const { client, phone, apiId, apiHash, phoneCodeHash } = entry;
  await ensureConnected(client);

  try {
    if (params.password2fa) {
      const pwdInfo = await client.invoke(new Api.account.GetPassword());
      const srpCheck = await tlPassword.computeCheck(pwdInfo, params.password2fa);
      await client.invoke(new Api.auth.CheckPassword({ password: srpCheck }));
    } else {
      const code = String(params.phoneCode || '').trim().replace(/\s+/g, '');
      if (!code) throw new Error('Please enter the verification code from Telegram.');
      try {
        await client.invoke(
          new Api.auth.SignIn({
            phoneNumber: phone,
            phoneCodeHash,
            phoneCode: code,
          })
        );
      } catch (signInErr) {
        const msg = String((signInErr as { errorMessage?: string; message?: string })?.errorMessage || (signInErr as Error)?.message || '');
        if (msg.includes('SESSION_PASSWORD_NEEDED')) {
          return { needsPassword: true };
        }
        throw signInErr;
      }
    }

    const me = (await client.getMe()) as Api.User;
    const sessionStr = serializeTelethonCompatibleSession(client.session as StringSession);

    db.upsertAccount({
      phone,
      api_id: apiId,
      api_hash: apiHash,
      session_string: sessionStr,
      username: me.username || null,
      first_name: [me.firstName, me.lastName].filter(Boolean).join(' ').trim() || me.username || phone,
      premium: Boolean(me.premium),
      telegram_user_id: me.id ? String(me.id) : null,
    });

    pendingAuths.delete(params.authId);
    await client.disconnect().catch(() => {});
    appendDiagnosticLog('INFO', 'account_auth_completed', { phone, username: me.username || null });

    const dto = db.listAccountsDTO().find((a) => a.phone === phone);
    return { account: dto };
  } catch (err) {
    const msg = String((err as { errorMessage?: string; message?: string })?.errorMessage || (err as Error)?.message || '');
    if (msg.includes('PHONE_CODE_EXPIRED') || msg.includes('PHONE_NUMBER_BANNED')) {
      pendingAuths.delete(params.authId);
      await client.disconnect().catch(() => {});
    }
    throw err;
  }
}

export async function cancelAccountAuth(authId: string): Promise<void> {
  const entry = pendingAuths.get(authId);
  if (entry) {
    pendingAuths.delete(authId);
    await entry.client.disconnect().catch(() => {});
  }
}

export async function logoutAccountSession(phone: string): Promise<void> {
  const acc = db.getAccountRaw(phone);
  if (!acc || !acc.session_string || !acc.api_hash || acc.decryption_error) return;
  let client: TelegramClient | null = null;
  try {
    client = createTelegramClient(acc);
    await Promise.race([
      (async () => {
        await client!.connect();
        await client!.invoke(new Api.auth.LogOut());
      })(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Logout timed out')), 5000)),
    ]);
  } catch {
    // Best-effort remote session termination before local deletion
  } finally {
    if (client) {
      await client.disconnect().catch(() => {});
    }
  }
}

// ---------------- ACCOUNT HEALTH CHECKS (Option 10) ----------------

export async function checkAccountHealth(acc: AccountRecord): Promise<{
  status: 'active' | 'logged_out' | 'unreachable';
  detail: string;
  premium: boolean;
}> {
  if (acc.decryption_error) {
    return { status: 'logged_out', detail: acc.decryption_error, premium: false };
  }
  if (!acc.session_string || !acc.session_string.trim()) {
    db.updateAccountHealth(acc.phone, 'logged_out', 'No saved session string', false);
    return { status: 'logged_out', detail: 'No saved session string', premium: false };
  }

  let client: TelegramClient | null = null;
  try {
    client = createTelegramClient(acc);
    await Promise.race([
      client.connect(),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Connection timed out (25s)')), 25_000)),
    ]);
    const authorized = await client.checkAuthorization();
    if (!authorized) {
      db.updateAccountHealth(acc.phone, 'logged_out', 'Session expired or revoked', false);
      return { status: 'logged_out', detail: 'Session expired or revoked', premium: false };
    }
    const me = (await client.getMe()) as Api.User;
    const premium = Boolean(me.premium);
    db.updateAccountHealth(acc.phone, 'active', '', premium, {
      username: me.username || null,
      first_name: [me.firstName, me.lastName].filter(Boolean).join(' ').trim() || acc.first_name,
    });
    return { status: 'active', detail: '', premium };
  } catch (err) {
    const flood = extractFloodSeconds(err);
    const msg = flood
      ? `Telegram asked to wait ${flood}s`
      : err instanceof Error
        ? err.message
        : String(err);
    const status = isFatalTelegramError(err) ? 'logged_out' : 'unreachable';
    db.updateAccountHealth(acc.phone, status, msg, false);
    return { status, detail: msg, premium: false };
  } finally {
    if (client) {
      await client.disconnect().catch(() => {});
    }
  }
}

export async function checkAllAccountsHealth(onlyPhone?: string): Promise<void> {
  const normalizedTarget = onlyPhone ? normalizePhoneNumber(onlyPhone) : undefined;
  const accounts = normalizedTarget
    ? db.listAccountsRaw().filter((a) => a.phone === normalizedTarget || a.phone === onlyPhone)
    : db.listAccountsRaw();
  await Promise.allSettled(accounts.map((a) => checkAccountHealth(a)));
}

// ---------------- CHANNEL RESOLUTION & ENTITY REPAIR ----------------

export async function resolveChannelForAccount(
  client: TelegramClient,
  acc: AccountRecord,
  channel: Pick<RawChannelRecord, 'channel_id' | 'channel_type' | 'title' | 'username'>,
  options: { forceRefresh?: boolean } = {}
): Promise<{ peer: Api.InputPeerChannel; entity: Api.Channel }> {
  const markedId = Number(channel.channel_id);
  const rawId = rawChannelIdFromMarked(markedId);
  const ctype = channel.channel_type || 'destination';

  // 1. Try cached access_hash, validating it live against Telegram (access_hash is strictly per-account)
  if (!options.forceRefresh) {
    const cached = db.getChannelAccess(acc.phone, markedId, ctype);
    if (cached && cached.access_hash_str && cached.access_hash_str !== '0') {
      try {
        const inputChannel = new Api.InputChannel({
          channelId: toBigIntArg(rawId),
          accessHash: toBigIntArg(cached.access_hash_str),
        });
        const live = await client.invoke(new Api.channels.GetChannels({ id: [inputChannel] }));
        const liveEntity = live.chats.find(
          (chat): chat is Api.Channel => chat instanceof Api.Channel
        );
        if (liveEntity && markedChannelIdFromEntity(liveEntity) === markedId) {
          const peer = new Api.InputPeerChannel({
            channelId: liveEntity.id,
            accessHash: liveEntity.accessHash || toBigIntArg(cached.access_hash_str),
          });
          return { peer, entity: liveEntity };
        }
      } catch {
        // Stale or cross-account access_hash; fall through to fresh resolution
      }
    }
  }

  // 2. Try direct entity lookup via marked ID
  try {
    const input = await client.getInputEntity(markedId);
    if (input instanceof Api.InputPeerChannel) {
      const entity = (await client.getEntity(input)) as Api.Channel;
      const rights = inspectRightsFromEntity(entity);
      db.saveChannelAccess({
        ...rights,
        account_phone: acc.phone,
        channel_id: markedId,
        channel_type: ctype,
        access_hash: input.accessHash.toString(),
        title: entity.title || channel.title,
        username: entity.username || channel.username,
        access_state: 'verified',
        permission_detail: rights as unknown as Record<string, unknown>,
      });
      return { peer: input, entity };
    }
  } catch {
    // Fall through
  }

  // 3. Uncapped dialog sweep across all user dialogs
  const dialogs = await client.getDialogs({});
  for (const d of dialogs) {
    const entity = d.entity;
    if (!entity) continue;
    const mid = markedChannelIdFromEntity(entity);
    if (mid === markedId && entity instanceof Api.Channel) {
      const peer = new Api.InputPeerChannel({
        channelId: entity.id,
        accessHash: entity.accessHash || toBigIntArg(0),
      });
      const rights = inspectRightsFromEntity(entity);
      db.saveChannelAccess({
        ...rights,
        account_phone: acc.phone,
        channel_id: markedId,
        channel_type: ctype,
        access_hash: (entity.accessHash || 0).toString(),
        title: entity.title || channel.title,
        username: entity.username || channel.username,
        access_state: 'verified',
        permission_detail: rights as unknown as Record<string, unknown>,
      });
      return { peer, entity };
    }
  }

  // 4. Public username fallback
  if (channel.username) {
    const clean = channel.username.startsWith('@') ? channel.username : `@${channel.username}`;
    try {
      const input = await client.getInputEntity(clean);
      if (input instanceof Api.InputPeerChannel) {
        const entity = (await client.getEntity(input)) as Api.Channel;
        const rights = inspectRightsFromEntity(entity);
        db.saveChannelAccess({
          ...rights,
          account_phone: acc.phone,
          channel_id: markedId,
          channel_type: ctype,
          access_hash: input.accessHash.toString(),
          title: entity.title || channel.title,
          username: entity.username || channel.username,
          access_state: 'verified',
          permission_detail: rights as unknown as Record<string, unknown>,
        });
        return { peer: input, entity };
      }
    } catch {
      // Fall through
    }
  }

  throw new Error(
    `Account ${accountDisplayName(acc)} cannot resolve channel ${markedId}. Make sure this account has joined the channel.`
  );
}

export type ParsedLocator =
  | { kind: 'id'; markedId: number }
  | { kind: 'invite'; hash: string }
  | { kind: 'username'; username: string };

export function parseTelegramLocator(raw: string): ParsedLocator | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const numeric = normalizeChannelId(trimmed);
  if (numeric !== null) {
    return { kind: 'id', markedId: numeric };
  }

  // Handle https://t.me/c/<channelId>(/<postId>)?
  const cLinkMatch = trimmed.match(/(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/c\/(\d+)(?:\/\d+)?/i);
  if (cLinkMatch) {
    const mid = normalizeChannelId(cLinkMatch[1]);
    if (mid !== null) return { kind: 'id', markedId: mid };
  }

  // Handle invite links: https://t.me/+<hash>, https://t.me/joinchat/<hash>, or +<hash>
  const inviteMatch = trimmed.match(
    /(?:(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(?:\+|joinchat\/)|^\+)([A-Za-z0-9_-]+)/i
  );
  if (inviteMatch) {
    return { kind: 'invite', hash: inviteMatch[1] };
  }

  // Handle public links/web preview links/post links: https://t.me/(s/)?<username>(/<postId>)? or @username
  let clean = trimmed;
  if (/^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\//i.test(clean)) {
    clean = clean
      .replace(/^(?:https?:\/\/)?(?:www\.)?(?:t|telegram)\.me\/(?:s\/)?/i, '')
      .split(/[?#]/)[0]
      .split('/')[0]
      .trim();
  }
  clean = clean.replace(/^@+/, '').split('/')[0].trim();
  if (!clean) return null;
  return { kind: 'username', username: `@${clean}` };
}

export async function findWorkingAccountForChannel(
  target: string | number | RawChannelRecord,
  options: {
    requireCanPost?: boolean;
    requireCanPin?: boolean;
    pool?: Map<string, TelegramClient>;
    persist?: boolean;
    channelType?: 'source' | 'destination';
  } = {}
): Promise<{
  account: AccountRecord;
  client: TelegramClient;
  peer: Api.InputPeerChannel;
  entity: Api.Channel;
  channel: RawChannelRecord;
}> {
  const accounts = db.listAccountsRaw();
  if (accounts.length === 0) {
    throw new Error('No Telegram accounts are connected yet. Add an account first.');
  }

  const active = accounts.filter((a) => a.account_status !== 'logged_out' && !a.decryption_error);
  const candidatesBase = active.length > 0 ? active : accounts.filter((a) => !a.decryption_error);
  if (candidatesBase.length === 0) {
    throw new Error('No usable Telegram accounts available. Reconnect or restore your encryption key.');
  }
  const pool = options.pool || new Map<string, TelegramClient>();

  let chanDict: RawChannelRecord | null = null;
  let markedId: number | null = null;
  let parsedLocator: ParsedLocator | null = null;

  if (typeof target === 'object' && target !== null) {
    chanDict = target;
    markedId = Number(target.channel_id);
  } else if (typeof target === 'number') {
    markedId = normalizeChannelId(target);
    if (markedId) chanDict = db.getChannel(markedId, options.channelType);
  } else {
    parsedLocator = parseTelegramLocator(target);
    if (parsedLocator?.kind === 'id') {
      markedId = parsedLocator.markedId;
      chanDict = db.getChannel(markedId, options.channelType);
    }
  }

  // Prioritize accounts with verified channel_access rows
  const prioritized: AccountRecord[] = [];
  const rest: AccountRecord[] = [];
  if (markedId !== null) {
    for (const acc of candidatesBase) {
      const access = db.getChannelAccess(acc.phone, markedId);
      if (
        access &&
        access.access_state !== 'no_access' &&
        (!options.requireCanPost || Boolean(access.can_post)) &&
        (!options.requireCanPin || Boolean(access.is_admin || access.is_owner))
      ) {
        prioritized.push(acc);
      } else {
        rest.push(acc);
      }
    }
  } else {
    rest.push(...candidatesBase);
  }

  const ordered = [...prioritized, ...rest];
  let lastErr: unknown = null;

  for (const acc of ordered) {
    let client = pool.get(acc.phone);
    if (!client) {
      client = createTelegramClient(acc);
      pool.set(acc.phone, client);
    }
    try {
      await ensureConnected(client);
      let peer: Api.InputPeerChannel | null = null;
      let entity: Api.Channel | null = null;
      let resolvedId: number | null = markedId;

      if (resolvedId !== null) {
        const probe: RawChannelRecord = chanDict || {
          channel_id: resolvedId,
          title: `Channel ${resolvedId}`,
          channel_type: options.channelType || (options.requireCanPost ? 'destination' : 'source'),
          username: null,
          active: 1,
          is_completed: 0,
          last_verified_at: null,
          created_at: 0,
          updated_at: 0,
        };
        const res = await resolveChannelForAccount(client, acc, probe);
        peer = res.peer;
        entity = res.entity;
      } else if (parsedLocator?.kind === 'invite') {
        const invite = await client.invoke(
          new Api.messages.CheckChatInvite({ hash: parsedLocator.hash })
        );
        if (invite instanceof Api.ChatInviteAlready && invite.chat instanceof Api.Channel) {
          const ent = invite.chat;
          const mid = markedChannelIdFromEntity(ent);
          if (mid !== null) {
            resolvedId = mid;
            entity = ent;
            peer = new Api.InputPeerChannel({
              channelId: ent.id,
              accessHash: ent.accessHash || toBigIntArg(0),
            });
          }
        } else {
          throw new Error(
            'This account has not joined the invite link yet. Join the channel in Telegram first.'
          );
        }
      } else if (parsedLocator?.kind === 'username') {
        const input = await client.getInputEntity(parsedLocator.username);
        if (input instanceof Api.InputPeerChannel) {
          const ent = (await client.getEntity(input)) as Api.Channel;
          const mid = markedChannelIdFromEntity(ent);
          if (mid !== null) {
            resolvedId = mid;
            peer = input;
            entity = ent;
          }
        }
      }

      if (peer && entity && resolvedId !== null) {
        const rights = inspectRightsFromEntity(entity);
        if (!rights.can_read) {
          continue;
        }
        if (options.requireCanPost && !rights.can_post) {
          continue;
        }
        if (options.requireCanPin && !rights.can_pin) {
          continue;
        }
        const title = entity.title || chanDict?.title || `Channel ${resolvedId}`;
        const ctype: 'source' | 'destination' =
          options.channelType || chanDict?.channel_type || (options.requireCanPost ? 'destination' : 'source');

        // Only persist to SQLite if explicitly requested (persist: true) or if the channel
        // is already registered and active in the database (fixes #50).
        const existingSaved = db.getChannel(resolvedId, ctype);
        const shouldPersist = Boolean(options.persist || existingSaved);
        if (shouldPersist) {
          db.addChannel(resolvedId, title, ctype, entity.username || null);
          db.saveChannelAccess({
            ...rights,
            account_phone: acc.phone,
            channel_id: resolvedId,
            channel_type: ctype,
            access_hash: peer.accessHash.toString(),
            title,
            username: entity.username || null,
            access_state: 'verified',
            permission_detail: rights as unknown as Record<string, unknown>,
          });
          const saved = db.getChannel(resolvedId, ctype)!;
          return { account: acc, client, peer, entity, channel: saved };
        }

        const now = Date.now() / 1000;
        const ephemeral: RawChannelRecord = {
          channel_id: resolvedId,
          title,
          channel_type: ctype,
          username: entity.username || null,
          active: 1,
          is_completed: 0,
          last_verified_at: now,
          created_at: now,
          updated_at: now,
        };
        return { account: acc, client, peer, entity, channel: ephemeral };
      }
    } catch (err) {
      lastErr = err;
    }
  }

  throw new Error(
    `None of your ${ordered.length} connected account(s) can access this channel. (${
      lastErr instanceof Error ? lastErr.message : String(lastErr || 'No access')
    })`
  );
}

// ---------------- DIALOG IMPORT & MANUAL CHANNEL REGISTRATION (Options 3, 4, 8) ----------------

export interface DialogChannelPreview {
  channel_id: string;
  title: string;
  username: string | null;
  access_hash: string;
  can_read: boolean;
  can_post: boolean;
  is_admin: boolean;
  is_owner: boolean;
  restricted: boolean;
  already_saved_as: Array<'source' | 'destination'>;
}

export async function listAccountChannelDialogs(phone: string): Promise<DialogChannelPreview[]> {
  const acc = db.getAccountRaw(phone);
  if (!acc) throw new Error('Account not found.');
  if (acc.decryption_error) throw new Error(acc.decryption_error);

  const existing = db.listChannelsRaw();
  const savedMap = new Map<number, Array<'source' | 'destination'>>();
  for (const ch of existing) {
    const arr = savedMap.get(ch.channel_id) || [];
    arr.push(ch.channel_type);
    savedMap.set(ch.channel_id, arr);
  }

  const client = createTelegramClient(acc);
  try {
    await ensureConnected(client);
    const dialogs = await client.getDialogs({});
    const out: DialogChannelPreview[] = [];
    for (const d of dialogs) {
      const entity = d.entity;
      if (!(entity instanceof Api.Channel)) continue;
      const mid = markedChannelIdFromEntity(entity);
      if (mid === null) continue;
      const rights = inspectRightsFromEntity(entity);
      out.push({
        channel_id: String(mid),
        title: entity.title || d.title || `Channel ${mid}`,
        username: entity.username || null,
        access_hash: (entity.accessHash || 0).toString(),
        can_read: rights.can_read,
        can_post: rights.can_post,
        is_admin: rights.is_admin,
        is_owner: rights.is_owner,
        restricted: rights.restricted,
        already_saved_as: savedMap.get(mid) || [],
      });
    }
    return out;
  } finally {
    await client.disconnect().catch(() => {});
  }
}

export async function registerChannelManual(
  locator: string,
  channelType: 'source' | 'destination'
): Promise<RawChannelRecord> {
  const pool = new Map<string, TelegramClient>();
  try {
    const res = await findWorkingAccountForChannel(locator, {
      requireCanPost: false,
      pool,
      persist: true,
      channelType,
    });
    return res.channel;
  } finally {
    for (const c of pool.values()) {
      await c.disconnect().catch(() => {});
    }
  }
}

export async function repairSavedChannelEntity(
  channelId: number,
  channelType: 'source' | 'destination'
): Promise<{ verifiedAccounts: number; title: string }> {
  const chan = db.getChannel(channelId, channelType);
  if (!chan) throw new Error('Saved channel not found.');

  const accounts = db.listAccountsRaw();
  let verifiedCount = 0;
  let latestTitle = chan.title;

  for (const acc of accounts) {
    if (acc.account_status === 'logged_out' || acc.decryption_error) continue;
    const client = createTelegramClient(acc);
    try {
      await ensureConnected(client);
      const { peer, entity } = await resolveChannelForAccount(client, acc, chan);
      const rights = inspectRightsFromEntity(entity);
      latestTitle = entity.title || latestTitle;
      db.addChannel(channelId, latestTitle, channelType, entity.username || chan.username);
      db.saveChannelAccess({
        ...rights,
        account_phone: acc.phone,
        channel_id: channelId,
        channel_type: channelType,
        access_hash: peer.accessHash.toString(),
        title: latestTitle,
        username: entity.username || null,
        access_state: 'verified',
        permission_detail: rights as unknown as Record<string, unknown>,
      });
      verifiedCount++;
    } catch (err) {
      const kind = classifyTelegramError(err);
      const transient = kind === 'transient' || kind === 'flood_wait' || kind === 'fatal_auth';
      const previous = db.getChannelAccess(acc.phone, channelId, channelType);
      db.saveChannelAccess({
        account_phone: acc.phone,
        channel_id: channelId,
        channel_type: channelType,
        access_hash: previous?.access_hash_str || 0n,
        title: chan.title,
        username: chan.username,
        can_read: transient ? Boolean(previous?.can_read) : false,
        can_post: transient ? Boolean(previous?.can_post) : false,
        is_admin: transient ? Boolean(previous?.is_admin) : false,
        is_owner: transient ? Boolean(previous?.is_owner) : false,
        access_state: transient ? 'unreachable' : 'no_access',
        verify_error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      await client.disconnect().catch(() => {});
    }
  }

  if (verifiedCount === 0) {
    throw new Error('Could not resolve this channel with any connected account.');
  }
  return { verifiedAccounts: verifiedCount, title: latestTitle };
}

// ---------------- FULL PERMISSION MATRIX REFRESH (Option 12) ----------------

export async function runPermissionMatrixRefresh(signal: AbortSignal): Promise<string> {
  const accounts = db.listAccountsRaw().filter((a) => !a.decryption_error);
  const channels = db.listChannelsRaw();
  if (accounts.length === 0 || channels.length === 0) {
    throw new Error('Connect at least one account and register at least one channel first.');
  }

  const total = accounts.length * channels.length;
  let done = 0;
  jobManager.update({
    phase: 'Refreshing Permissions',
    overall_done: 0,
    overall_total: total,
    action: `Checking ${accounts.length} account(s) across ${channels.length} channel(s)...`,
  }, true);

  for (const acc of accounts) {
    if (signal.aborted) break;
    const client = createTelegramClient(acc);
    try {
      let authorized = false;
      try {
        await ensureConnected(client);
        authorized = await client.checkAuthorization();
      } catch (err) {
        jobManager.log('warn', `${accountDisplayName(acc)}: unable to connect (${err instanceof Error ? err.message : String(err)})`);
      }

      if (!authorized) {
        for (const chan of channels) {
          const previous = db.getChannelAccess(acc.phone, chan.channel_id, chan.channel_type);
          db.saveChannelAccess({
            account_phone: acc.phone,
            channel_id: chan.channel_id,
            channel_type: chan.channel_type,
            access_hash: previous?.access_hash_str || 0n,
            title: chan.title,
            username: chan.username,
            can_read: Boolean(previous?.can_read),
            can_post: Boolean(previous?.can_post),
            is_admin: Boolean(previous?.is_admin),
            is_owner: Boolean(previous?.is_owner),
            access_state: 'unreachable',
            verify_error: 'Account session unavailable',
          });
          done++;
          jobManager.update({ overall_done: done });
        }
        continue;
      }

      for (const chan of channels) {
        if (signal.aborted) break;
        jobManager.update({
          action: `Verifying ${accountDisplayName(acc)} × ${chan.title}`,
        });
        try {
          const { peer, entity } = await resolveChannelForAccount(client, acc, chan);
          const rights = inspectRightsFromEntity(entity);
          db.saveChannelAccess({
            ...rights,
            account_phone: acc.phone,
            channel_id: chan.channel_id,
            channel_type: chan.channel_type,
            access_hash: peer.accessHash.toString(),
            title: entity.title || chan.title,
            username: entity.username || chan.username,
            access_state: 'verified',
            permission_detail: rights as unknown as Record<string, unknown>,
          });
          jobManager.log('info', `${accountDisplayName(acc)} × ${chan.title} → ${describeRights(rights)}`);
        } catch (err) {
          const kind = classifyTelegramError(err);
          const transient =
            kind === 'transient' || kind === 'flood_wait' || kind === 'fatal_auth';
          const previous = db.getChannelAccess(acc.phone, chan.channel_id, chan.channel_type);
          db.saveChannelAccess({
            account_phone: acc.phone,
            channel_id: chan.channel_id,
            channel_type: chan.channel_type,
            access_hash: previous?.access_hash_str || 0n,
            title: chan.title,
            username: chan.username,
            can_read: transient ? Boolean(previous?.can_read) : false,
            can_post: transient ? Boolean(previous?.can_post) : false,
            is_admin: transient ? Boolean(previous?.is_admin) : false,
            is_owner: transient ? Boolean(previous?.is_owner) : false,
            access_state: transient ? 'unreachable' : 'no_access',
            verify_error: err instanceof Error ? err.message : String(err),
          });
        }
        done++;
        jobManager.update({ overall_done: done });
      }
    } finally {
      await client.disconnect().catch(() => {});
    }
  }

  return `Verified ${done}/${total} account-channel permission pairs.`;
}

// ---------------- SMART ROLE DISCOVERY ----------------

export async function discoverRolesForPair(
  sourceChan: RawChannelRecord,
  destChan: RawChannelRecord,
  sharedPool?: Map<string, TelegramClient>
): Promise<{
  summary: RoleDiscoveryResult;
  forwarder: AccountRecord | null;
  downloader: AccountRecord | null;
  uploader: AccountRecord | null;
  standbyUploader: AccountRecord | null;
  restrictedChannel: boolean;
}> {
  const accounts = db.listAccountsRaw().filter((a) => a.account_status !== 'logged_out' && !a.decryption_error);
  const probes: Array<{
    acc: AccountRecord;
    src: RightsSnapshot | null;
    dst: RightsSnapshot | null;
  }> = [];

  for (const acc of accounts) {
    const existing = sharedPool?.get(acc.phone);
    const client = existing || createTelegramClient(acc);
    if (sharedPool && !existing) {
      sharedPool.set(acc.phone, client);
    }
    let srcRights: RightsSnapshot | null = null;
    let dstRights: RightsSnapshot | null = null;
    try {
      await ensureConnected(client);
      if (await client.checkAuthorization()) {
        try {
          const { peer, entity } = await resolveChannelForAccount(client, acc, sourceChan);
          srcRights = inspectRightsFromEntity(entity);
          db.saveChannelAccess({
            ...srcRights,
            account_phone: acc.phone,
            channel_id: sourceChan.channel_id,
            channel_type: 'source',
            access_hash: peer.accessHash.toString(),
            title: entity.title || sourceChan.title,
            username: entity.username || sourceChan.username,
            access_state: 'verified',
            permission_detail: srcRights as unknown as Record<string, unknown>,
          });
        } catch {
          srcRights = null;
        }
        try {
          const { peer, entity } = await resolveChannelForAccount(client, acc, destChan);
          dstRights = inspectRightsFromEntity(entity);
          db.saveChannelAccess({
            ...dstRights,
            account_phone: acc.phone,
            channel_id: destChan.channel_id,
            channel_type: 'destination',
            access_hash: peer.accessHash.toString(),
            title: entity.title || destChan.title,
            username: entity.username || destChan.username,
            access_state: 'verified',
            permission_detail: dstRights as unknown as Record<string, unknown>,
          });
        } catch {
          dstRights = null;
        }
      }
    } catch {
      // skip unreachable account
    } finally {
      if (!sharedPool) {
        await client.disconnect().catch(() => {});
      }
    }
    probes.push({ acc, src: srcRights, dst: dstRights });
  }

  const score = (p: (typeof probes)[number]) =>
    (p.dst?.is_owner ? 4 : 0) + (p.dst?.is_admin ? 2 : 0) + (p.src?.is_owner ? 1 : 0);

  const readers = probes.filter((p) => p.src?.can_read).sort((a, b) => score(b) - score(a));
  const posters = probes.filter((p) => p.dst?.can_post).sort((a, b) => score(b) - score(a));
  const both = probes.filter((p) => p.src?.can_read && p.dst?.can_post).sort((a, b) => score(b) - score(a));

  const forwarder = both[0]?.acc || null;
  const downloader = forwarder || readers[0]?.acc || null;
  const restrictedChannel = probes.some((p) => Boolean(p.src?.restricted));
  const relayCandidates = posters.filter((p) => !downloader || p.acc.phone !== downloader.phone);
  const uploader = relayCandidates[0]?.acc || posters[0]?.acc || null;
  const standbyUploader =
    uploader && downloader && downloader.phone !== uploader.phone && both.some((p) => p.acc.phone === downloader.phone)
      ? downloader
      : relayCandidates[1]?.acc || null;

  const mode: RoleDiscoveryResult['mode'] = !downloader
    ? 'unavailable'
    : restrictedChannel || !forwarder
      ? uploader
        ? 'whole_channel_relay'
        : 'unavailable'
      : 'adaptive_native_forward';

  return {
    forwarder,
    downloader,
    uploader,
    standbyUploader,
    restrictedChannel,
    summary: {
      forwarder: forwarder ? { phone: forwarder.phone, label: accountDisplayName(forwarder) } : null,
      downloader: downloader ? { phone: downloader.phone, label: accountDisplayName(downloader) } : null,
      uploader: uploader ? { phone: uploader.phone, label: accountDisplayName(uploader) } : null,
      standby_uploader: standbyUploader
        ? { phone: standbyUploader.phone, label: accountDisplayName(standbyUploader) }
        : null,
      restricted_channel: restrictedChannel,
      mode,
      probes: probes.map((p) => ({
        phone: p.acc.phone,
        label: accountDisplayName(p.acc),
        source_rights: describeRights(p.src),
        dest_rights: describeRights(p.dst),
        can_read_source: Boolean(p.src?.can_read),
        can_post_dest: Boolean(p.dst?.can_post),
      })),
    },
  };
}
