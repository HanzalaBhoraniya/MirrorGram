import type { Command } from 'commander';
import readline from 'readline';
import { Api, type TelegramClient } from 'telegram';
import packageJson from '../../../package.json' with { type: 'json' };
import { maskPhone } from '../../../server/paths.ts';
import {
  accountDisplayName,
  ensureConnected,
  forceDisconnectTelegramClient,
} from '../../../server/telegramClient.ts';
import { callAiChat, resolveAiConfig } from '../../core/ai_client.ts';
import { connectAccountClient } from '../../core/broadcaster.ts';
import { loadMirrorGramConfig } from '../../core/config.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import { resolveGlobalOptions } from '../../core/output.ts';
import {
  normalizeDialogItem,
  resolveCliActiveAccount,
  type DialogCategory,
  type RawDialogLike,
} from '../../core/qol.ts';
import { resolveChannelTarget } from '../../core/resolver.ts';
import { ensureSafeOutputDir } from '../../core/safe_paths.ts';
import {
  deleteMessagesInPeer,
  editMessageInPeer,
  forwardMessagesBetweenPeers,
  readMessagesInPeer,
  resolvePeerRecord,
  scanMessageRangeInPeer,
  setDialogUnreadFlag,
} from '../../core/tg_primitives.ts';
import { runDownloadWithOptions } from '../download/run.ts';
import { summarizeMessagesMapReduce, type DigestSourceMessage } from '../ai/digest.ts';

const MCP_MULTI_ACCOUNT_ERROR =
  'Multiple Telegram accounts connected. Call list_accounts to discover them and pass the `account` tool argument (e.g. display name, @username, or phone).';

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface McpServerOptions {
  allowSend?: boolean;
  defaultAccount?: string;
  version?: string;
  configPath?: string;
  ignoreConfig?: boolean;
}

const WRITE_ONLY_TOOL_NAMES = new Set([
  'send_message',
  'mark_read',
  'edit_message',
  'delete_message',
  'forward_message',
  'download_media',
]);

