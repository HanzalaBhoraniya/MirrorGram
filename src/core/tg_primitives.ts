import fs from 'fs';
import path from 'path';
import { Api, type TelegramClient } from 'telegram';
import { redactText } from '../../server/paths.ts';
import { toBigIntArg } from '../../server/telegramClient.ts';
import { connectAccountClient } from './broadcaster.ts';
import { db } from './db.ts';
import { extractFilterableFromTelegramMessage } from './filters.ts';
import { CliExitError } from './output.ts';
import {
  formatEntityLabel,
  resolveCliActiveAccount,
  resolveTelegramChatPeer,
  type PeerHistoryKind,
} from './qol.ts';

export type ResolvedPeerType = 'user' | 'group' | 'channel' | 'me';

export interface ResolvedPeerResult {
  peer: string;
  peerId: string;
  accessHashCached: boolean;
  title: string;
  username: string | null;
  type: ResolvedPeerType;
  peerKind: PeerHistoryKind;
  inputPeer: Api.TypeEntityLike;
  entity: unknown;
}

export interface CompactMessageSummary {
  id: number;
  date: string;
  type: string;
  sizeMB?: number;
  filename?: string;
  preview: string;
}

export function selectDeleteMessagesKind(
  peerKindOrType: PeerHistoryKind | ResolvedPeerType
): 'channel' | 'user_or_chat' {
  if (peerKindOrType === 'channel') return 'channel';
  return 'user_or_chat';
}

export async function getOrConnectClient(
  pool: Map<string, TelegramClient>,
  accountQuery?: string,
  interactive = false
): Promise<{ client: TelegramClient; accountPhone: string }> {
  const account = await resolveCliActiveAccount(accountQuery, interactive, 'Select a Telegram account:');
  const existing = pool.get(account.phone);
  if (existing) {
    return { client: existing, accountPhone: account.phone };
  }
  const { client } = await connectAccountClient(account);
  pool.set(account.phone, client);
  return { client, accountPhone: account.phone };
}

function classifyEntityType(entity: unknown, isMe: boolean): ResolvedPeerType {
  if (isMe) return 'me';
  const e = entity as {
    className?: string;
    megagroup?: boolean;
    broadcast?: boolean;
  } | null;
  if (!e || typeof e !== 'object') return 'user';
  if (e.className === 'Channel') {
    return e.megagroup && !e.broadcast ? 'group' : 'channel';
  }
  if (e.className === 'Chat' || e.className === 'ChatForbidden') {
    return 'group';
  }
  return 'user';
}

function extractNumericPeerId(entity: unknown, isMe: boolean, fallback: string): string {
  if (isMe) return 'me';
  const e = entity as { id?: unknown; className?: string } | null;
  if (e && e.id !== undefined && e.id !== null) {
    const raw = String(e.id).trim();
    if (raw) {
      if (e.className === 'Channel' && !raw.startsWith('-100')) {
        return `-100${raw.replace(/^-+/, '')}`;
      }
      if (e.className === 'Chat' && !raw.startsWith('-')) {
        return `-${raw}`;
      }
      return raw;
    }
  }
  return fallback;
}

function extractUsername(entity: unknown): string | null {
  const e = entity as { username?: string | null } | null;
  if (e && typeof e.username === 'string' && e.username.trim()) {
    return `@${e.username.trim().replace(/^@+/, '')}`;
  }
  return null;
}

function hasCachedAccessHash(entity: unknown): boolean {
  const e = entity as { accessHash?: unknown } | null;
  return Boolean(e && e.accessHash !== undefined && e.accessHash !== null && String(e.accessHash) !== '0');
}

function compactTextPreview(raw: string, maxLen = 60): string {
  const clean = redactText(String(raw || '')).replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;
}

