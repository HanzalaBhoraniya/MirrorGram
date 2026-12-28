import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  buildAiFailureRecoveryOptions,
  buildErrorRecoveryOptions,
} from '../src/commands/agent/do.ts';
import {
  buildMcpToolsList,
  createMcpServerHandler,
  runMcpStdioLoop,
} from '../src/commands/mcp/serve.ts';
import { getActionByName } from '../src/core/action_registry.ts';
import { validateAgentDecision } from '../src/core/agent_loop.ts';
import {
  buildStage2SystemPrompt,
  validateStage2Decision,
} from '../src/core/agent_router.ts';
import { classifyGeminiFailure } from '../src/core/ai_client.ts';
import { buildDirOutputTemplate } from '../src/core/download_preflight.ts';
import { expandOutputTemplate } from '../src/core/templates.ts';

test('v1.0.23 #1: Stage-2 prompt requires explicit "type" and validators normalize wrapped/type-less decisions', () => {
  const s2 = buildStage2SystemPrompt(['inbox', 'msg']);
  assert.match(s2, /"type":"call_tool"/);
  assert.match(s2, /"type":"direct_reply"/);
  assert.match(s2, /"type":"confirm_plan"/);

  // Wrapped shape: {"call_tool": {"tool": ..., "args": ...}}
  const wrapped = validateStage2Decision({
    call_tool: {
      tool: 'inbox.unread',
      args: { limit: 2, sort_by: 'unread_desc' },
      thought_summary: 'check unread',
    },
  });
  assert.equal(wrapped.type, 'call_tool');
  if (wrapped.type === 'call_tool') {
    assert.equal(wrapped.tool, 'inbox.unread');
  }

  // Bare tool shape without "type"
  const bareTool = validateStage2Decision({
    tool: 'inbox.unread',
    args: { limit: 2 },
  });
  assert.equal(bareTool.type, 'call_tool');

  // Wrapped direct_reply string
  const wrappedReply = validateStage2Decision({ direct_reply: 'Here are your unread chats.' });
  assert.equal(wrappedReply.type, 'direct_reply');

  // validateAgentDecision handles missing "type" on bare tool call
  const loopDecision = validateAgentDecision({ tool: 'list_channels', args: {} });
  assert.equal(loopDecision.type, 'call_tool');
  assert.equal(loopDecision.tool, 'list_channels');

  // Truly malformed object still throws
  assert.throws(() => validateStage2Decision({ foo: 'bar' }), /missing string field "type"/);
});

test('v1.0.23 #2: %(title)s, %(caption)s, %(filename)s templates, --preserve-names, and non-phantom fs.ensure_output_dir', () => {
  // Real video filename: title prefers real filename over caption
  const vid = expandOutputTemplate('%(id)s_%(title)s.%(ext)s', {
    channel: 'Courses',
    channel_id: 1,
    id: 123779,
    date: '2026-07-14',
    filename: '147. This is hello not goodbye.mp4',
    caption: 'Ignored caption line',
    ext: 'mp4',
    type: 'video',
  });
  assert.equal(path.basename(vid.resolvedPath), '123779_147. This is hello not goodbye.mp4');

  // Photo with synthetic filename: title falls back to first non-empty caption line
  const photo = expandOutputTemplate('%(id)s_%(title)s_%(filename)s_%(caption)s.%(ext)s', {
    channel: 'QA_Live_Src',
    channel_id: 1,
    id: 4,
    date: '2026-07-14',
    filename: 'photo_4.jpg',
    caption: '\nFirst Heading: Demo\nSecond line details',
    ext: 'jpg',
    type: 'photo',
  });
  const base = path.basename(photo.resolvedPath);
  assert.equal(base.startsWith('4_First Heading_ Demo_photo_4_'), true, `Got: ${base}`);
  assert.ok(base.includes('Second line details'));

  // buildDirOutputTemplate supports preserveNames
  assert.ok(buildDirOutputTemplate('/tmp/out', false).endsWith('%(date)s_%(id)s.%(ext)s'));
  assert.ok(buildDirOutputTemplate('/tmp/out', true).endsWith('%(id)s_%(title)s.%(ext)s'));

  // AI download.range supports preserve_names & output
  const dlRange = getActionByName('download.range');
  assert.ok(dlRange?.paramsSchema.properties?.preserve_names);
  assert.ok(dlRange?.paramsSchema.properties?.output);
  assert.match(
    dlRange!.buildCommand({ channel: 'Src', dir: '/tmp/out', preserve_names: true }),
    /--preserve-names/
  );

  // fs.ensure_output_dir never previews as a duplicate `mirrorgram download --dir`
  const ensureDir = getActionByName('fs.ensure_output_dir');
  const cmdPreview = ensureDir!.buildCommand({ path: '/tmp/out' });
  assert.equal(cmdPreview.includes('mirrorgram download --dir'), false);

  // download/run.ts only turns on Spotlight credit for idx === 0
  const dlRunSrc = fs.readFileSync(path.join(process.cwd(), 'src/commands/download/run.ts'), 'utf8');
  assert.match(dlRunSrc, /spotlight:\s*idx === 0 &&/);
});