export function buildMcpToolsList(allowSend: boolean): McpToolDefinition[] {
  const tools: McpToolDefinition[] = [
    {
      name: 'list_accounts',
      description: 'List connected Telegram accounts (display name, @username, masked phone, last4, health status; zero secrets). Use these values for the `account` argument on other tools.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
    },
    {
      name: 'list_channels',
      description: 'List saved Telegram channels in the local MirrorGram database.',
      inputSchema: {
        type: 'object',
        properties: {
          role: { type: 'string', enum: ['source', 'destination'], description: 'Optional role filter' },
        },
      },
    },
    {
      name: 'resolve_peer',
      description: 'Resolve a Telegram user, DM, @username, group, channel, t.me link, or "me" (Saved Messages) into peer metadata.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Peer title, ID, @username, t.me link, or "me"' },
          account: { type: 'string', description: 'Optional Telegram account selector (from list_accounts)' },
        },
        required: ['query'],
      },
    },
    {
      name: 'list_unread',
      description: 'List unread Telegram dialogs for the active account.',
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['all', 'dm', 'group', 'channel', 'bot'] },
          limit: { type: 'number', description: 'Maximum dialogs to return (default 25)' },
          account: { type: 'string', description: 'Optional Telegram account selector (from list_accounts)' },
        },
      },
    },
    {
      name: 'search_messages',
      description: 'Search indexed Telegram messages and voice transcripts using local FTS5/keyword search.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Search query string' },
          chat_id: { type: 'string', description: 'Optional marked channel ID to scope search' },
          limit: { type: 'number', description: 'Maximum hits (default 15)' },
        },
        required: ['query'],
      },
    },
    {
      name: 'read_messages',
      description: 'Read specific message IDs, latest N messages, or scan an ID range (with byte totals) from a Telegram peer.',
      inputSchema: {
        type: 'object',
        properties: {
          peer: { type: 'string', description: 'Peer ID, @username, t.me link, title, or "me"' },
          ids: { type: 'array', items: { type: 'number' }, description: 'Specific message IDs (max 25)' },
          limit: { type: 'number', description: 'Latest N messages when ids/range omitted (default 15)' },
          from_id: { type: 'number', description: 'Start message ID for range scan (sets scan_range mode)' },
          to_id: { type: 'number', description: 'End message ID for range scan' },
          scan_range: { type: 'boolean', description: 'Use compact range scanner with exact byte totals' },
          aggregate_only: { type: 'boolean', description: 'Return compact type counts & date range only' },
          account: { type: 'string', description: 'Optional Telegram account selector (from list_accounts)' },
        },
        required: ['peer'],
      },
    },
    {
      name: 'get_recent_messages',
      description: 'Get recent messages for a saved channel or chat from the local archive or live Telegram.',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'Channel ID, @username, t.me link, or title' },
          limit: { type: 'number', description: 'Maximum messages to fetch (default 20)' },
          source: { type: 'string', enum: ['local', 'telegram'], description: 'Default: local' },
          account: { type: 'string', description: 'Optional Telegram account selector (from list_accounts) for source="telegram"' },
        },
        required: ['channel'],
      },
    },
    {
      name: 'get_transcript',
      description: 'Retrieve cached speech-to-text transcript for a Telegram message.',
      inputSchema: {
        type: 'object',
        properties: {
          chat_id: { type: 'string', description: 'Chat ID (or "local")' },
          msg_id: { type: 'number', description: 'Message ID' },
        },
        required: ['chat_id', 'msg_id'],
      },
    },
    {
      name: 'ai_ask',
      description: 'Answer a question grounded strictly in the local indexed Telegram archive and cached voice transcripts.',
      inputSchema: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'Natural-language question' },
          chat_id: { type: 'string', description: 'Optional channel/chat ID to scope retrieval' },
          limit: { type: 'number', description: 'Max archive context snippets (default 12)' },
        },
        required: ['question'],
      },
    },
    {
      name: 'draft_reply',
      description: 'Draft a suggested reply locally using configured Gemini AI without sending anything.',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'Optional channel/chat for archive context' },
          context: { type: 'string', description: 'Message or thread text being replied to' },
          instruction: { type: 'string', description: 'Tone or goal for the reply draft' },
        },
        required: ['instruction'],
      },
    },
    {
      name: 'ai_digest',
      description: 'Generate an AI digest brief from locally indexed messages for a channel.',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'Saved channel ID, @username, or title' },
          limit: { type: 'number', description: 'Maximum messages to include (default 50)' },
          lang: { type: 'string', description: 'Optional target output language' },
        },
        required: ['channel'],
      },
    },
  ];

  if (allowSend) {
    tools.push(
      {
        name: 'send_message',
        description:
          'Send a text message to a Telegram user/channel/Saved Messages ("me"). Enabled ONLY because --allow-send was passed.',
        inputSchema: {
          type: 'object',
          properties: {
            target: { type: 'string', description: 'Target ("me", @username, numeric ID, or saved channel)' },
            message: { type: 'string', description: 'Message text to send' },
            reply_to_msg_id: { type: 'number', description: 'Optional message ID to reply to' },
            account: { type: 'string', description: 'Optional Telegram account selector (from list_accounts)' },
          },
          required: ['target', 'message'],
        },
      },
      {
        name: 'mark_read',
        description: 'Mark a Telegram dialog as read (unread: false) or unread (unread: true). Requires --allow-send.',
        inputSchema: {
          type: 'object',
          properties: {
            peer: { type: 'string', description: 'Peer ID, @username, title, or "me"' },
            unread: { type: 'boolean', description: 'false to mark read (default), true to mark unread' },
            account: { type: 'string', description: 'Optional Telegram account selector (from list_accounts)' },
          },
          required: ['peer'],
        },
      },
      {
        name: 'edit_message',
        description: 'Edit the text/caption of an outgoing or permitted Telegram message. Requires --allow-send.',
        inputSchema: {
          type: 'object',
          properties: {
            peer: { type: 'string', description: 'Peer ID, @username, title, or "me"' },
            id: { type: 'number', description: 'Message ID to edit' },
            message: { type: 'string', description: 'Replacement message text' },
            account: { type: 'string', description: 'Optional Telegram account selector (from list_accounts)' },
          },
          required: ['peer', 'id', 'message'],
        },
      },
      {
        name: 'forward_message',
        description: 'Forward or copy (drop_author: true) specific message IDs between Telegram peers. Requires --allow-send.',
        inputSchema: {
          type: 'object',
          properties: {
            from: { type: 'string', description: 'Source peer ID, @username, title, or "me"' },
            to: { type: 'string', description: 'Destination peer ID, @username, title, or "me"' },
            ids: { type: 'array', items: { type: 'number' }, description: 'Message IDs to forward' },
            drop_author: { type: 'boolean', description: 'Copy without forwarded-from header' },
            account: { type: 'string', description: 'Optional Telegram account selector (from list_accounts)' },
          },
          required: ['from', 'to', 'ids'],
        },
      },
      {
        name: 'delete_message',
        description: 'Delete specific message IDs. Defaults to dry-run preview unless confirm: true is explicitly passed. Requires --allow-send.',
        inputSchema: {
          type: 'object',
          properties: {
            peer: { type: 'string', description: 'Peer ID, @username, title, or "me"' },
            ids: { type: 'array', items: { type: 'number' }, description: 'Message IDs to delete' },
            confirm: { type: 'boolean', description: 'Must be true to execute deletion; otherwise returns dry-run preview' },
            account: { type: 'string', description: 'Optional Telegram account selector (from list_accounts)' },
          },
          required: ['peer', 'ids'],
        },
      },
      {
        name: 'download_media',
        description: 'Download Telegram media locally to a safe folder. Defaults to dry-run preview unless confirm: true is passed. Requires --allow-send.',
        inputSchema: {
          type: 'object',
          properties: {
            source: { type: 'string', description: 'Source channel ID, @username, t.me link, or title' },
            from: { type: 'string', description: 'Optional start message ID or t.me link' },
            to: { type: 'string', description: 'Optional end message ID or t.me link' },
            dir: { type: 'string', description: 'Destination folder path' },
            output: { type: 'string', description: 'Optional output path template (e.g. %(id)s_%(title)s.%(ext)s)' },
            preserve_names: { type: 'boolean', description: 'Keep original titles via %(id)s_%(title)s.%(ext)s' },
            types: { type: 'string', description: 'Optional media type filter (e.g. video,photo,doc)' },
            threads: { type: 'number', description: 'Parallel workers (1-8, default 4)' },
            confirm: { type: 'boolean', description: 'Must be true to download files; otherwise returns dry-run preview' },
            account: { type: 'string', description: 'Optional Telegram account selector (from list_accounts)' },
          },
          required: ['source'],
        },
      }
    );
  }

  return tools;
}