function summarizeMessage(msg: Api.Message): CompactMessageSummary {
  const meta = extractFilterableFromTelegramMessage(msg);
  const dateIso =
    typeof msg.date === 'number' && msg.date > 0
      ? new Date(msg.date * 1000).toISOString().slice(0, 10)
      : '';
  const sizeMB =
    typeof meta.sizeBytes === 'number' && meta.sizeBytes > 0
      ? Math.round((meta.sizeBytes / (1024 * 1024)) * 100) / 100
      : undefined;
  const caption = meta.caption || msg.message || '';
  const out: CompactMessageSummary = {
    id: msg.id,
    date: dateIso,
    type: meta.type || 'text',
    preview: compactTextPreview(caption || meta.filename || '', 60),
  };
  if (sizeMB !== undefined) out.sizeMB = sizeMB;
  if (meta.filename) out.filename = compactTextPreview(meta.filename, 48);
  return out;
}

function normalizeStringListParam(val: unknown): string[] {
  if (!val) return [];
  if (Array.isArray(val)) {
    return val.map((x) => String(x || '').trim().toLowerCase()).filter(Boolean);
  }
  return String(val)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function normalizeIdsParam(val: unknown): number[] {
  const out: number[] = [];
  const rawList = Array.isArray(val) ? val : typeof val === 'string' ? val.split(',') : [val];
  for (const item of rawList) {
    const n = Number(String(item ?? '').trim().replace(/^#/, ''));
    if (Number.isInteger(n) && n > 0 && !out.includes(n)) {
      out.push(n);
    }
  }
  return out;
}

export function parseStrictMessageIds(val: unknown, maxCount = 25): number[] {
  const rawList = Array.isArray(val)
    ? val.map((item) => String(item ?? '').trim())
    : String(val ?? '')
        .split(',')
        .map((item) => item.trim());

  if (rawList.length === 0 || (rawList.length === 1 && rawList[0] === '')) {
    throw new CliExitError('Invalid --ids value: provide one or more positive integer message IDs.', 2);
  }

  const out: number[] = [];
  for (const token of rawList) {
    if (!/^#?\d+$/.test(token)) {
      throw new CliExitError(
        `Invalid message ID "${token}" in --ids. Expected positive integer IDs (comma-separated, max ${maxCount}).`,
        2
      );
    }
    const n = Number(token.replace(/^#/, ''));
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new CliExitError(
        `Invalid message ID "${token}" in --ids. Expected positive integer IDs (comma-separated, max ${maxCount}).`,
        2
      );
    }
    if (!out.includes(n)) {
      out.push(n);
    }
  }

  if (out.length === 0) {
    throw new CliExitError('Invalid --ids value: provide one or more positive integer message IDs.', 2);
  }
  if (out.length > maxCount) {
    throw new CliExitError(
      `Too many message IDs in --ids (${out.length}). Maximum allowed is ${maxCount}.`,
      2
    );
  }
  return out;
}

function pickSearchFilter(types: string[]): Api.TypeMessagesFilter {
  if (types.length === 1) {
    const t = types[0];
    if (t === 'doc' || t === 'document' || t === 'file' || t === 'pdf') {
      return new Api.InputMessagesFilterDocument();
    }
    if (t === 'photo' || t === 'image') return new Api.InputMessagesFilterPhotos();
    if (t === 'video') return new Api.InputMessagesFilterVideo();
    if (t === 'audio' || t === 'music') return new Api.InputMessagesFilterMusic();
    if (t === 'voice') return new Api.InputMessagesFilterVoice();
    if (t === 'gif' || t === 'animation') return new Api.InputMessagesFilterGif();
  }
  return new Api.InputMessagesFilterEmpty();
}

export async function resolvePeerRecord(
  query: string,
  pool: Map<string, TelegramClient>,
  opts: { account?: string; interactive?: boolean } = {}
): Promise<ResolvedPeerResult & { client: TelegramClient }> {
  const { client } = await getOrConnectClient(pool, opts.account, opts.interactive);
  const resolved = await resolveTelegramChatPeer(client, query);
  const type = classifyEntityType(resolved.entity, resolved.isMe);
  const peerId = extractNumericPeerId(resolved.entity, resolved.isMe, query);
  const username = extractUsername(resolved.entity);
  const accessHashCached = hasCachedAccessHash(resolved.entity);

  // Cache channel peers in tele_manager.db when access hash is present
  if (type === 'channel' && !resolved.isMe && peerId.startsWith('-100')) {
    try {
      const entityObj = resolved.entity as { accessHash?: unknown; title?: string; username?: string | null };
      const existing = db.listChannelsRaw().find((c) => String(c.channel_id) === peerId);
      if (!existing && entityObj?.accessHash !== undefined) {
        db.addChannel(
          Number(peerId),
          resolved.displayLabel,
          'source',
          username ? username.replace(/^@+/, '') : null
        );
      }
    } catch {
      // Non-fatal caching error
    }
  }

  return {
    peer: peerId,
    peerId,
    accessHashCached,
    title: resolved.displayLabel || formatEntityLabel(resolved.entity, query),
    username,
    type,
    peerKind: resolved.peerKind,
    inputPeer: resolved.inputPeer,
    entity: resolved.entity,
    client,
  };
}

export async function searchMessagesInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>
): Promise<{
  peer: string;
  title: string;
  count: number;
  ids: number[];
  messages: CompactMessageSummary[];
}> {
  const peerQuery = String(params.peer || 'me');
  const q = typeof params.q === 'string' ? params.q.trim() : '';
  const types = normalizeStringListParam(params.types);
  const exts = normalizeStringListParam(params.ext).map((e) => e.replace(/^\.+/, ''));
  const limit = Math.max(1, Math.min(50, Number(params.limit || 20)));
  const afterMs = typeof params.after === 'string' ? Date.parse(params.after) : NaN;
  const beforeMs = typeof params.before === 'string' ? Date.parse(params.before) : NaN;

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });

  let fromId: Api.TypeInputPeer | undefined;
  if (typeof params.from === 'string' && params.from.trim()) {
    const sender = await resolveTelegramChatPeer(target.client, params.from.trim());
    fromId = sender.inputPeer as Api.TypeInputPeer;
  }

  const filter = pickSearchFilter(types);
  const raw = await target.client.invoke(
    new Api.messages.Search({
      peer: target.inputPeer as Api.TypeInputPeer,
      q,
      fromId,
      filter,
      minDate: Number.isFinite(afterMs) ? Math.floor(afterMs / 1000) : 0,
      maxDate: Number.isFinite(beforeMs) ? Math.floor(beforeMs / 1000) : 0,
      offsetId: 0,
      addOffset: 0,
      limit: Math.min(100, limit * 2),
      maxId: 0,
      minId: 0,
      hash: toBigIntArg(0),
    })
  );

  const rawMessages =
    raw && typeof raw === 'object' && 'messages' in raw && Array.isArray((raw as { messages?: unknown[] }).messages)
      ? (raw as { messages: unknown[] }).messages
      : [];

  const matched: CompactMessageSummary[] = [];
  for (const m of rawMessages) {
    if (!(m instanceof Api.Message)) continue;
    const meta = extractFilterableFromTelegramMessage(m);
    if (types.length > 0 && !types.some((t) => meta.type === t || (t === 'document' && meta.type === 'doc') || (t === 'pdf' && meta.type === 'doc'))) {
      continue;
    }
    if (exts.length > 0) {
      const fnExt = meta.filename ? path.extname(meta.filename).toLowerCase().replace(/^\.+/, '') : '';
      if (!fnExt || !exts.includes(fnExt)) continue;
    }
    matched.push(summarizeMessage(m));
    if (matched.length >= limit) break;
  }

  return {
    peer: target.peer,
    title: target.title,
    count: matched.length,
    ids: matched.map((m) => m.id),
    messages: matched,
  };
}

export async function readMessagesInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>
): Promise<{
  peer: string;
  title: string;
  count: number;
  ids: number[];
  messages: CompactMessageSummary[];
}> {
  const peerQuery = String(params.peer || 'me');
  const ids = params.ids !== undefined ? parseStrictMessageIds(params.ids, 25) : [];
  const limit = Math.max(1, Math.min(25, Number(params.limit || 10)));

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });

  const fetched =
    ids.length > 0
      ? await target.client.getMessages(target.inputPeer, { ids: ids.slice(0, 25) })
      : await target.client.getMessages(target.inputPeer, { limit });

  const messages: CompactMessageSummary[] = [];
  for (const m of fetched) {
    if (m instanceof Api.Message) {
      messages.push(summarizeMessage(m));
    }
  }

  return {
    peer: target.peer,
    title: target.title,
    count: messages.length,
    ids: messages.map((m) => m.id),
    messages,
  };
}

