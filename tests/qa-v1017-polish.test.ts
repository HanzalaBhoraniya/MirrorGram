import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import {
  buildStage2SystemPrompt,
  parseStage2DecisionText,
  stripDryRunFlag,
} from '../src/core/agent_router.ts';
import {
  DEFAULT_MAX_MODEL_SWITCHES,
  generateWithAutoFailover,
  rankModelsForAuto,
  type GeminiModelInfo,
  type ResolvedAiConfig,
} from '../src/core/ai_client.ts';
import { runMcpStdioLoop } from '../src/commands/mcp/serve.ts';
import { previewRebrandHtml } from '../src/commands/rebrand/preview.ts';

function makeModelInfo(id: string, displayName: string): GeminiModelInfo {
  return {
    id,
    displayName,
    description: '',
    inputTokenLimit: 1048576,
    outputTokenLimit: 8192,
  };
}

function makeDummyConfig(model = 'gemini-2.5-flash-lite'): ResolvedAiConfig {
  return {
    configured: true,
    sttConfigured: false,
    modelMode: 'auto',
    fallback: null,
    chat: {
      provider: 'gemini',
      apiKey: 'AIzaTestFakeKeyForUnitTestsOnly1017000',
      model,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    },
    stt: {
      provider: 'gemini',
      apiKey: 'AIzaTestFakeKeyForUnitTestsOnly1017000',
      model,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    },
    sources: {
      provider: 'defaults',
      apiKey: 'env',
      model: 'defaults',
    },
  };
}