export function parseStrictPositiveInt(
  raw: unknown,
  fieldName: string,
  opts: { min?: number; max?: number; defaultValue?: number } = {}
): { ok: true; value: number } | { ok: false; error: string } {
  const min = opts.min ?? 1;
  if (raw === undefined || raw === null || raw === '') {
    if (opts.defaultValue !== undefined) {
      return { ok: true, value: opts.defaultValue };
    }
    return { ok: false, error: `${fieldName} must be a positive integer.` };
  }
  let n: number;
  if (typeof raw === 'number') {
    n = raw;
  } else if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/^#/, '');
    if (!cleaned) {
      return { ok: false, error: `${fieldName} must be a positive integer.` };
    }
    n = Number(cleaned);
  } else {
    return { ok: false, error: `${fieldName} must be a positive integer.` };
  }
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    return { ok: false, error: `${fieldName} must be an integer (got ${String(raw)}).` };
  }
  if (n < min) {
    return { ok: false, error: `${fieldName} must be >= ${min} (got ${n}).` };
  }
  if (opts.max !== undefined && n > opts.max) {
    return { ok: false, error: `${fieldName} must be <= ${opts.max} (got ${n}).` };
  }
  return { ok: true, value: n };
}

export function formatAiAskContext(
  hits: Array<{ chat_title?: string | null; chat_id: string; msg_id: number; date_iso?: string | null; text_content: string }>
): string {
  return hits
    .map((h) => `[#${h.msg_id}] (${h.chat_title || h.chat_id} ${h.date_iso || ''}) ${h.text_content}`)
    .join('\n');
}

export function parseDownloadMediaOutput(rawOut: string, dryRun: boolean): Record<string, unknown> {
  const trimmed = rawOut.trim();
  if (!trimmed) {
    return {
      ok: true,
      dry_run: dryRun,
      ...(dryRun ? { hint: 'Dry-run preview only. Pass confirm: true to download.' } : {}),
    };
  }
  const tryParseObject = (text: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return null;
    } catch {
      return null;
    }
  };
  const direct = tryParseObject(trimmed);
  if (direct) {
    return dryRun
      ? { ...direct, hint: 'Dry-run preview only. Pass confirm: true to download.' }
      : direct;
  }
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    const sliced = tryParseObject(trimmed.slice(firstBrace, lastBrace + 1));
    if (sliced) {
      return dryRun
        ? { ...sliced, hint: 'Dry-run preview only. Pass confirm: true to download.' }
        : sliced;
    }
  }
  const lastLine = trimmed.split(/\r?\n/).filter(Boolean).pop() || '';
  const tailParsed = tryParseObject(lastLine);
  if (tailParsed) {
    return dryRun
      ? { ...tailParsed, hint: 'Dry-run preview only. Pass confirm: true to download.' }
      : tailParsed;
  }
  return { ok: true, dry_run: dryRun, raw: trimmed.slice(0, 1000) };
}

function asToolTextResult(data: unknown, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    isError,
  };
}

async function withMcpClientPool<T>(fn: (pool: Map<string, TelegramClient>) => Promise<T>): Promise<T> {
  const pool = new Map<string, TelegramClient>();
  try {
    return await fn(pool);
  } finally {
    await Promise.allSettled([...pool.values()].map((client) => forceDisconnectTelegramClient(client)));
    pool.clear();
  }
}