export async function listMembersInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>
): Promise<{
  peer: string;
  title: string;
  total: number;
  count: number;
  ids: string[];
  members: Array<{ id: string; name: string; username: string | null; bot: boolean }>;
}> {
  const peerQuery = String(params.peer || '');
  const limit = Math.max(1, Math.min(50, Number(params.limit || 25)));
  const q = typeof params.q === 'string' ? params.q.trim() : '';

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });

  const participants = await target.client.getParticipants(target.inputPeer, {
    limit,
    search: q || undefined,
  });
  const total =
    typeof (participants as { total?: number }).total === 'number'
      ? Number((participants as { total?: number }).total)
      : participants.length;

  const members = participants.slice(0, limit).map((u) => {
    const name = [u.firstName, u.lastName].filter(Boolean).join(' ').trim() || u.username || String(u.id);
    return {
      id: String(u.id),
      name: compactTextPreview(name, 48),
      username: u.username ? `@${u.username}` : null,
      bot: Boolean(u.bot),
    };
  });

  return {
    peer: target.peer,
    title: target.title,
    total,
    count: members.length,
    ids: members.map((m) => m.id),
    members,
  };
}

export async function sendMessageToPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; id?: number; peer: string; title: string; username: string | null; preview: string }> {
  const peerQuery = String(params.to || 'me');
  const text = typeof params.text === 'string' ? params.text : '';
  const replyTo = typeof params.reply_to === 'number' ? params.reply_to : undefined;
  const filePath = typeof params.file === 'string' && params.file.trim() ? path.resolve(params.file.trim()) : undefined;

  if (!text && !filePath) {
    throw new Error('msg.send requires either "text" or "file".');
  }
  if (filePath && (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile())) {
    throw new Error(`Attachment file not found: ${filePath}`);
  }

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });

  const preview = compactTextPreview(text || `[file] ${path.basename(filePath || '')}`, 80);
  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      peer: target.peer,
      title: target.title,
      username: target.username,
      preview,
    };
  }

  const sent = await target.client.sendMessage(target.inputPeer, {
    message: text || '',
    replyTo,
    file: filePath,
  });
  return {
    ok: true,
    id: sent.id,
    peer: target.peer,
    title: target.title,
    username: target.username,
    preview,
  };
}

