import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execTsxSync } from './helpers/tsx.ts';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_ASSISTANT_TURN_CHARS,
  MAX_SESSION_EXCHANGES,
  MAX_SESSION_TOKENS,
  MAX_USER_TURN_CHARS,
  createSessionMemory,
  isSessionResetCommand,
} from '../src/core/agent_session.ts';
import { runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import {
  buildStage1SystemPrompt,
  detectLocalGreetingOrHelp,
} from '../src/core/agent_router.ts';
import {
  normalizeGeminiContents,
  type ResolvedAiConfig,
} from '../src/core/ai_client.ts';
import { runAgentSessionWithRecovery } from '../src/commands/agent/do.ts';

const REPO_ROOT = process.cwd();

function makeFakeConfig(model = 'gemini-3.5-flash-lite', mode: 'auto' | 'manual' = 'auto'): ResolvedAiConfig {
  return {
    chat: {
      provider: 'gemini',
      model,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIzaSyFakeSessionTestKey_1234567890',
    },
    fallback: null,
    stt: {
      provider: 'gemini',
      model,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIzaSyFakeSessionTestKey_1234567890',
    },
    configured: true,
    sttConfigured: true,
    modelMode: mode,
    sources: { provider: 'gemini', apiKey: 'test', model: 'test' },
  };
}

test('SessionMemory enforces 6-exchange cap, ~450 token budget, char truncation, and preserves sessionFacts', () => {
  const mem = createSessionMemory();
  mem.updateFacts({
    lastChannel: { id: '-100999888', title: 'Physics Vault' },
    lastRange: { from: 10, to: 35 },
    lastFolder: './lectures',
    lastExportPath: './exports/physics.md',
    lastAction: 'download.range',
    lastAccount: '+15551234567',
  });

  // Push 10 verbose exchanges
  for (let i = 1; i <= 10; i++) {
    mem.recordTurn(
      `User message #${i} ` + 'u'.repeat(260),
      `Assistant reply #${i} ` + 'a'.repeat(300)
    );
  }

  // Hard cap: max 6 completed exchanges (12 turns) and <= ~450 estimated tokens
  assert.ok(mem.turns.length <= MAX_SESSION_EXCHANGES * 2);
  assert.equal(mem.turns.length % 2, 0, 'turns must stay paired (user/assistant)');
  assert.ok(
    mem.estimatedTokens() <= MAX_SESSION_TOKENS,
    `expected <= ${MAX_SESSION_TOKENS} est tokens, got ${mem.estimatedTokens()}`
  );

  for (const t of mem.turns) {
    if (t.role === 'user') {
      assert.ok(t.text.length <= MAX_USER_TURN_CHARS, `user turn too long: ${t.text.length}`);
    } else {
      assert.ok(t.text.length <= MAX_ASSISTANT_TURN_CHARS, `assistant turn too long: ${t.text.length}`);
    }
  }

  // Structured facts survive aggressive turn pruning
  const ctx = mem.formatContextBlock();
  assert.match(ctx, /lastChannel=Physics Vault \(-100999888\)/);
  assert.match(ctx, /lastRange=10\.\.35/);
  assert.match(ctx, /lastFolder=\.\/lectures/);
  assert.match(ctx, /lastExportPath=\.\/exports\/physics\.md/);
  assert.match(ctx, /lastAction=download\.range/);
  // Oldest exchange #1 must have been evicted
  assert.equal(ctx.includes('User message #1 '), false);
  // Newest exchange #10 must still be present
  assert.match(ctx, /User message #10/);

  // Reset commands
  assert.equal(isSessionResetCommand('/clear'), true);
  assert.equal(isSessionResetCommand('clear memory'), true);
  assert.equal(isSessionResetCommand('reset chat!'), true);
  assert.equal(isSessionResetCommand('New Session'), true);
  assert.equal(isSessionResetCommand('download videos'), false);

  mem.clear();
  assert.equal(mem.isEmpty(), true);
  assert.equal(mem.formatContextBlock(), '');
});

test('SessionMemory redacts AIza and AQ secrets before saving turns or facts', () => {
  const aiza = 'AIzaSyVerySecretKeyValue_1234567890';
  const aq = 'AQ.Ab8RN6VerySecretSessionKey_987654';
  const mem = createSessionMemory();

  mem.recordTurn(`my key is ${aiza}`, `never echo ${aq}`);
  mem.updateFacts({
    lastFolder: `./tmp/${aiza}`,
    lastExportPath: `./out/${aq}.json`,
  });

  const block = mem.formatContextBlock();
  assert.equal(block.includes(aiza), false, 'AIza secret must be redacted');
  assert.equal(block.includes(aq), false, 'AQ secret must be redacted');
  assert.match(block, /<AI_KEY_REDACTED>/);
});

test('normalizeGeminiContents always ends strictly on a user turn (never trailing model)', () => {
  const normalized = normalizeGeminiContents([
    { role: 'system', content: 'static sys prompt' },
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'reply' },
  ]);
  assert.equal(normalized.length, 1);
  assert.equal(normalized[0].role, 'user');
  assert.equal(normalized[0].parts[0].text, 'first');

  const alreadyValid = normalizeGeminiContents([
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'u2' },
  ]);
  assert.equal(alreadyValid.length, 3);
  assert.equal(alreadyValid[alreadyValid.length - 1].role, 'user');

  const onlyModel = normalizeGeminiContents([
    { role: 'assistant', content: 'orphan' },
  ]);
  assert.equal(onlyModel.length, 1);
  assert.equal(onlyModel[0].role, 'user');
});