export function createMcpServerHandler(options: McpServerOptions = {}) {
  const allowSend = Boolean(options.allowSend);
  const pkgVersion =
    typeof packageJson?.version === 'string' && packageJson.version.trim()
      ? packageJson.version.trim()
      : '1.0.0';
  const version = (options.version && options.version.trim()) || pkgVersion;
  const defaultAccount =
    typeof options.defaultAccount === 'string' && options.defaultAccount.trim()
      ? options.defaultAccount.trim()
      : undefined;
  const resolveAccountSelector = (args: Record<string, unknown>): string | undefined =>
    typeof args.account === 'string' && args.account.trim() ? args.account.trim() : defaultAccount;
  const resolveMcpAccount = (args: Record<string, unknown>) =>
    resolveCliActiveAccount(resolveAccountSelector(args), false, 'Select Telegram account:', {
      multiAccountError: MCP_MULTI_ACCOUNT_ERROR,
    });
  const resolveMcpAccountParam = async (args: Record<string, unknown>): Promise<string> => {
    const acc = await resolveMcpAccount(args);
    return acc.phone;
  };
  const accountLocks = new Map<string, Promise<void>>();
  const withAccountLock = async <T>(accountKey: string, fn: () => Promise<T>): Promise<T> => {
    const prev = accountLocks.get(accountKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = prev.then(() => next);
    accountLocks.set(accountKey, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (accountLocks.get(accountKey) === chained) {
        accountLocks.delete(accountKey);
      }
    }
  };
  const tools = buildMcpToolsList(allowSend);

  const resolveChatIdFromInput = (input: string): string => {
    const resolved = resolveChannelTarget(input);
    if (resolved.matched) return String(resolved.channel.channel_id);
    if (resolved.parsed.kind === 'id') return String(resolved.parsed.markedId);
    return input.trim();
  };

  const executeTool = async (name: string, args: Record<string, unknown>) => {
    await initializeCoreStorage();

    if (name === 'list_accounts') {
      const raw = db.listAccountsRaw();
      const accounts = raw.map((a) => {
        const digits = String(a.phone || '').replace(/\D/g, '');
        return {
          display_name: accountDisplayName(a),
          username: a.username ? `@${String(a.username).replace(/^@+/, '')}` : null,
          masked_phone: maskPhone(a.phone),
          phone_last4: digits.length >= 4 ? digits.slice(-4) : null,
          status: a.decryption_error
            ? 'decryption_error'
            : a.session_string && a.session_string.trim()
              ? a.account_status || 'active'
              : 'missing_session',
        };
      });
      return asToolTextResult({ count: accounts.length, accounts });
    }

    if (name === 'list_channels') {
      const role =
        args.role === 'source' || args.role === 'destination' ? args.role : undefined;
      const filtered = db.listChannelsRaw(role);
      return asToolTextResult({ count: filtered.length, channels: filtered });
    }

    if (name === 'resolve_peer') {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) {
        return asToolTextResult({ error: 'Missing required "query" string parameter.' }, true);
      }
      const accountPhone = await resolveMcpAccountParam(args);
      const res = await withAccountLock(accountPhone, () =>
        withMcpClientPool(async (pool) => {
          const target = await resolvePeerRecord(query, pool, { account: accountPhone });
          return {
            peer: target.peer,
            title: target.title,
            type: target.type,
            username: target.username ? `@${String(target.username).replace(/^@+/, '')}` : null,
          };
        })
      );
      return asToolTextResult(res);
    }

    if (name === 'search_messages') {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) {
        return asToolTextResult({ error: 'Missing required "query" string parameter.' }, true);
      }
      const chatId = typeof args.chat_id === 'string' && args.chat_id.trim()
        ? resolveChatIdFromInput(args.chat_id)
        : undefined;
      const limitParsed = parseStrictPositiveInt(args.limit, 'limit', {
        min: 1,
        max: 50,
        defaultValue: 15,
      });
      if (!limitParsed.ok) {
        return asToolTextResult({ error: limitParsed.error }, true);
      }
      const hits = db.searchAiArchive(query, { chatId, limit: limitParsed.value });
      return asToolTextResult({ query, count: hits.length, hits });
    }

    if (name === 'read_messages') {
      const peer = typeof args.peer === 'string' ? args.peer.trim() : '';
      if (!peer) {
        return asToolTextResult({ error: 'Missing required "peer" string parameter.' }, true);
      }
      const rawFrom = args.from_id ?? args.fromId;
      const rawTo = args.to_id ?? args.toId;
      const useScanRange =
        Boolean(args.scan_range) || rawFrom !== undefined || rawTo !== undefined;

      if (useScanRange) {
        const fromParsed = parseStrictPositiveInt(rawFrom, 'from_id', { min: 1 });
        if (!fromParsed.ok) {
          return asToolTextResult({ error: fromParsed.error }, true);
        }
        let toId: number | undefined;
        if (rawTo !== undefined && rawTo !== null && rawTo !== '') {
          const toParsed = parseStrictPositiveInt(rawTo, 'to_id', { min: 1 });
          if (!toParsed.ok) {
            return asToolTextResult({ error: toParsed.error }, true);
          }
          if (toParsed.value < fromParsed.value) {
            return asToolTextResult(
              { error: `from_id (${fromParsed.value}) must be <= to_id (${toParsed.value}).` },
              true
            );
          }
          toId = toParsed.value;
        }
        const limitParsed = parseStrictPositiveInt(args.limit, 'limit', {
          min: 1,
          max: 500,
          defaultValue: toId !== undefined ? Math.min(500, Math.max(1, toId - fromParsed.value + 1)) : 250,
        });
        if (!limitParsed.ok) {
          return asToolTextResult({ error: limitParsed.error }, true);
        }
        const accountPhone = await resolveMcpAccountParam(args);
        const res = await withAccountLock(accountPhone, () =>
          withMcpClientPool((pool) =>
            scanMessageRangeInPeer(
              {
                peer,
                fromId: fromParsed.value,
                toId,
                maxMessages: limitParsed.value,
                aggregate_only: Boolean(args.aggregate_only),
                account: accountPhone,
              },
              pool
            )
          )
        );
        return asToolTextResult(res);
      }

      const limitParsed = parseStrictPositiveInt(args.limit, 'limit', {
        min: 1,
        max: 100,
        defaultValue: 15,
      });
      if (!limitParsed.ok) {
        return asToolTextResult({ error: limitParsed.error }, true);
      }
      const accountPhone = await resolveMcpAccountParam(args);
      const res = await withAccountLock(accountPhone, () =>
        withMcpClientPool((pool) =>
          readMessagesInPeer(
            {
              peer,
              ids: args.ids,
              limit: limitParsed.value,
              aggregate_only: Boolean(args.aggregate_only),
              account: accountPhone,
            },
            pool
          )
        )
      );
      return asToolTextResult(res);
    }

    if (name === 'get_transcript') {
      const chatId = typeof args.chat_id === 'string' ? args.chat_id.trim() : '';
      const msgId = Number(args.msg_id);
      if (!chatId || !Number.isInteger(msgId)) {
        return asToolTextResult({ error: 'Require string chat_id and integer msg_id.' }, true);
      }
      const tr = db.getAiTranscript(chatId, msgId);
      if (!tr) {
        return asToolTextResult({ found: false, chat_id: chatId, msg_id: msgId });
      }
      return asToolTextResult({ found: true, transcript: tr });
    }

    if (name === 'ai_ask') {
      const question = typeof args.question === 'string' ? args.question.trim() : '';
      if (!question) {
        return asToolTextResult({ error: 'Missing required "question" string.' }, true);
      }
      const chatId = typeof args.chat_id === 'string' && args.chat_id.trim()
        ? resolveChatIdFromInput(args.chat_id)
        : undefined;
      const limitParsed = parseStrictPositiveInt(args.limit, 'limit', {
        min: 1,
        max: 30,
        defaultValue: 12,
      });
      if (!limitParsed.ok) {
        return asToolTextResult({ error: limitParsed.error }, true);
      }
      const hits = db.searchAiArchive(question, { chatId, limit: limitParsed.value });
      const contextText = formatAiAskContext(hits);
      const aiConfig = resolveAiConfig({
        configPath: options.configPath,
        ignoreConfig: options.ignoreConfig,
      });
      const res = await callAiChat({
        config: aiConfig,
        temperature: 0.2,
        maxTokens: 700,
        messages: [
          {
            role: 'system',
            content:
              'Answer concisely using ONLY the provided local Telegram archive snippets. Cite the exact [#<msg_id>] label shown before each snippet (e.g. [#3]). If not found in snippets, say so honestly.',
          },
          {
            role: 'user',
            content: `Question: ${question}\n\nArchive snippets (${hits.length}):\n${contextText || '(none)'}`,
          },
        ],
      });
      return asToolTextResult({
        answer: res.text,
        sources_count: hits.length,
        sources: hits.slice(0, 8).map((h) => ({ chat_id: h.chat_id, msg_id: h.msg_id })),
        provider: res.provider,
        model: res.model,
      });
    }

    if (name === 'get_recent_messages') {
      const chanInput = typeof args.channel === 'string' ? args.channel.trim() : '';
      if (!chanInput) {
        return asToolTextResult({ error: 'Missing required "channel" string.' }, true);
      }
      const limitParsed = parseStrictPositiveInt(args.limit, 'limit', {
        min: 1,
        max: 100,
        defaultValue: 20,
      });
      if (!limitParsed.ok) {
        return asToolTextResult({ error: limitParsed.error }, true);
      }
      const limit = limitParsed.value;
      const sourceMode = args.source === 'telegram' ? 'telegram' : 'local';

      if (sourceMode === 'local') {
        const chatId = resolveChatIdFromInput(chanInput);
        const rows = db.getRecentAiArchiveMessages(chatId, limit);
        return asToolTextResult({ source: 'local', chat_id: chatId, count: rows.length, messages: rows });
      }

      const accountPhone = await resolveMcpAccountParam(args);
      const result = await withAccountLock(accountPhone, () =>
        withMcpClientPool(async (pool) => {
          const target = await resolvePeerRecord(chanInput, pool, { account: accountPhone });
          const msgs: Array<{ id: number; date: string; text: string }> = [];
          for await (const m of target.client.iterMessages(target.inputPeer, { limit })) {
            if (!(m instanceof Api.Message)) continue;
            msgs.push({
              id: m.id,
              date: m.date ? new Date(m.date * 1000).toISOString() : '',
              text: m.message || '',
            });
          }
          return {
            source: 'telegram',
            peer: target.peer,
            title: target.title,
            count: msgs.length,
            messages: msgs,
          };
        })
      );
      return asToolTextResult(result);
    }

    if (name === 'list_unread') {
      const typeFilter = (typeof args.type === 'string' ? args.type : 'all') as DialogCategory | 'all';
      const limitParsed = parseStrictPositiveInt(args.limit, 'limit', {
        min: 1,
        max: 100,
        defaultValue: 25,
      });
      if (!limitParsed.ok) {
        return asToolTextResult({ error: limitParsed.error }, true);
      }
      const limit = limitParsed.value;
      const account = await resolveMcpAccount(args);
      return await withAccountLock(account.phone, async () => {
        const { client } = await connectAccountClient(account);
        try {
          await ensureConnected(client);
          const rawDialogs = (await client.getDialogs({ limit: 300 })) as unknown as RawDialogLike[];
          const unread = rawDialogs
            .map((d) => normalizeDialogItem(d))
            .filter((d): d is NonNullable<typeof d> => d !== null)
            .filter((d) => d.unreadCount > 0)
            .filter((d) => (typeFilter === 'all' ? true : d.type === typeFilter))
            .slice(0, limit)
            .map((d) => ({
              id: d.id,
              title: d.title,
              username: d.username ? `@${d.username}` : null,
              type: d.type,
              unread_count: d.unreadCount,
              muted: d.muted,
              preview: d.lastMessageText,
            }));
          return asToolTextResult({ count: unread.length, dialogs: unread });
        } finally {
          await forceDisconnectTelegramClient(client);
        }
      });
    }

    if (name === 'draft_reply') {
      const instruction = typeof args.instruction === 'string' ? args.instruction.trim() : '';
      if (!instruction) {
        return asToolTextResult({ error: 'Missing required "instruction" string.' }, true);
      }
      const context = typeof args.context === 'string' ? args.context.trim() : '';
      const channel = typeof args.channel === 'string' ? args.channel.trim() : '';
      let recentSnippet = '';
      if (channel) {
        const chatId = resolveChatIdFromInput(channel);
        const recent = db.getRecentAiArchiveMessages(chatId, 8);
        recentSnippet = recent.map((m) => `#${m.msg_id}: ${m.text_content}`).join('\n');
      }
      const aiConfig = resolveAiConfig({
        configPath: options.configPath,
        ignoreConfig: options.ignoreConfig,
      });
      const res = await callAiChat({
        config: aiConfig,
        temperature: 0.3,
        maxTokens: 500,
        messages: [
          {
            role: 'system',
            content:
              'Draft a clear, natural Telegram reply. Output ONLY the draft message text ready for human review.',
          },
          {
            role: 'user',
            content: [
              `Instruction: ${instruction}`,
              context ? `Incoming context:\n${context}` : '',
              recentSnippet ? `Recent channel context:\n${recentSnippet}` : '',
            ]
              .filter(Boolean)
              .join('\n\n'),
          },
        ],
      });
      return asToolTextResult({
        draft: res.text,
        sent: false,
        provider: res.provider,
        model: res.model,
      });
    }

    if (name === 'ai_digest') {
      const channel = typeof args.channel === 'string' ? args.channel.trim() : '';
      if (!channel) {
        return asToolTextResult({ error: 'Missing required "channel" string.' }, true);
      }
      const limitParsed = parseStrictPositiveInt(args.limit, 'limit', {
        min: 1,
        max: 200,
        defaultValue: 50,
      });
      if (!limitParsed.ok) {
        return asToolTextResult({ error: limitParsed.error }, true);
      }
      const limit = limitParsed.value;
      const lang = typeof args.lang === 'string' ? args.lang.trim() : undefined;
      const chatId = resolveChatIdFromInput(channel);
      const rows = db.getRecentAiArchiveMessages(chatId, limit).reverse();
      const digestMsgs: DigestSourceMessage[] = rows.map((r) => ({
        chatId: r.chat_id,
        chatTitle: r.chat_title || r.chat_id,
        msgId: r.msg_id,
        dateIso: r.date_iso,
        senderName: r.sender_name || 'Member',
        text: r.text_content,
      }));
      const aiConfig = resolveAiConfig({
        configPath: options.configPath,
        ignoreConfig: options.ignoreConfig,
      });
      const digest = await summarizeMessagesMapReduce({
        messages: digestMsgs,
        targetLanguage: lang,
        config: aiConfig,
      });
      return asToolTextResult(digest);
    }

    if (WRITE_ONLY_TOOL_NAMES.has(name) && !allowSend) {
      return asToolTextResult(
        { error: `${name} is disabled. Start MCP server with --allow-send to enable.` },
        true
      );
    }

    if (name === 'send_message') {
      const target = typeof args.target === 'string' ? args.target.trim() : '';
      const message = typeof args.message === 'string' ? args.message : '';
      const replyTo = typeof args.reply_to_msg_id === 'number' ? args.reply_to_msg_id : undefined;
      if (!target || !message.trim()) {
        return asToolTextResult({ error: 'Require non-empty target and message.' }, true);
      }

      const account = await resolveMcpAccount(args);
      return await withAccountLock(account.phone, async () => {
        const { client } = await connectAccountClient(account);
        try {
          await ensureConnected(client);
          const sent = await client.sendMessage(target, {
            message,
            replyTo,
          });
          return asToolTextResult({ ok: true, sent_msg_id: sent.id, target });
        } finally {
          await forceDisconnectTelegramClient(client);
        }
      });
    }

    if (name === 'mark_read') {
      const peer = typeof args.peer === 'string' ? args.peer.trim() : '';
      if (!peer) {
        return asToolTextResult({ error: 'Missing required "peer" string.' }, true);
      }
      const accountPhone = await resolveMcpAccountParam(args);
      const res = await withAccountLock(accountPhone, () =>
        withMcpClientPool((pool) =>
          setDialogUnreadFlag({ peer, unread: args.unread === true, account: accountPhone }, pool, false)
        )
      );
      return asToolTextResult(res);
    }

    if (name === 'edit_message') {
      const peer = typeof args.peer === 'string' ? args.peer.trim() : '';
      const msgId = Number(args.id);
      const message = typeof args.message === 'string' ? args.message : '';
      if (!peer || !Number.isInteger(msgId) || !message.trim()) {
        return asToolTextResult({ error: 'Require peer, integer id, and non-empty message.' }, true);
      }
      const accountPhone = await resolveMcpAccountParam(args);
      const res = await withAccountLock(accountPhone, () =>
        withMcpClientPool((pool) =>
          editMessageInPeer({ peer, id: msgId, text: message, account: accountPhone }, pool, false)
        )
      );
      return asToolTextResult(res);
    }

    if (name === 'forward_message') {
      const from = typeof args.from === 'string' ? args.from.trim() : '';
      const to = typeof args.to === 'string' ? args.to.trim() : '';
      const ids = Array.isArray(args.ids) ? args.ids : [];
      if (!from || !to || ids.length === 0) {
        return asToolTextResult({ error: 'Require from, to, and non-empty ids array.' }, true);
      }
      const accountPhone = await resolveMcpAccountParam(args);
      const res = await withAccountLock(accountPhone, () =>
        withMcpClientPool((pool) =>
          forwardMessagesBetweenPeers(
            { from, to, ids, drop_author: Boolean(args.drop_author), account: accountPhone },
            pool,
            false
          )
        )
      );
      return asToolTextResult(res);
    }

    if (name === 'delete_message') {
      const peer = typeof args.peer === 'string' ? args.peer.trim() : '';
      const ids = Array.isArray(args.ids) ? args.ids : [];
      if (!peer || ids.length === 0) {
        return asToolTextResult({ error: 'Require peer and non-empty ids array.' }, true);
      }
      const dryRun = args.confirm !== true;
      const accountPhone = await resolveMcpAccountParam(args);
      const res = await withAccountLock(accountPhone, () =>
        withMcpClientPool((pool) =>
          deleteMessagesInPeer({ peer, ids, account: accountPhone }, pool, dryRun)
        )
      );
      return asToolTextResult(
        dryRun
          ? { ...res, hint: 'Dry-run preview only. Pass confirm: true to delete these messages.' }
          : res
      );
    }

    if (name === 'download_media') {
      const source = typeof args.source === 'string' ? args.source.trim() : '';
      if (!source) {
        return asToolTextResult({ error: 'Missing required "source" string.' }, true);
      }
      const dir = typeof args.dir === 'string' && args.dir.trim() ? args.dir.trim() : undefined;
      if (dir) {
        const dirCheck = ensureSafeOutputDir(dir, { dryRun: true });
        if (!dirCheck.ok) {
          return asToolTextResult({ error: dirCheck.error || 'Unsafe destination folder.' }, true);
        }
      }
      const dryRun = args.confirm !== true;
      const accountPhone = await resolveMcpAccountParam(args);
      const rawOut = await withAccountLock(accountPhone, async () => {
        const captured: string[] = [];
        const origWrite = process.stdout.write.bind(process.stdout);
        try {
          process.stdout.write = ((chunk: unknown) => {
            captured.push(String(chunk));
            return true;
          }) as typeof process.stdout.write;
          await runDownloadWithOptions(
            {
              source,
              from: args.from !== undefined ? String(args.from) : undefined,
              to: args.to !== undefined ? String(args.to) : undefined,
              dir,
              output: typeof args.output === 'string' ? args.output : undefined,
              preserveNames: Boolean(args.preserve_names),
              types: typeof args.types === 'string' ? args.types : undefined,
              threads: args.threads !== undefined ? String(args.threads) : undefined,
              accounts: accountPhone,
            },
            {
              json: true,
              yes: true,
              dryRun,
              color: false,
              noAnim: true,
              configPath: options.configPath,
              ignoreConfig: Boolean(options.ignoreConfig),
              config: loadMirrorGramConfig({
                configPath: options.configPath,
                ignoreConfig: Boolean(options.ignoreConfig),
              }),
            }
          );
        } finally {
          process.stdout.write = origWrite;
        }
        return captured.join('').trim();
      });
      return asToolTextResult(parseDownloadMediaOutput(rawOut, dryRun));
    }

    return asToolTextResult({ error: `Unknown tool: ${name}` }, true);
  };

  return async function handleJsonRpcMessage(req: JsonRpcRequest): Promise<JsonRpcResponse | null> {
    const isNotification = req.id === undefined;
    const id = req.id ?? null;

    if (req.method === 'notifications/initialized' || req.method === 'initialized') {
      return null;
    }

    if (req.method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: {
            name: 'mirrorgram',
            version,
          },
        },
      };
    }

    if (req.method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (req.method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: { tools },
      };
    }

    if (req.method === 'tools/call') {
      const toolName = typeof req.params?.name === 'string' ? req.params.name : '';
      const toolArgs =
        req.params?.arguments && typeof req.params.arguments === 'object'
          ? (req.params.arguments as Record<string, unknown>)
          : {};

      if (!toolName) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Missing required params.name for tools/call.' },
        };
      }

      if (WRITE_ONLY_TOOL_NAMES.has(toolName) && !allowSend) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32601,
            message: `Tool "${toolName}" is disabled in read-only mode. Pass --allow-send to enable.`,
          },
        };
      }

      if (!tools.some((t) => t.name === toolName)) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: -32601, message: `Tool not found: ${toolName}` },
        };
      }

      try {
        const result = await executeTool(toolName, toolArgs);
        if (isNotification) return null;
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        return {
          jsonrpc: '2.0',
          id,
          result: asToolTextResult(
            { error: err instanceof Error ? err.message : String(err) },
            true
          ),
        };
      }
    }

    if (isNotification) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${req.method}` },
    };
  };
}

function writeJsonLine(
  output: NodeJS.WritableStream,
  payload: JsonRpcResponse | JsonRpcResponse[]
): Promise<void> {
  const line = `${JSON.stringify(payload)}\n`;
  return new Promise<void>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve();
    };
    try {
      // Bound waiting on closed/mock pipes so queued JSON-RPC requests never stall
      timer = setTimeout(done, 250);
      if (typeof timer.unref === 'function') timer.unref();
      const ok = output.write(line, done);
      if (ok && output.write.length < 2) {
        done();
      }
    } catch {
      done();
    }
  });
}

export async function runMcpStdioLoop(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  handler: (req: JsonRpcRequest) => Promise<JsonRpcResponse | null>,
  options: { onError?: (err: unknown) => void; onShutdown?: () => Promise<void> | void } = {}
): Promise<void> {
  const rl = readline.createInterface({
    input,
    crlfDelay: Infinity,
  });

  await new Promise<void>((resolve) => {
    const queue: string[] = [];
    let draining = false;
    let inputClosed = false;
    let finished = false;

    const shutdown = async () => {
      if (finished) return;
      finished = true;
      try {
        await options.onShutdown?.();
      } catch {
        // Non-fatal shutdown hook failure
      }
      resolve();
    };

    const dispatchSingle = async (item: unknown): Promise<JsonRpcResponse | null> => {
      const req = item as JsonRpcRequest | null | undefined;
      if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
        return {
          jsonrpc: '2.0',
          id: (req && typeof req === 'object' ? req.id : null) ?? null,
          error: { code: -32600, message: 'Invalid Request.' },
        };
      }
      return await handler(req);
    };

    const processLine = async (trimmed: string) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        await writeJsonLine(output, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: invalid JSON line.' },
        });
        return;
      }

      if (Array.isArray(parsed)) {
        if (parsed.length === 0) {
          await writeJsonLine(output, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid Request: empty batch.' },
          });
          return;
        }
        const responses: JsonRpcResponse[] = [];
        for (const item of parsed) {
          const resp = await dispatchSingle(item);
          if (resp) responses.push(resp);
        }
        if (responses.length > 0) {
          await writeJsonLine(output, responses);
        }
        return;
      }

      const resp = await dispatchSingle(parsed);
      if (resp) {
        await writeJsonLine(output, resp);
      }
    };

    const pump = async () => {
      if (draining) return;
      draining = true;
      try {
        while (queue.length > 0) {
          const next = queue.shift()!;
          try {
            await processLine(next);
          } catch (err) {
            if (options.onError) {
              options.onError(err);
            } else {
              process.stderr.write(
                `[mirrorgram mcp] Internal error: ${err instanceof Error ? err.message : String(err)}\n`
              );
            }
          }
        }
      } finally {
        draining = false;
        if (inputClosed && queue.length === 0) {
          void shutdown();
        }
      }
    };

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      queue.push(trimmed);
      void pump();
    });

    rl.on('close', () => {
      inputClosed = true;
      if (!draining && queue.length === 0) {
        void shutdown();
      }
    });

    // Guard against custom Readable streams that emit 'end' without triggering rl 'close' immediately
    input.on('end', () => {
      setImmediate(() => {
        inputClosed = true;
        if (!draining && queue.length === 0) {
          void shutdown();
        }
      });
    });
  });
}

export async function executeMcpServe(
  cmdOpts: { allowSend?: boolean; account?: string },
  command: Command
): Promise<void> {
  const globalOpts = resolveGlobalOptions(command);
  await initializeCoreStorage();

  const rawCliVersion =
    command.parent?.parent?.version() || command.parent?.version() || command.version();
  const normalizedVersion =
    rawCliVersion && /^\d+\.\d+\.\d+/.test(rawCliVersion.trim())
      ? rawCliVersion.trim().split(/\s+/)[0]
      : undefined;

  const handler = createMcpServerHandler({
    allowSend: Boolean(cmdOpts.allowSend),
    defaultAccount: cmdOpts.account,
    version:
      normalizedVersion ||
      (typeof packageJson?.version === 'string' && packageJson.version.trim()
        ? packageJson.version.trim()
        : undefined),
    configPath: globalOpts.configPath,
    ignoreConfig: globalOpts.ignoreConfig,
  });

  if (globalOpts.dryRun) {
    const tools = buildMcpToolsList(Boolean(cmdOpts.allowSend));
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        dry_run: true,
        transport: 'stdio',
        allow_send: Boolean(cmdOpts.allowSend),
        default_account: cmdOpts.account || null,
        tools: tools.map((t) => t.name),
      })}\n`
    );
    return;
  }

  process.stderr.write(
    `[mirrorgram mcp] Stdio JSON-RPC 2.0 server ready (allowSend=${Boolean(cmdOpts.allowSend)})\n`
  );

  await runMcpStdioLoop(process.stdin, process.stdout, handler);
}
