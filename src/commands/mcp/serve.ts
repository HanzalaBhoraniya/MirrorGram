import type { Command } from 'commander';
import readline from 'readline';
import { Api } from 'telegram';
import packageJson from '../../../package.json' with { type: 'json' };
import { ensureConnected, resolveChannelForAccount } from '../../../server/telegramClient.ts';
import { callAiChat, resolveAiConfig } from '../../core/ai_client.ts';
import { connectAccountClient } from '../../core/broadcaster.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import { resolveGlobalOptions } from '../../core/output.ts';
import {
  normalizeDialogItem,
  resolveCliActiveAccount,
  type DialogCategory,
  type RawDialogLike,
} from '../../core/qol.ts';
import { resolveChannelTarget } from '../../core/resolver.ts';
import { summarizeMessagesMapReduce, type DigestSourceMessage } from '../ai/digest.ts';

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

export function buildMcpToolsList(allowSend: boolean): McpToolDefinition[] {
  const readTools: McpToolDefinition[] = [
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
      name: 'list_unread',
      description: 'List unread Telegram dialogs for the active account.',
      inputSchema: {
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['all', 'dm', 'group', 'channel', 'bot'] },
          limit: { type: 'number', description: 'Maximum dialogs to return (default 25)' },
          account: { type: 'string', description: 'Optional Telegram account selector (phone, @username, or display name)' },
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
      name: 'get_recent_messages',
      description: 'Get recent messages for a saved channel or chat from the local archive or live Telegram.',
      inputSchema: {
        type: 'object',
        properties: {
          channel: { type: 'string', description: 'Channel ID, @username, t.me link, or title' },
          limit: { type: 'number', description: 'Maximum messages to fetch (default 20)' },
          source: { type: 'string', enum: ['local', 'telegram'], description: 'Default: local' },
          account: { type: 'string', description: 'Optional Telegram account selector (phone, @username, or display name) for source="telegram"' },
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
    readTools.push({
      name: 'send_message',
      description:
        'Send a text message to a Telegram user/channel/Saved Messages ("me"). Enabled ONLY because --allow-send was passed.',
      inputSchema: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'Target ("me", @username, numeric ID, or saved channel)' },
          message: { type: 'string', description: 'Message text to send' },
          reply_to_msg_id: { type: 'number', description: 'Optional message ID to reply to' },
          account: { type: 'string', description: 'Optional Telegram account selector (phone, @username, or display name)' },
        },
        required: ['target', 'message'],
      },
    });
  }

  return readTools;
}