test('watch/start.ts primes GetState, resolves source input peer baseline, polls GetHistory, and writes ready/mirrored JSON to stdout', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/commands/watch/start.ts'), 'utf8');
  assert.match(src, /readerClient\.getMe\(true\)/);
  assert.match(src, /Api\.updates\.GetState\(/);
  assert.match(src, /resolveChannelForAccount\(readerClient,\s*reader\.account,\s*sourceRecord\)/);
  assert.match(src, /Api\.messages\.GetHistory\(/);
  assert.match(src, /event:\s*'ready'/);
  assert.match(src, /event:\s*'mirrored'/);
  assert.match(src, /process\.stdout\.write\(/);
  assert.match(src, /lastSeenChannelId/);
  assert.match(src, /clearInterval\(pollTimer\)/);
});

test('away/start.ts primes getMe(true) + GetState, polls GetDifference, and dedupes push/pull by peerKey:id', () => {
  const src = fs.readFileSync(path.join(process.cwd(), 'src/commands/away/start.ts'), 'utf8');
  assert.match(src, /client\.getMe\(true\)/);
  assert.match(src, /Api\.updates\.GetState\(/);
  assert.match(src, /Api\.updates\.GetDifference\(/);
  assert.match(src, /seenMsgKeys/);
  assert.match(src, /clearInterval\(pollTimer\)/);
});

test('rankModelsForAuto permanently excludes paid_only/unavailable even after cooldown expires and deprioritizes recent 503/TIMEOUT models', () => {
  assert.ok(DEFAULT_MAX_MODEL_SWITCHES >= 20, 'DEFAULT_MAX_MODEL_SWITCHES should be >= 20');

  const models: GeminiModelInfo[] = [
    makeModelInfo('gemini-2.5-pro', 'Gemini 2.5 Pro'),
    makeModelInfo('gemini-2.0-flash', 'Gemini 2.0 Flash'),
    makeModelInfo('gemini-3.5-flash-lite', 'Gemini 3.5 Flash Lite'),
    makeModelInfo('gemini-3.0-flash-lite', 'Gemini 3.0 Flash Lite'),
    makeModelInfo('gemini-3.0-flash', 'Gemini 3.0 Flash'),
  ];

  const pastIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const nowIso = new Date().toISOString();

  const ranked = rankModelsForAuto(models, 'stage2', [
    {
      model_id: 'gemini-2.5-pro',
      status: 'paid_only',
      cooldown_until: pastIso,
      last_error_code: '429_LIMIT_ZERO',
      last_success_at: null,
      avg_latency_ms: null,
      updated_at: nowIso,
    },
    {
      model_id: 'gemini-2.0-flash',
      status: 'unavailable',
      cooldown_until: pastIso,
      last_error_code: '404',
      last_success_at: null,
      avg_latency_ms: null,
      updated_at: nowIso,
    },
    {
      model_id: 'gemini-3.5-flash-lite',
      status: 'healthy',
      cooldown_until: null,
      last_error_code: '503',
      last_success_at: null,
      avg_latency_ms: 800,
      updated_at: nowIso,
    },
    {
      model_id: 'gemini-3.0-flash-lite',
      status: 'healthy',
      cooldown_until: null,
      last_error_code: 'TIMEOUT',
      last_success_at: null,
      avg_latency_ms: 900,
      updated_at: nowIso,
    },
    {
      model_id: 'gemini-3.0-flash',
      status: 'healthy',
      cooldown_until: null,
      last_error_code: null,
      last_success_at: nowIso,
      avg_latency_ms: 250,
      updated_at: nowIso,
    },
  ]).map((m) => m.id);

  assert.equal(ranked.includes('gemini-2.5-pro'), false, 'expired paid_only must stay excluded');
  assert.equal(ranked.includes('gemini-2.0-flash'), false, 'expired unavailable must stay excluded');
  assert.equal(ranked[0], 'gemini-3.0-flash', 'healthy model must outrank recent 503/TIMEOUT peers');
});

test('generateWithAutoFailover tries past 5 failing models until finding a working candidate', async () => {
  const modelIds = [
    'gemini-3.9-flash-lite',
    'gemini-3.8-flash-lite',
    'gemini-3.7-flash-lite',
    'gemini-3.6-flash-lite',
    'gemini-3.5-flash-lite',
    'gemini-3.4-flash-lite',
    'gemini-3.3-flash-lite',
  ];

  const calledModels: string[] = [];
  const fakeFetch = async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/models?')) {
      return new Response(
        JSON.stringify({
          models: modelIds.map((id) => ({
            name: `models/${id}`,
            displayName: id,
            supportedGenerationMethods: ['generateContent'],
            inputTokenLimit: 1048576,
            outputTokenLimit: 8192,
          })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    const match = url.match(/\/models\/([^:]+):generateContent/);
    const model = match ? match[1] : 'unknown';
    calledModels.push(model);
    if (calledModels.length <= 6) {
      return new Response(
        JSON.stringify({ error: { code: 503, message: 'Service temporarily unavailable' } }),
        { status: 503, headers: { 'content-type': 'application/json' } }
      );
    }

    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'OK_ON_SEVENTH' }] } }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  };

  const resp = await generateWithAutoFailover({
    config: makeDummyConfig('gemini-3.9-flash-lite'),
    messages: [{ role: 'user', content: 'ping' }],
    taskType: 'general',
    autoFailover: true,
    fetchImpl: fakeFetch as typeof fetch,
  });

  assert.equal(resp.text, 'OK_ON_SEVENTH');
  assert.equal(calledModels.length, 7, 'should failover past 5 attempts without cutting off early');
  assert.equal(resp.failoverCount, 6);
});

test('parseStage2DecisionText strips --dry-run on live runs, keeps it on dry-run, and CLI quick reference uses auth status', () => {
  assert.equal(
    stripDryRunFlag('mirrorgram inbox mark-read --all --dry-run'),
    'mirrorgram inbox mark-read --all'
  );
  assert.equal(
    stripDryRunFlag('mirrorgram backup run --dry-run -s 1 -d 2'),
    'mirrorgram backup run -s 1 -d 2'
  );

  const planJson = JSON.stringify({
    type: 'confirm_plan',
    summary: 'Mark all unread chats as read',
    steps: [{ tool: 'inbox.mark_read', args: {} }],
    notes: [],
  });

  const live = parseStage2DecisionText(planJson, { dryRun: false });
  assert.equal(live.type, 'confirm_plan');
  if (live.type === 'confirm_plan') {
    assert.equal(live.steps[0].equivalent_command.includes('--dry-run'), false);
  }

  const dry = parseStage2DecisionText(planJson, { dryRun: true });
  assert.equal(dry.type, 'confirm_plan');
  if (dry.type === 'confirm_plan') {
    assert.equal(dry.steps[0].equivalent_command.includes('--dry-run'), true);
  }

  const prompt = buildStage2SystemPrompt(['auth']);
  assert.match(prompt, /auth login\|logout\|vault --status\|auth status/);
});

test('runMcpStdioLoop drains async tools/call promise and flushes output when stdin ends immediately', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks: string[] = [];
  output.on('data', (buf) => chunks.push(buf.toString('utf8')));

  const loopPromise = runMcpStdioLoop(input, output, async (req) => {
    if (req.method === 'initialize') {
      return { jsonrpc: '2.0', id: req.id ?? null, result: { protocolVersion: '2024-11-05' } };
    }
    if (req.method === 'tools/list') {
      return { jsonrpc: '2.0', id: req.id ?? null, result: { tools: [] } };
    }
    if (req.method === 'tools/call') {
      await new Promise((r) => setTimeout(r, 40));
      return { jsonrpc: '2.0', id: req.id ?? null, result: { ok: true, tool: req.params?.name } };
    }
    return null;
  });

  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  input.write(
    `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_accounts' } })}\n`
  );
  input.end();

  await loopPromise;
  const parsed = chunks
    .join('')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  assert.equal(parsed.length, 3);
  assert.equal(parsed[2].id, 3);
  assert.deepEqual(parsed[2].result, { ok: true, tool: 'list_accounts' });
});

test('previewRebrandHtml collapses consecutive horizontal spaces left when an inline URL is stripped', () => {
  const result = previewRebrandHtml('<b>Deal at @oldshop</b> https://evil.example/promo 🔥🔥🔥', {
    enabled: true,
    username_replacements: { '@oldshop': '@myshop' },
    link_replacements: {},
    custom_footer: '',
    strip_all_unlisted_links: true,
    clean_orphan_labels: false,
    thumbnail_mode: 0,
    thumbnail_path: '',
  });

  assert.equal(result.output, '<b>Deal at @myshop</b> 🔥🔥🔥');
});
