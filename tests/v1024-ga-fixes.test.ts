import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { serializeUnreadDialog } from '../src/commands/inbox/unread.ts';
import {
  createMcpServerHandler,
  formatAiAskContext,
  parseDownloadMediaOutput,
  parseStrictPositiveInt,
  runMcpStdioLoop,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from '../src/commands/mcp/serve.ts';
import { applyPinnedAccountToArgs } from '../src/core/agent_loop.ts';
import { DEFAULT_PRESERVE_OUTPUT_TEMPLATE } from '../src/core/templates.ts';
import { scanMessageRangeInPeer } from '../src/core/tg_primitives.ts';

test('v1.0.24 #1: read_messages range mode validates bounds and scanMessageRangeInPeer accepts snake_case params', async () => {
  // Invalid from_id / to_id / reversed bounds rejected cleanly before connecting
  const handler = createMcpServerHandler({ allowSend: true });

  const badFrom = await handler({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'read_messages',
      arguments: { peer: '@demo', from_id: -5, to_id: 10, scan_range: true },
    },
  });
  const badFromRes = badFrom?.result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(badFromRes.isError, true);
  assert.match(badFromRes.content[0].text, /from_id must be >= 1/);

  const reversed = await handler({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'read_messages',
      arguments: { peer: '@demo', from_id: 200, to_id: 100, aggregate_only: true },
    },
  });
  const reversedRes = reversed?.result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(reversedRes.isError, true);
  assert.match(reversedRes.content[0].text, /from_id \(200\) must be <= to_id \(100\)/);

  const missingFrom = await handler({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: {
      name: 'read_messages',
      arguments: { peer: '@demo', scan_range: true },
    },
  });
  const missingFromRes = missingFrom?.result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(missingFromRes.isError, true);
  assert.match(missingFromRes.content[0].text, /from_id must be a positive integer/);

  // Direct scanMessageRangeInPeer validation rejects reversed forward range and bad toId/limit
  // without touching Telegram network
  await assert.rejects(
    () =>
      scanMessageRangeInPeer(
        { peer: '@demo', from_id: 123779, to_id: 123632, limit: 100 },
        new Map()
      ),
    /fromId <= toId/
  );
  await assert.rejects(
    () => scanMessageRangeInPeer({ peer: '@demo', from_id: 123632, to_id: 0 }, new Map()),
    /positive integer toId/
  );
  await assert.rejects(
    () => scanMessageRangeInPeer({ peer: '@demo', from_id: 123632, limit: -5 }, new Map()),
    /positive integer limit/
  );

  // Confirm serve.ts passes camelCase fromId/toId/maxMessages into scanMessageRangeInPeer
  const serveSrc = fs.readFileSync('src/commands/mcp/serve.ts', 'utf8');
  assert.match(serveSrc, /fromId:\s*fromParsed\.value/);
  assert.match(serveSrc, /toId,\s*\n\s*maxMessages:\s*limitParsed\.value/);
});