export async function forwardMessagesBetweenPeers(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; from: string; to: string; ids: number[]; count: number; drop_author: boolean }> {
  const fromQuery = String(params.from || '');
  const toQuery = String(params.to || 'me');
  const ids = normalizeIdsParam(params.ids);
  const dropAuthor = Boolean(params.drop_author);

  if (ids.length === 0) {
    throw new Error('msg.forward requires at least one positive message ID in "ids".');
  }

  const src = await resolvePeerRecord(fromQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });
  const dst = await resolvePeerRecord(toQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      from: src.peer,
      to: dst.peer,
      ids,
      count: ids.length,
      drop_author: dropAuthor,
    };
  }

  const randomIds = ids.map(() =>
    toBigIntArg(BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000000)))
  );
  await src.client.invoke(
    new Api.messages.ForwardMessages({
      fromPeer: src.inputPeer as Api.TypeInputPeer,
      id: ids,
      randomId: randomIds,
      toPeer: dst.inputPeer as Api.TypeInputPeer,
      dropAuthor,
    })
  );

  return {
    ok: true,
    from: src.peer,
    to: dst.peer,
    ids,
    count: ids.length,
    drop_author: dropAuthor,
  };
}

export async function editMessageInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; peer: string; id: number; preview: string }> {
  const peerQuery = String(params.peer || 'me');
  const id = Number(params.id);
  const text = String(params.text || '');
  if (!Number.isInteger(id) || id <= 0) throw new Error('msg.edit requires a positive integer "id".');
  if (!text) throw new Error('msg.edit requires non-empty "text".');

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });
  const preview = compactTextPreview(text, 80);
  if (dryRun) {
    return { ok: true, dry_run: true, peer: target.peer, id, preview };
  }

  await target.client.invoke(
    new Api.messages.EditMessage({
      peer: target.inputPeer as Api.TypeInputPeer,
      id,
      message: text,
    })
  );
  return { ok: true, peer: target.peer, id, preview };
}