test('Capability fast-path runs locally with 0 AI calls AND records turn in SessionMemory for follow-up recall', async () => {
  const mem = createSessionMemory();
  const cfg = makeFakeConfig();

  assert.ok(detectLocalGreetingOrHelp('what things you can do for me?'));
  assert.ok(detectLocalGreetingOrHelp('what do you do?'));
  assert.ok(detectLocalGreetingOrHelp('features'));
  assert.ok(detectLocalGreetingOrHelp('capabilities'));

  let stage1Calls = 0;
  const first = await runTwoStageAgentLoop({
    userRequest: 'what things you can do for me?',
    config: cfg,
    sessionMemory: mem,
    callAiStage1: async () => {
      stage1Calls++;
      throw new Error('must not call Stage 1 AI on capability fast-path');
    },
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => false,
  });
  assert.equal(first.status, 'direct_reply');
  assert.equal(first.localFastPath, true);
  assert.equal(stage1Calls, 0);
  assert.equal(mem.turns.length, 2);
  assert.match(mem.turns[0].text, /what things you can do for me/i);

  // Previous-message recall hits the zero-token RAM-only session.recall fast-path (0 AI calls)
  const recallRes = await runTwoStageAgentLoop({
    userRequest: 'what did we discuss in the previous message?',
    config: cfg,
    sessionMemory: mem,
    callAiStage1: async () => {
      stage1Calls++;
      throw new Error('Expected zero-token session.recall fast-path for previous message recall');
    },
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => false,
  });
  assert.equal(stage1Calls, 0);
  assert.equal(recallRes.status, 'local_tool');
  assert.equal(recallRes.localToolName, 'session.recall');
  assert.equal(recallRes.localFastPath, true);
  assert.match(JSON.stringify(recallRes.localToolResult), /what things you can do for me/i);

  // Normal follow-up turn receives [SESSION CONTEXT] while static system prompt stays unchanged at top
  let seenSystemPrompt = '';
  let seenUserPrompt = '';
  const staticSys = buildStage1SystemPrompt({
    activeModel: cfg.chat.model,
    modelMode: cfg.modelMode === 'auto' ? 'auto' : 'manual',
  });
  const second = await runTwoStageAgentLoop({
    userRequest: 'tell me more about the first option',
    config: cfg,
    sessionMemory: mem,
    callAiStage1: async (messages) => {
      stage1Calls++;
      seenSystemPrompt = messages[0].content;
      seenUserPrompt = messages[1].content;
      return {
        text: JSON.stringify({
          domains: [],
          handoff: null,
          direct_reply: 'You asked what things I can do for you in MirrorGram.',
        }),
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        usedFallback: false,
      };
    },
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => false,
  });

  assert.equal(stage1Calls, 1);
  assert.equal(seenSystemPrompt, staticSys, 'static system prompt must stay identical for prefix caching');
  assert.match(seenUserPrompt, /\[SESSION CONTEXT\]/);
  assert.match(seenUserPrompt, /what things you can do for me/i);
  assert.equal(second.status, 'direct_reply');
  assert.match(second.directReply || '', /what things I can do for you/i);
});