function asToolTextResult(data: unknown, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    isError,
  };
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
  const tools = buildMcpToolsList(allowSend);

  const resolveChatIdFromInput = (input: string): string => {
    const resolved = resolveChannelTarget(input);
    if (resolved.matched) return String(resolved.channel.channel_id);
    if (resolved.parsed.kind === 'id') return String(resolved.parsed.markedId);
    return input.trim();
  };

  const executeTool = async (name: string, args: Record<string, unknown>) => {
    await initializeCoreStorage();

    if (name === 'list_channels') {
      const role =
        args.role === 'source' || args.role === 'destination' ? args.role : undefined;
      const filtered = db.listChannelsRaw(role);
      return asToolTextResult({ count: filtered.length, channels: filtered });
    }

    if (name === 'search_messages') {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) {
        return asToolTextResult({ error: 'Missing required "query" string parameter.' }, true);
      }
      const chatId = typeof args.chat_id === 'string' && args.chat_id.trim()
        ? resolveChatIdFromInput(args.chat_id)
        : undefined;
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(50, Math.floor(args.limit))) : 15;
      const hits = db.searchAiArchive(query, { chatId, limit });
      return asToolTextResult({ query, count: hits.length, hits });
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

    if (name === 'get_recent_messages') {
      const chanInput = typeof args.channel === 'string' ? args.channel.trim() : '';
      if (!chanInput) {
        return asToolTextResult({ error: 'Missing required "channel" string.' }, true);
      }
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(100, Math.floor(args.limit))) : 20;
      const sourceMode = args.source === 'telegram' ? 'telegram' : 'local';

      if (sourceMode === 'local') {
        const chatId = resolveChatIdFromInput(chanInput);
        const rows = db.getRecentAiArchiveMessages(chatId, limit);
        return asToolTextResult({ source: 'local', chat_id: chatId, count: rows.length, messages: rows });
      }

      const account = await resolveCliActiveAccount(
        resolveAccountSelector(args),
        false,
        'Select Telegram account:'
      );
      const { client } = await connectAccountClient(account);
      try {
        await ensureConnected(client);
        const resolved = resolveChannelTarget(chanInput);
        const peer = resolved.matched
          ? (
              await resolveChannelForAccount(
                client,
                account,
                db.getChannel(Number(resolved.channel.channel_id), resolved.channel.channel_type)!
              )
            ).peer
          : await client.getEntity(chanInput);
        const msgs: Array<{ id: number; date: string; text: string }> = [];
        for await (const m of client.iterMessages(peer as never, { limit })) {
          if (!(m instanceof Api.Message)) continue;
          msgs.push({
            id: m.id,
            date: m.date ? new Date(m.date * 1000).toISOString() : '',
            text: m.message || '',
          });
        }
        return asToolTextResult({ source: 'telegram', count: msgs.length, messages: msgs });
      } finally {
        await client.disconnect().catch(() => {});
      }
    }

    if (name === 'list_unread') {
      const typeFilter = (typeof args.type === 'string' ? args.type : 'all') as DialogCategory | 'all';
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(100, Math.floor(args.limit))) : 25;
      const account = await resolveCliActiveAccount(
        resolveAccountSelector(args),
        false,
        'Select Telegram account:'
      );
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
        await client.disconnect().catch(() => {});
      }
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
      const limit = typeof args.limit === 'number' ? Math.max(1, Math.min(200, Math.floor(args.limit))) : 50;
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

    if (name === 'send_message') {
      if (!allowSend) {
        return asToolTextResult(
          { error: 'send_message is disabled. Start MCP server with --allow-send to enable.' },
          true
        );
      }
      const target = typeof args.target === 'string' ? args.target.trim() : '';
      const message = typeof args.message === 'string' ? args.message : '';
      const replyTo = typeof args.reply_to_msg_id === 'number' ? args.reply_to_msg_id : undefined;
      if (!target || !message.trim()) {
        return asToolTextResult({ error: 'Require non-empty target and message.' }, true);
      }

      const account = await resolveCliActiveAccount(
        resolveAccountSelector(args),
        false,
        'Select Telegram account:'
      );
      const { client } = await connectAccountClient(account);
      try {
        await ensureConnected(client);
        const sent = await client.sendMessage(target, {
          message,
          replyTo,
        });
        return asToolTextResult({ ok: true, sent_msg_id: sent.id, target });
      } finally {
        await client.disconnect().catch(() => {});
      }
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

      if (toolName === 'send_message' && !allowSend) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32601,
            message: 'Tool "send_message" is disabled in read-only mode. Pass --allow-send to enable.',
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

function writeJsonLine(output: NodeJS.WritableStream, payload: JsonRpcResponse): Promise<void> {
  const line = `${JSON.stringify(payload)}\n`;
  return new Promise<void>((resolve) => {
    try {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const result = output.write(line, done);
      if (result === true && output === process.stdout) {
        // Still allow the write callback to fire on the next tick when supported.
        return;
      }
      // Fallback for simple mock streams that do not invoke the write callback
      if (output.write.length < 2) {
        done();
      }
    } catch {
      resolve();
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
    let pending = Promise.resolve();
    const inFlight = new Set<Promise<void>>();
    let finished = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      void pending
        .then(() => Promise.allSettled([...inFlight]))
        .then(async () => {
          try {
            await options.onShutdown?.();
          } catch {
            // Non-fatal shutdown hook failure
          }
          resolve();
        });
    };

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const task = pending
        .then(async () => {
          let req: JsonRpcRequest;
          try {
            req = JSON.parse(trimmed) as JsonRpcRequest;
          } catch {
            const parseErr: JsonRpcResponse = {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: 'Parse error: invalid JSON line.' },
            };
            await writeJsonLine(output, parseErr);
            return;
          }

          if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
            const invErr: JsonRpcResponse = {
              jsonrpc: '2.0',
              id: req?.id ?? null,
              error: { code: -32600, message: 'Invalid Request.' },
            };
            await writeJsonLine(output, invErr);
            return;
          }

          const resp = await handler(req);
          if (resp) {
            await writeJsonLine(output, resp);
          }
        })
        .catch((err) => {
          if (options.onError) {
            options.onError(err);
          } else {
            process.stderr.write(
              `[mirrorgram mcp] Internal error: ${err instanceof Error ? err.message : String(err)}\n`
            );
          }
        });

      inFlight.add(task);
      pending = task.finally(() => {
        inFlight.delete(task);
      });
    });

    rl.on('close', finish);
    input.on('end', () => setImmediate(finish));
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