export async function pinMessageInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; peer: string; id: number; unpin: boolean }> {
  const peerQuery = String(params.peer || 'me');
  const id = Number(params.id);
  const unpin = Boolean(params.unpin);
  const silent = params.silent !== false;
  if (!Number.isInteger(id) || id <= 0) throw new Error('msg.pin requires a positive integer "id".');

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });
  if (dryRun) {
    return { ok: true, dry_run: true, peer: target.peer, id, unpin };
  }

  await target.client.invoke(
    new Api.messages.UpdatePinnedMessage({
      peer: target.inputPeer as Api.TypeInputPeer,
      id,
      unpin,
      silent,
    })
  );
  return { ok: true, peer: target.peer, id, unpin };
}

export async function reactToMessageInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; peer: string; id: number; emoji: string }> {
  const peerQuery = String(params.peer || 'me');
  const id = Number(params.id);
  const emoji = String(params.emoji || '').trim();
  if (!Number.isInteger(id) || id <= 0) throw new Error('msg.react requires a positive integer "id".');

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });
  if (dryRun) {
    return { ok: true, dry_run: true, peer: target.peer, id, emoji };
  }

  const reaction = emoji ? [new Api.ReactionEmoji({ emoticon: emoji })] : [];
  await target.client.invoke(
    new Api.messages.SendReaction({
      peer: target.inputPeer as Api.TypeInputPeer,
      msgId: id,
      reaction,
    })
  );
  return { ok: true, peer: target.peer, id, emoji };
}

export async function deleteMessagesInPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{
  ok: true;
  dry_run?: boolean;
  peer: string;
  title: string;
  method: 'channels.deleteMessages' | 'messages.deleteMessages';
  ids: number[];
  preview?: CompactMessageSummary[];
}> {
  const peerQuery = String(params.peer || 'me');
  const ids = normalizeIdsParam(params.ids);
  if (ids.length === 0) {
    throw new Error('msg.delete requires at least one positive message ID in "ids".');
  }

  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });
  const kind = selectDeleteMessagesKind(target.peerKind);
  const method = kind === 'channel' ? 'channels.deleteMessages' : 'messages.deleteMessages';

  if (dryRun) {
    const fetched = await target.client.getMessages(target.inputPeer, { ids: ids.slice(0, 25) });
    const preview = fetched
      .filter((m): m is Api.Message => m instanceof Api.Message)
      .map(summarizeMessage);
    return {
      ok: true,
      dry_run: true,
      peer: target.peer,
      title: target.title,
      method,
      ids,
      preview,
    };
  }

  if (kind === 'channel') {
    await target.client.invoke(
      new Api.channels.DeleteMessages({
        channel: target.inputPeer as Api.TypeInputChannel,
        id: ids,
      })
    );
  } else {
    await target.client.invoke(
      new Api.messages.DeleteMessages({
        id: ids,
        revoke: true,
      })
    );
  }

  return {
    ok: true,
    peer: target.peer,
    title: target.title,
    method,
    ids,
  };
}

export async function setDialogUnreadFlag(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; peer: string; title: string; unread: boolean }> {
  const peerQuery = String(params.peer || '');
  const unread = params.unread !== false;
  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });
  if (dryRun) {
    return { ok: true, dry_run: true, peer: target.peer, title: target.title, unread };
  }

  await target.client.invoke(
    new Api.messages.MarkDialogUnread({
      peer: new Api.InputDialogPeer({ peer: target.inputPeer as Api.TypeInputPeer }),
      unread,
    })
  );
  return { ok: true, peer: target.peer, title: target.title, unread };
}