test('v1.0.24 #2: pinned --account overrides account:"all" unless user explicitly asks for all accounts, and unread dialogs carry account owner', () => {
  const overridden = applyPinnedAccountToArgs(
    'inbox.unread',
    { account: 'all', limit: 2, accounts: 'all' },
    'Account 4',
    'check top 2 unread chats'
  );
  assert.equal(overridden.changed, true);
  assert.equal(overridden.args.account, 'Account 4');
  assert.equal('accounts' in overridden.args, false);

  const preservedMulti = applyPinnedAccountToArgs(
    'inbox.unread',
    { account: 'all', limit: 2 },
    'Account 4',
    'check top 2 unread chats across all accounts'
  );
  assert.equal(preservedMulti.changed, false);
  assert.equal(preservedMulti.args.account, 'all');

  const injected = applyPinnedAccountToArgs(
    'inbox.unread',
    { limit: 2 },
    'Account 4',
    'check top 2 unread chats'
  );
  assert.equal(injected.changed, true);
  assert.equal(injected.args.account, 'Account 4');

  // Serialized unread dialogs carry explicit account ownership in both compact & full modes
  const sampleDialog = {
    id: '12345',
    title: 'QA_Live_Src',
    username: 'qalivesrc',
    type: 'channel' as const,
    peerKind: 'channel' as const,
    unreadCount: 7,
    muted: false,
    muteUntil: 0,
    isDeleted: false,
    isBot: false,
    isSelf: false,
    isContact: false,
    isMutualContact: false,
    topMessageId: 42,
    lastMessageDateSec: 1700000000,
    lastMessageText: 'Hello world',
    folderId: 0,
    isArchived: false,
    entity: {},
    inputEntity: '12345',
  };
  const compact = serializeUnreadDialog(sampleDialog, true, 'Account 4');
  const full = serializeUnreadDialog(sampleDialog, false, 'Nice Optician');
  assert.equal(compact.account, 'Account 4');
  assert.equal(full.account, 'Nice Optician');
});

test('v1.0.24 #3: get_recent_messages(source:"telegram") uses resolvePeerRecord for DM/contact resolution', () => {
  const serveSrc = fs.readFileSync('src/commands/mcp/serve.ts', 'utf8');
  const section = serveSrc.slice(
    serveSrc.indexOf("if (name === 'get_recent_messages')"),
    serveSrc.indexOf("if (name === 'list_unread')")
  );
  assert.match(section, /withMcpClientPool/);
  assert.match(section, /resolvePeerRecord\(chanInput, pool, \{ account: accountPhone \}\)/);
  assert.doesNotMatch(section, /client\.getEntity\(chanInput\)/);
});

test('v1.0.24 #4: MCP strict limit validation, 18-line burst EOF drain, and JSON-RPC 2.0 batch arrays', async () => {
  // Helper validation
  assert.deepEqual(parseStrictPositiveInt(-5, 'limit', { min: 1, max: 50 }), {
    ok: false,
    error: 'limit must be >= 1 (got -5).',
  });
  assert.deepEqual(parseStrictPositiveInt(0, 'limit', { min: 1, max: 50 }), {
    ok: false,
    error: 'limit must be >= 1 (got 0).',
  });
  assert.deepEqual(parseStrictPositiveInt(2.5, 'limit', { min: 1, max: 50 }), {
    ok: false,
    error: 'limit must be an integer (got 2.5).',
  });
  assert.deepEqual(parseStrictPositiveInt(10, 'limit', { min: 1, max: 50 }), {
    ok: true,
    value: 10,
  });

  // MCP tool calls reject negative/zero limits instead of clamping to 1
  const handler = createMcpServerHandler({ allowSend: false });
  for (const [toolName, extraArgs] of [
    ['list_unread', {}],
    ['search_messages', { query: 'hello' }],
    ['read_messages', { peer: '@demo' }],
    ['get_recent_messages', { channel: '@demo' }],
  ] as const) {
    const resp = await handler({
      jsonrpc: '2.0',
      id: `lim-${toolName}`,
      method: 'tools/call',
      params: { name: toolName, arguments: { ...extraArgs, limit: -5 } },
    });
    const res = resp?.result as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(res.isError, true, `${toolName} must reject limit: -5`);
    assert.match(res.content[0].text, /limit must be >= 1/);
  }

  // Pipelined 18-line burst followed immediately by stdin.end() drains every response
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on('data', (c) => chunks.push(String(c)));

  const mockHandler = async (req: JsonRpcRequest): Promise<JsonRpcResponse | null> => {
    if (req.method === 'notifications/initialized') return null;
    if (req.method === 'tools/call') {
      await new Promise((r) => setTimeout(r, 4));
      return { jsonrpc: '2.0', id: req.id ?? null, result: { ok: true, id: req.id } };
    }
    return { jsonrpc: '2.0', id: req.id ?? null, result: { method: req.method } };
  };

  const loopPromise = runMcpStdioLoop(input, output, mockHandler);

  const lines: string[] = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  ];
  for (let i = 2; i <= 17; i++) {
    lines.push(JSON.stringify({ jsonrpc: '2.0', id: i, method: 'tools/call', params: { name: 'ping' } }));
  }
  input.end(`${lines.join('\n')}\n`);

  await loopPromise;
  const outLines = chunks
    .join('')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l) as JsonRpcResponse);
  // 18 input lines minus 1 notification = 17 responses
  assert.equal(outLines.length, 17);
  assert.deepEqual(
    outLines.map((r) => r.id),
    Array.from({ length: 17 }, (_, i) => i + 1)
  );

  // JSON-RPC 2.0 batch array + empty batch error
  const batchIn = new PassThrough();
  const batchOut = new PassThrough();
  const batchChunks: string[] = [];
  batchOut.on('data', (c) => batchChunks.push(String(c)));
  const batchLoop = runMcpStdioLoop(batchIn, batchOut, mockHandler);
  batchIn.end(
    [
      JSON.stringify([]),
      JSON.stringify([
        { jsonrpc: '2.0', id: 101, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        { jsonrpc: '2.0', id: 102, method: 'tools/list' },
      ]),
    ].join('\n') + '\n'
  );
  await batchLoop;
  const batchLines = batchChunks
    .join('')
    .trim()
    .split(/\r?\n/)
    .map((l) => JSON.parse(l));
  assert.equal(batchLines.length, 2);
  assert.equal(batchLines[0].error.code, -32600);
  assert.ok(Array.isArray(batchLines[1]));
  assert.deepEqual(
    batchLines[1].map((r: JsonRpcResponse) => r.id),
    [101, 102]
  );
});

