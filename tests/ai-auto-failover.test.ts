import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = process.cwd();
const TSX_BIN = path.join(
  REPO_ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
);

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runIsolatedScript(tmpDir: string, code: string): string {
  const script = `
    import { initializeCoreStorage } from '${path.join(REPO_ROOT, 'src/core/db.ts').replace(/\\/g, '/')}';
    await initializeCoreStorage();
    ${code}
  `;
  return execFileSync(TSX_BIN, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      TELEGRAM_STUDIO_DATA_DIR: tmpDir,
      MIRRORGRAM_MASTER_KEY: '',
      GEMINI_API_KEY: '',
      MIRRORGRAM_AI_KEY: '',
      NO_COLOR: '1',
    },
    encoding: 'utf8',
    timeout: 30_000,
  }).trim();
}

test('rankModelsForAuto orders tiers correctly, honors sticky winners, skips cooling-down models, and excludes non-text models', () => {
  const tmpDir = createTempDir('mirrorgram-auto-rank-');
  try {
    const out = runIsolatedScript(tmpDir, `
      import assert from 'node:assert/strict';
      import { db } from './src/core/db.ts';
      import { rankModelsForAuto, isTextGenerationModel } from './src/core/ai_client.ts';

      const sampleModels = [
        { id: 'imagen-4.0-generate-001', displayName: 'Imagen', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemini-2.5-pro', displayName: 'Pro 2.5', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemini-4-neon', displayName: 'Neon', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemini-2.0-flash', displayName: 'Flash 2.0', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemini-3-flash-preview', displayName: 'Flash 3 Preview', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemma-4-27b-it', displayName: 'Gemma 4', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemini-4-helium', displayName: 'Helium', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemini-3.0-flash', displayName: 'Flash 3', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemini-3.1-flash-lite', displayName: 'Flash Lite 3.1', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemini-3.0-flash-lite', displayName: 'Flash Lite 3.0', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemini-2.5-flash-lite', displayName: 'Flash Lite 2.5', supportedGenerationMethods: ['generateContent'] },
      ];

      assert.equal(isTextGenerationModel(sampleModels[0]), false);
      const ranked = rankModelsForAuto(sampleModels, 'routing').map((m) => m.id);
      assert.equal(ranked.includes('imagen-4.0-generate-001'), false, 'non-text excluded');
      assert.equal(ranked[0], 'gemini-3.1-flash-lite', 'newest flash-lite first');
      assert.ok(ranked.indexOf('gemini-3.0-flash') < ranked.indexOf('gemini-4-helium'), 'stable flash before helium');
      assert.ok(ranked.indexOf('gemini-4-helium') < ranked.indexOf('gemma-4-27b-it'), 'helium before gemma-4');
      assert.ok(ranked.indexOf('gemma-4-27b-it') < ranked.indexOf('gemini-3-flash-preview'), 'gemma-4 before preview');
      assert.ok(ranked.indexOf('gemini-3-flash-preview') < ranked.indexOf('gemini-2.0-flash'), 'preview before deprecated 2.0');
      assert.ok(ranked.indexOf('gemini-2.0-flash') < ranked.indexOf('gemini-2.5-pro'), 'deprecated before paid-leaning pro');

      // Sticky winner beats same-tier peer
      db.upsertAiModelHealth({
        model_id: 'gemini-3.0-flash-lite',
        status: 'healthy',
        cooldown_until: null,
        last_error_code: null,
        avg_latency_ms: 150,
        last_success_at: new Date().toISOString(),
      });
      const rankedSticky = rankModelsForAuto(sampleModels, 'routing').map((m) => m.id);
      assert.equal(rankedSticky[0], 'gemini-3.0-flash-lite', 'sticky healthy winner leads within tier');

      // Cooled-down model sinks behind healthy ones
      db.upsertAiModelHealth({
        model_id: 'gemini-3.0-flash-lite',
        status: 'cooling_down',
        cooldown_until: new Date(Date.now() + 60_000).toISOString(),
        last_error_code: '429_BURST',
        avg_latency_ms: 150,
        last_success_at: new Date().toISOString(),
      });
      const rankedAfterCool = rankModelsForAuto(sampleModels, 'routing').map((m) => m.id);
      assert.equal(rankedAfterCool[0], 'gemini-3.1-flash-lite', 'cooling down model skipped behind healthy');
      assert.ok(rankedAfterCool.indexOf('gemini-2.5-pro') < rankedAfterCool.indexOf('gemini-3.0-flash-lite'));

      console.log('RANK_OK');
    `);
    assert.equal(out, 'RANK_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Auto failover switches on timeout without double-retry, classifies errors/cooldowns, and redacts keys', () => {
  const tmpDir = createTempDir('mirrorgram-auto-failover-');
  try {
    const out = runIsolatedScript(tmpDir, `
      import assert from 'node:assert/strict';
      import { db } from './src/core/db.ts';
      import {
        callAiChat,
        cacheTextModels,
        classifyGeminiFailure,
        computeNextMidnightPacificIso,
        recordModelFailure,
        setAiModelMode,
        setActiveAutoModel,
      } from './src/core/ai_client.ts';

      const aqSecret = 'AQ.Ab8RN6AutoFailoverSecretKey_99999';
      const aizaSecret = 'AIzaSyAutoFailoverSecretKey_88888';

      // Cache 3 models so failover does not hit models.list
      cacheTextModels([
        { id: 'gemini-3.1-flash-lite', displayName: 'Lite', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemini-3.0-flash', displayName: 'Flash 3', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemini-4-helium', displayName: 'Helium', supportedGenerationMethods: ['generateContent'] },
      ]);
      setAiModelMode('auto');
      setActiveAutoModel('gemini-3.1-flash-lite');

      // 1. Timeout failover: first model aborts once (no double retry!), second succeeds immediately
      const calledModels = [];
      const failoverEvents = [];
      const cfg = {
        chat: {
          provider: 'gemini',
          model: 'gemini-3.1-flash-lite',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: aqSecret,
        },
        fallback: null,
        stt: {
          provider: 'gemini',
          model: 'gemini-3.1-flash-lite',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: aqSecret,
        },
        configured: true,
        sttConfigured: true,
        modelMode: 'auto',
        sources: { provider: 'gemini', apiKey: 'test', model: 'test' },
      };

      const res = await callAiChat({
        config: cfg,
        taskType: 'routing',
        messages: [{ role: 'user', content: 'route me' }],
        onFailover: (ev) => failoverEvents.push(ev),
        fetchImpl: async (url) => {
          const u = String(url);
          const match = u.match(/models\\/([^:]+):generateContent/);
          const model = match ? decodeURIComponent(match[1]) : 'unknown';
          calledModels.push(model);
          if (model === 'gemini-3.1-flash-lite') {
            const err = new Error('The operation was aborted: ' + aqSecret);
            err.name = 'AbortError';
            throw err;
          }
          return new Response(JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'OK from flash 3' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 10, thoughtsTokenCount: 5 },
          }), { status: 200 });
        },
      });

      assert.deepEqual(calledModels, ['gemini-3.1-flash-lite', 'gemini-3.0-flash'], 'no double-retry on timed-out model');
      assert.equal(res.model, 'gemini-3.0-flash');
      assert.deepEqual(res.failoverFrom, ['gemini-3.1-flash-lite']);
      assert.equal(failoverEvents.length, 1);
      assert.equal(JSON.stringify(failoverEvents).includes(aqSecret), false, 'secret redacted in failover event');

      // Timed-out model is now cooling down
      const timedOutHealth = db.getAiModelHealth('gemini-3.1-flash-lite');
      assert.equal(timedOutHealth?.status, 'cooldown');
      assert.equal(timedOutHealth?.last_error_code, 'TIMEOUT');

      // 2. Cooldown classification checks
      const burst = classifyGeminiFailure(429, 'Quota exceeded per minute rate limit');
      assert.equal(burst.errorCode, '429');
      const burstDelta = Date.parse(burst.cooldownUntil) - Date.now();
      assert.ok(burstDelta >= 60_000 && burstDelta <= 70_000);

      const daily = classifyGeminiFailure(429, 'Quota exceeded for GenerateRequestsPerDay');
      assert.equal(daily.errorCode, '429_RPD');
      const ptMidnight = computeNextMidnightPacificIso();
      assert.ok(Date.parse(ptMidnight) > Date.now());

      const limitZero = classifyGeminiFailure(429, 'limit: 0 on free tier, please enable billing');
      assert.equal(limitZero.healthStatus, 'paid_only');
      assert.ok(Date.parse(limitZero.cooldownUntil) - Date.now() >= 23 * 3_600_000);

      const notFound = classifyGeminiFailure(404, 'Model not found');
      assert.equal(notFound.healthStatus, 'unavailable');
      assert.ok(Date.parse(notFound.cooldownUntil) - Date.now() >= 23 * 3_600_000);

      const badKey = classifyGeminiFailure(400, 'API_KEY_INVALID: ' + aizaSecret);
      assert.equal(badKey.abortAll, true, 'invalid key aborts immediately');

      // 3. Invalid key aborts on first attempt without trying other models
      let badKeyCalls = 0;
      await assert.rejects(
        () => callAiChat({
          config: cfg,
          taskType: 'routing',
          messages: [{ role: 'user', content: 'hi' }],
          fetchImpl: async () => {
            badKeyCalls++;
            return new Response(JSON.stringify({
              error: { message: 'API_KEY_INVALID: ' + aizaSecret },
            }), { status: 400 });
          },
        }),
        (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.equal(msg.includes(aizaSecret), false, 'AIza key redacted from error');
          return true;
        }
      );
      assert.equal(badKeyCalls, 1, 'bad key must not spam other models');

      // Record consecutive timeout escalation (3m -> 10m)
      recordModelFailure('gemini-4-helium', classifyGeminiFailure('TIMEOUT', 'overloaded'));
      const firstFail = db.getAiModelHealth('gemini-4-helium');
      const firstDelta = Date.parse(firstFail.cooldown_until) - Date.now();
      assert.ok(firstDelta > 2 * 60_000 && firstDelta <= 3.5 * 60_000);
      recordModelFailure('gemini-4-helium', classifyGeminiFailure('TIMEOUT', 'overloaded', { previousHealth: firstFail }));
      const secondFail = db.getAiModelHealth('gemini-4-helium');
      const secondDelta = Date.parse(secondFail.cooldown_until) - Date.now();
      assert.ok(secondDelta > 8 * 60_000 && secondDelta <= 10.5 * 60_000);

      console.log('FAILOVER_OK');
    `);
    assert.equal(out, 'FAILOVER_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Gemini 4 never sends thinkingBudget/top_k and steps thinkingLevel MINIMAL -> LOW -> omitted cleanly', () => {
  const tmpDir = createTempDir('mirrorgram-gemini4-think-');
  try {
    const out = runIsolatedScript(tmpDir, `
      import assert from 'node:assert/strict';
      import { callAiChat } from './src/core/ai_client.ts';

      const cfg = {
        chat: {
          provider: 'gemini',
          model: 'gemini-4-helium',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'AQ.TestKeyForGemini4Thinking123456',
        },
        fallback: null,
        stt: {
          provider: 'gemini',
          model: 'gemini-4-helium',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'AQ.TestKeyForGemini4Thinking123456',
        },
        configured: true,
        sttConfigured: true,
        modelMode: 'manual',
        sources: { provider: 'gemini', apiKey: 'test', model: 'test' },
      };

      const seenConfigs = [];
      const resp = await callAiChat({
        config: cfg,
        taskType: 'routing',
        temperature: 0.7,
        maxTokens: 256,
        messages: [{ role: 'user', content: 'Route' }],
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init.body));
          const gc = body.generationConfig;
          seenConfigs.push(gc);
          // NEVER send thinkingBudget or sampling params to Gemini 4
          assert.equal(gc.thinkingConfig?.thinkingBudget, undefined);
          assert.equal(gc.temperature, undefined);
          assert.equal(gc.topP, undefined);
          assert.equal(gc.topK, undefined);

          if (seenConfigs.length === 1) {
            assert.equal(gc.thinkingConfig?.thinkingLevel, 'MINIMAL');
            return new Response(JSON.stringify({
              error: { message: 'thinking_level MINIMAL is not supported; use LOW, MEDIUM, or HIGH' },
            }), { status: 400 });
          }
          if (seenConfigs.length === 2) {
            assert.equal(gc.thinkingConfig?.thinkingLevel, 'LOW');
            return new Response(JSON.stringify({
              error: { message: 'thinkingConfig is unsupported on this endpoint' },
            }), { status: 400 });
          }
          assert.equal(gc.thinkingConfig, undefined);
          assert.ok(gc.maxOutputTokens >= 1024, 'bumping maxOutputTokens when thinkingConfig omitted');
          return new Response(JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'DONE' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 2, thoughtsTokenCount: 0 },
          }), { status: 200 });
        },
      });
      assert.equal(seenConfigs.length, 3);
      assert.equal(resp.text, 'DONE');
      console.log('THINKING_OK');
    `);
    assert.equal(out, 'THINKING_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Zero-token local fast-paths make 0 AI calls, prune history to 4 turns, and record usageMetadata', () => {
  const tmpDir = createTempDir('mirrorgram-token-saver-');
  try {
    const out = runIsolatedScript(tmpDir, `
      import assert from 'node:assert/strict';
      import { db } from './src/core/db.ts';
      import { runTwoStageAgentLoop, compactToolResultForLlm, pruneAgentHistory } from './src/core/agent_loop.ts';
      import { detectLocalGreetingOrHelp, detectLocalReadOnlyOneLiner } from './src/core/agent_router.ts';
      import { callAiChat } from './src/core/ai_client.ts';

      const fakeCfg = {
        chat: {
          provider: 'gemini',
          model: 'gemini-3.1-flash-lite',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'AIzaSyFakeTokenSaverKey123456789',
        },
        fallback: null,
        stt: {
          provider: 'gemini',
          model: 'gemini-3.1-flash-lite',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'AIzaSyFakeTokenSaverKey123456789',
        },
        configured: true,
        sttConfigured: true,
        modelMode: 'auto',
        sources: { provider: 'gemini', apiKey: 'test', model: 'test' },
      };

      // 1. Local greeting fast-path: 0 AI calls
      assert.ok(detectLocalGreetingOrHelp('hi'));
      assert.ok(detectLocalGreetingOrHelp('what can you do?'));
      let aiCalls = 0;
      const greetRes = await runTwoStageAgentLoop({
        userRequest: 'hi',
        config: fakeCfg,
        callAiStage1: async () => { aiCalls++; throw new Error('must not call AI'); },
        runReadTool: async () => ({}),
        askUser: async () => null,
        confirmPlan: async () => false,
      });
      assert.equal(greetRes.status, 'direct_reply');
      assert.equal(greetRes.localFastPath, true);
      assert.equal(aiCalls, 0);

      // 2. Local read-only 1-liner fast-path: 0 AI calls
      assert.equal(detectLocalReadOnlyOneLiner('list channels')?.tool, 'channel.list');
      assert.equal(detectLocalReadOnlyOneLiner('check unread')?.tool, 'inbox.unread');
      assert.equal(detectLocalReadOnlyOneLiner('ai status')?.tool, 'ai.status');
      assert.equal(detectLocalReadOnlyOneLiner('show logs')?.tool, 'audit.logs');
      assert.equal(detectLocalReadOnlyOneLiner('verify db')?.tool, 'audit.db_verify');
      const localToolRes = await runTwoStageAgentLoop({
        userRequest: 'list channels',
        config: fakeCfg,
        callAiStage1: async () => { aiCalls++; throw new Error('must not call AI'); },
        runReadTool: async (name) => ({ tool: name, channels: [] }),
        askUser: async () => null,
        confirmPlan: async () => false,
      });
      assert.equal(localToolRes.status, 'local_tool');
      assert.equal(localToolRes.localToolName, 'channel.list');
      assert.equal(aiCalls, 0);

      // Check local_saved_requests incremented
      const usageAfterLocal = db.getAiUsageSummary();
      assert.equal(usageAfterLocal.local_saved_requests, 2);

      // 3. Tool result compaction caps list at 25 and truncates caption ~60 chars
      const bigList = Array.from({ length: 40 }, (_, i) => ({
        id: i + 1,
        caption: 'A'.repeat(120),
        rawMessage: { massive: true },
      }));
      const compacted = compactToolResultForLlm(bigList);
      assert.equal(compacted.total, 40);
      assert.equal(compacted.items.length, 25);
      assert.ok(compacted.items[0].caption.length <= 60);
      assert.equal(compacted.items[0].rawMessage, undefined);

      // 4. History pruning retains system+initial + last 4 turns and collapses old TOOL_RESULT
      const msgs = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'download videos' },
      ];
      for (let i = 1; i <= 7; i++) {
        msgs.push({ role: 'assistant', content: '{"type":"call_tool","tool":"channel.list"}' });
        msgs.push({ role: 'user', content: 'TOOL_RESULT (channel.list): {"total":100,"id":' + (1000 + i) + ',"pad":"' + 'x'.repeat(500) + '"}' });
      }
      const pruned = pruneAgentHistory(msgs, 4);
      const oldToolMsg = pruned.find((m) => m.content.includes('[summary'));
      assert.ok(oldToolMsg, 'older bulky TOOL_RESULT collapsed to compact summary');
      assert.ok(oldToolMsg.content.includes('1001') || oldToolMsg.content.includes('1002') || oldToolMsg.content.includes('1003'));

      // 5. usageMetadata incl. thoughtsTokenCount persisted into ai_usage_stats
      await callAiChat({
        config: fakeCfg,
        taskType: 'ask',
        messages: [{ role: 'user', content: 'hello' }],
        fetchImpl: async () => new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'World' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 25, thoughtsTokenCount: 60 },
        }), { status: 200 }),
      });
      const summary = db.getAiUsageSummary();
      assert.equal(summary.prompt_tokens, 100);
      assert.equal(summary.output_tokens, 25);
      assert.equal(summary.thought_tokens, 60);
      assert.equal(summary.total_tokens, 185);
      assert.equal(summary.requests, 1);

      console.log('TOKEN_SAVER_OK');
    `);
    assert.equal(out, 'TOKEN_SAVER_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Manual mode stays pinned; ai model --auto switches to Auto; --reset-health clears cooldowns', () => {
  const tmpDir = createTempDir('mirrorgram-manual-auto-cli-');
  try {
    const out = runIsolatedScript(tmpDir, `
      import assert from 'node:assert/strict';
      import { db } from './src/core/db.ts';
      import { cacheTextModels, callAiChat, setAiModelMode } from './src/core/ai_client.ts';
      import { runChangeGeminiModel } from './src/commands/ai/model.ts';
      import { formatGeminiHeaderBadge } from './src/commands/ai/status.ts';
      import { createColorizer } from './src/core/output.ts';

      db.setAiSetting('ai.provider', 'gemini');
      db.setAiSetting('ai.api_key', 'AIzaSyManualPinnedKey1234567890', { secret: true });
      db.setAiSetting('ai.model', 'gemini-3.0-flash');
      setAiModelMode('manual');
      cacheTextModels([
        { id: 'gemini-3.1-flash-lite', displayName: 'Lite', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemini-3.0-flash', displayName: 'Flash 3', supportedGenerationMethods: ['generateContent'] },
      ]);

      // Manual mode must NOT silently switch models on 503
      const seen = [];
      await assert.rejects(() =>
        callAiChat({
          taskType: 'routing',
          messages: [{ role: 'user', content: 'test' }],
          fetchImpl: async (url) => {
            seen.push(String(url));
            return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
          },
        })
      );
      assert.equal(seen.length, 1, 'manual mode must stay pinned to chosen model');
      assert.ok(seen[0].includes('gemini-3.0-flash'));

      // --reset-health clears cooldown table
      db.upsertAiModelHealth({
        model_id: 'gemini-3.0-flash',
        status: 'cooling_down',
        cooldown_until: new Date(Date.now() + 60_000).toISOString(),
        last_error_code: '503',
        avg_latency_ms: null,
        last_success_at: null,
      });
      assert.equal(db.listAiModelHealth().length, 1);
      const baseOpts = { json: true, yes: true, dryRun: false, color: false, ignoreConfig: true };
      const c = createColorizer(false);
      await runChangeGeminiModel({
        resetHealth: true,
        globalOpts: baseOpts,
        interactive: false,
        c,
      });
      assert.equal(db.listAiModelHealth().length, 0);

      // --auto switches mode to auto and probes first healthy candidate
      await runChangeGeminiModel({
        auto: true,
        globalOpts: baseOpts,
        interactive: false,
        c,
        fetchImpl: async () => new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }],
        }), { status: 200 }),
      });
      assert.equal(db.getAiSetting('ai.model_mode'), 'auto');
      assert.equal(db.getAiSetting('ai.active_auto_model'), 'gemini-3.1-flash-lite');

      const autoBadge = formatGeminiHeaderBadge({
        state: 'connected',
        modelMode: 'auto',
        modelId: 'gemini-3.1-flash-lite',
        maskedKey: 'AIza...7890',
        keySource: 'db',
        lastLatencyMs: 90,
        lastCheckedAt: null,
        lastConnectedAt: null,
        lastError: null,
        displayName: 'Lite',
        availableModelCount: 2,
      }, c);
      assert.match(autoBadge, /Gemini Auto · gemini-3\.1-flash-lite/);

      console.log('MANUAL_AUTO_CLI_OK');
    `);
    assert.ok(out.includes('MANUAL_AUTO_CLI_OK'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