test('v1.0.23 #3: DNS/network errors fail fast without poisoning model health, and Auto mode hides Switch to Auto mode', () => {
  for (const detail of [
    'fetch failed — getaddrinfo ENOTFOUND generativelanguage.googleapis.com',
    'connect ENETUNREACH 142.250.1.1:443',
    'connect ECONNREFUSED 127.0.0.1:443',
  ]) {
    const cls = classifyGeminiFailure('NETWORK_ERROR', detail);
    assert.equal(cls.kind, 'network');
    assert.equal(cls.abortAll, true, `Must abortAll on ${detail}`);
    assert.equal(cls.healthStatus, undefined, 'Must not poison model health on DNS/network error');
    assert.equal(cls.cooldownUntil, undefined);
    assert.match(cls.reason, /Network\/DNS error/i);
  }

  // Already in Auto mode: hide "Switch to Auto mode"
  const autoMenu = buildErrorRecoveryOptions({ status: 'error', reason: 'ENOTFOUND' }, { modelMode: 'auto' });
  assert.equal(autoMenu.options.includes('Switch to Auto mode'), false);
  assert.equal(autoMenu.ids.includes('switch_auto'), false);

  const autoCliMenu = buildAiFailureRecoveryOptions({ modelMode: 'auto' });
  assert.equal(autoCliMenu.some((o) => o.value === 'switch_auto'), false);

  // In Manual mode: still show "Switch to Auto mode"
  const manualMenu = buildErrorRecoveryOptions({ status: 'error', reason: '429' }, { modelMode: 'manual' });
  assert.equal(manualMenu.options.includes('Switch to Auto mode'), true);
});

test('v1.0.23 #4: MCP stdio loop drains ALL 17 queued requests on immediate stdin EOF', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const receivedIds: number[] = [];

  output.on('data', (chunk) => {
    for (const line of String(chunk).split('\n').filter(Boolean)) {
      const parsed = JSON.parse(line) as { id?: number };
      if (typeof parsed.id === 'number') receivedIds.push(parsed.id);
    }
  });

  const loopPromise = runMcpStdioLoop(input, output, async (req) => {
    await new Promise((r) => setTimeout(r, 8));
    return { jsonrpc: '2.0', id: req.id ?? null, result: { ok: true } };
  });

  for (let i = 1; i <= 17; i++) {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: i, method: 'ping' })}\n`);
  }
  input.end();

  await loopPromise;
  assert.deepEqual(
    receivedIds,
    Array.from({ length: 17 }, (_, i) => i + 1)
  );
});

test('v1.0.23 #4: MCP exposes list_accounts, read_messages, resolve_peer, ai_ask and gates write tools cleanly', async () => {
  const readOnlyNames = new Set(buildMcpToolsList(false).map((t) => t.name));
  for (const name of ['list_accounts', 'resolve_peer', 'read_messages', 'ai_ask', 'list_channels', 'list_unread']) {
    assert.ok(readOnlyNames.has(name), `Expected read-only MCP tool: ${name}`);
  }
  for (const name of ['send_message', 'mark_read', 'edit_message', 'delete_message', 'forward_message', 'download_media']) {
    assert.equal(readOnlyNames.has(name), false, `${name} must be hidden without --allow-send`);
  }

  const fullNames = new Set(buildMcpToolsList(true).map((t) => t.name));
  for (const name of ['send_message', 'mark_read', 'edit_message', 'delete_message', 'forward_message', 'download_media']) {
    assert.ok(fullNames.has(name), `Expected write MCP tool with --allow-send: ${name}`);
  }

  const handler = createMcpServerHandler({ allowSend: false });
  const denied = await handler({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'delete_message', arguments: { peer: 'me', ids: [1] } },
  });
  assert.equal(denied?.error?.code, -32601);
  assert.match(String(denied?.error?.message || ''), /--allow-send/);
});