test('v1.0.24 #5: download_media parses pretty-printed JSON without double-encoding, preserve_names works without --dir, and ai_ask labels [#msg_id]', () => {
  const prettyJson = JSON.stringify(
    {
      ok: true,
      dry_run: true,
      output_template: DEFAULT_PRESERVE_OUTPUT_TEMPLATE,
      matched_count: 2,
    },
    null,
    2
  );
  const parsed = parseDownloadMediaOutput(prettyJson, true);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.output_template, DEFAULT_PRESERVE_OUTPUT_TEMPLATE);
  assert.equal(parsed.raw, undefined);
  assert.match(String(parsed.hint), /Dry-run preview/);

  // Confirm download/run.ts applies DEFAULT_PRESERVE_OUTPUT_TEMPLATE when preserveNames is set without --dir
  const dlSrc = fs.readFileSync('src/commands/download/run.ts', 'utf8');
  assert.match(dlSrc, /cmdOpts\.preserveNames\s*\?\s*DEFAULT_PRESERVE_OUTPUT_TEMPLATE\s*:\s*DEFAULT_OUTPUT_TEMPLATE/);
  assert.equal(DEFAULT_PRESERVE_OUTPUT_TEMPLATE, './Downloads/%(channel)s/%(id)s_%(title)s.%(ext)s');

  // ai_ask formats context excerpts using actual Telegram [#<msg_id>] instead of sequential [1], [2]
  const ctx = formatAiAskContext([
    { chat_title: 'QA_Live_Src', chat_id: '-1001', msg_id: 3, date_iso: '2026-07-01', text_content: 'Secret 7742' },
    { chat_title: 'QA_Live_Src', chat_id: '-1001', msg_id: 19, date_iso: '2026-07-02', text_content: 'Other note' },
  ]);
  assert.match(ctx, /^\[#3\] \(QA_Live_Src 2026-07-01\) Secret 7742/m);
  assert.match(ctx, /^\[#19\] \(QA_Live_Src 2026-07-02\) Other note/m);
  assert.doesNotMatch(ctx, /^\[1\]/m);
  assert.doesNotMatch(ctx, /^\[2\]/m);
});