export async function setPeerFolderId(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; peer: string; title: string; folder_id: number }> {
  const peerQuery = String(params.peer || '');
  const folderId = Number(params.folder_id ?? 1);
  if (!Number.isInteger(folderId) || folderId < 0 || folderId > 255) {
    throw new Error('chat.folder requires integer folder_id between 0 and 255 (0=unarchive, 1=archive).');
  }
  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });
  if (dryRun) {
    return { ok: true, dry_run: true, peer: target.peer, title: target.title, folder_id: folderId };
  }

  await target.client.invoke(
    new Api.folders.EditPeerFolders({
      folderPeers: [
        new Api.InputFolderPeer({
          peer: target.inputPeer as Api.TypeInputPeer,
          folderId,
        }),
      ],
    })
  );
  return { ok: true, peer: target.peer, title: target.title, folder_id: folderId };
}

export async function joinChatOrInvite(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; peer: string; peerId: string; title: string }> {
  const rawTarget = String(params.target || '').trim();
  if (!rawTarget) throw new Error('chat.join requires a @username or invite link/hash.');

  const inviteMatch = rawTarget.match(/(?:t\.me|telegram\.me)\/(?:\+|joinchat\/)([A-Za-z0-9_-]+)/i);
  const hashOnly = /^[A-Za-z0-9_-]{12,}$/.test(rawTarget) && !rawTarget.startsWith('@') && !rawTarget.includes('/');
  const inviteHash = inviteMatch ? inviteMatch[1] : hashOnly ? rawTarget : null;

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      peer: rawTarget,
      peerId: rawTarget,
      title: inviteHash ? `Invite (${inviteHash.slice(0, 6)}...)` : rawTarget,
    };
  }

  const { client } = await getOrConnectClient(
    pool,
    typeof params.account === 'string' ? params.account : undefined
  );

  if (inviteHash) {
    const res = (await client.invoke(new Api.messages.ImportChatInvite({ hash: inviteHash }))) as {
      chats?: Array<{ id?: unknown; title?: string; className?: string }>;
    };
    const chat = res.chats?.[0];
    const pid = chat ? extractNumericPeerId(chat, false, rawTarget) : rawTarget;
    return {
      ok: true,
      peer: pid,
      peerId: pid,
      title: chat?.title || rawTarget,
    };
  }

  const entity = await client.getEntity(rawTarget);
  const inputChannel = await client.getInputEntity(entity);
  await client.invoke(new Api.channels.JoinChannel({ channel: inputChannel as unknown as Api.TypeInputChannel }));
  const pid = extractNumericPeerId(entity, false, rawTarget);
  return {
    ok: true,
    peer: pid,
    peerId: pid,
    title: formatEntityLabel(entity, rawTarget),
  };
}

export async function leaveChatPeer(
  params: Record<string, unknown>,
  pool: Map<string, TelegramClient>,
  dryRun: boolean
): Promise<{ ok: true; dry_run?: boolean; peer: string; title: string; type: ResolvedPeerType }> {
  const peerQuery = String(params.peer || '');
  const target = await resolvePeerRecord(peerQuery, pool, {
    account: typeof params.account === 'string' ? params.account : undefined,
  });

  if (dryRun) {
    return {
      ok: true,
      dry_run: true,
      peer: target.peer,
      title: target.title,
      type: target.type,
    };
  }

  if (target.peerKind === 'channel') {
    await target.client.invoke(
      new Api.channels.LeaveChannel({ channel: target.inputPeer as Api.TypeInputChannel })
    );
  } else if (target.type === 'group') {
    const me = await target.client.getMe();
    const rawChatId = String(target.peer).replace(/^-+/, '');
    await target.client.invoke(
      new Api.messages.DeleteChatUser({
        chatId: toBigIntArg(rawChatId),
        userId: await target.client.getInputEntity(me),
      })
    );
  } else {
    throw new Error(`Cannot leave a "${target.type}" peer.`);
  }

  return {
    ok: true,
    peer: target.peer,
    title: target.title,
    type: target.type,
  };
}