test('SessionMemory facts carry over across Auto model failover (503 -> Tier 2 fallback) and flash-lite ranks ahead of sticky Helium', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirrorgram-session-failover-'));
  try {
    const script = `
      import assert from 'node:assert/strict';
      import { initializeCoreStorage, db } from '${path.join(REPO_ROOT, 'src/core/db.ts').replace(/\\/g, '/')}';
      import { createSessionMemory } from '${path.join(REPO_ROOT, 'src/core/agent_session.ts').replace(/\\/g, '/')}';
      import { runTwoStageAgentLoop } from '${path.join(REPO_ROOT, 'src/core/agent_loop.ts').replace(/\\/g, '/')}';
      import {
        callAiChat,
        cacheTextModels,
        rankModelsForAuto,
        setAiModelMode,
        setActiveAutoModel,
      } from '${path.join(REPO_ROOT, 'src/core/ai_client.ts').replace(/\\/g, '/')}';

      await initializeCoreStorage();

      const models = [
        { id: 'gemini-4-helium', displayName: 'Helium', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemini-3.5-flash-lite', displayName: 'Flash Lite 3.5', supportedGenerationMethods: ['generateContent'] },
        { id: 'gemini-3.0-flash', displayName: 'Flash 3', supportedGenerationMethods: ['generateContent'] },
      ];
      cacheTextModels(models, new Date().toISOString(), 'AQ.TestAutoFailoverSessionKey_123456');
      setAiModelMode('auto');

      // Mark gemini-4-helium as previously successful (sticky in its OWN tier only)
      db.upsertAiModelHealth({
        model_id: 'gemini-4-helium',
        status: 'healthy',
        cooldown_until: null,
        last_error_code: null,
        avg_latency_ms: 200,
        last_success_at: new Date().toISOString(),
      });

      const ranked = rankModelsForAuto(models, 'routing').map((m) => m.id);
      assert.equal(ranked[0], 'gemini-3.5-flash-lite', 'healthy flash-lite must outrank previously successful helium');
      assert.ok(ranked.indexOf('gemini-3.5-flash-lite') < ranked.indexOf('gemini-4-helium'));
      assert.ok(ranked.indexOf('gemini-3.0-flash') < ranked.indexOf('gemini-4-helium'));

      setActiveAutoModel(ranked[0]);

      const mem = createSessionMemory();
      mem.updateFacts({
        lastChannel: { id: '-100111222', title: 'Physics Vault' },
        lastRange: { from: 10, to: 35 },
        lastFolder: './lectures',
      });
      mem.recordTurn('download videos from Physics Vault #10 to #35 into ./lectures', 'Confirmed plan: download 26 videos.');

      const cfg = {
        chat: {
          provider: 'gemini',
          model: 'gemini-3.5-flash-lite',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'AQ.TestAutoFailoverSessionKey_123456',
        },
        fallback: null,
        stt: {
          provider: 'gemini',
          model: 'gemini-3.5-flash-lite',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'AQ.TestAutoFailoverSessionKey_123456',
        },
        configured: true,
        sttConfigured: true,
        modelMode: 'auto',
        sources: { provider: 'gemini', apiKey: 'test', model: 'test' },
      };

      const seenModels = [];
      const seenUserPayloads = [];
      const res = await runTwoStageAgentLoop({
        userRequest: 'what was that folder and range?',
        config: cfg,
        sessionMemory: mem,
        callAiStage1: (messages, config) =>
          callAiChat({
            messages,
            config,
            taskType: 'routing',
            jsonMode: true,
            temperature: 0,
            maxTokens: 256,
            fetchImpl: async (url, init) => {
              const u = String(url);
              const m = u.match(/models\\/([^:]+):generateContent/);
              const model = m ? decodeURIComponent(m[1]) : 'unknown';
              seenModels.push(model);
              const body = JSON.parse(String(init.body));
              const lastRole = body.contents[body.contents.length - 1]?.role;
              assert.equal(lastRole, 'user', 'outbound Gemini request must end on user turn');
              seenUserPayloads.push(body.contents.map((c) => c.parts.map((p) => p.text).join('')).join('\\n'));
              if (model === 'gemini-3.5-flash-lite') {
                return new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503 });
              }
              return new Response(JSON.stringify({
                candidates: [{
                  content: {
                    parts: [{
                      text: JSON.stringify({
                        domains: [],
                        handoff: null,
                        direct_reply: 'Last folder was ./lectures and range was 10..35.',
                      }),
                    }],
                  },
                  finishReason: 'STOP',
                }],
              }), { status: 200 });
            },
          }),
        runReadTool: async () => ({}),
        askUser: async () => null,
        confirmPlan: async () => false,
      });

      assert.equal(res.status, 'direct_reply');
      assert.deepEqual(seenModels, ['gemini-3.5-flash-lite', 'gemini-3.0-flash']);
      assert.ok(seenUserPayloads[1].includes('lastChannel=Physics Vault (-100111222)'));
      assert.ok(seenUserPayloads[1].includes('lastRange=10..35'));
      assert.ok(seenUserPayloads[1].includes('lastFolder=./lectures'));
      console.log('SESSION_FAILOVER_OK');
    `;
    const out = execTsxSync(['--input-type=module', '-e', script], {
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
    assert.ok(out.includes('SESSION_FAILOVER_OK'), out);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runAgentSessionWithRecovery forwards failure reason to switchAuto', async () => {
  let attempts = 0;
  let capturedReason = '';
  const result = await runAgentSessionWithRecovery({
    initialRequest: 'check unread',
    continuousMode: false,
    interactive: true,
    runTurn: async () => {
      attempts++;
      if (attempts === 1) {
        return { status: 'error', reason: 'unavailable (HTTP 503)' };
      }
      return { status: 'direct_reply' };
    },
    pickRecovery: async () => 'switch_auto',
    switchAuto: async (reason) => {
      capturedReason = reason || '';
    },
  });
  assert.equal(result, 'done');
  assert.equal(attempts, 2);
  assert.equal(capturedReason, 'unavailable (HTTP 503)');
});
