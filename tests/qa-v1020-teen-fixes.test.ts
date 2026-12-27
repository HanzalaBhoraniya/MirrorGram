import assert from 'node:assert/strict';
import test from 'node:test';
import { getActionByName, getScopedActionsForDomains } from '../src/core/action_registry.ts';
import { runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import {
  buildStage2SystemPrompt,
  detectLocalGreetingOrHelp,
  detectLocalReadOnlyOneLiner,
} from '../src/core/agent_router.ts';
import { SessionMemory } from '../src/core/agent_session.ts';
import type { ResolvedAiConfig } from '../src/core/ai_client.ts';
import { matchDirectAppControlIntent } from '../src/core/app_controls.ts';

const TEST_AI_CONFIG: ResolvedAiConfig = {
  configured: true,
  sttConfigured: false,
  modelMode: 'auto',
  fallback: null,
  chat: {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    apiKey: 'AIzaSyTestKeyValueForUnitTests123456',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
  stt: {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    apiKey: 'AIzaSyTestKeyValueForUnitTests123456',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
  sources: {
    provider: 'defaults',
    apiKey: 'env',
    model: 'defaults',
  },
};

test('TEEN_10/10B/21: clean.deleted_accounts_preview and clean.my_messages_preview are read-tier tools', () => {
  const deletedPreview = getActionByName('clean.deleted_accounts_preview');
  assert.ok(deletedPreview);
  assert.equal(deletedPreview!.riskTier, 'read');
  assert.equal(deletedPreview!.domain, 'clean');

  const myMsgPreview = getActionByName('clean.my_messages_preview');
  assert.ok(myMsgPreview);
  assert.equal(myMsgPreview!.riskTier, 'read');
  assert.equal(myMsgPreview!.domain, 'clean');

  const scoped = getScopedActionsForDomains(['clean']);
  assert.ok(scoped.readTools.some((t) => t.name === 'clean.deleted_accounts_preview'));
  assert.ok(scoped.readTools.some((t) => t.name === 'clean.my_messages_preview'));

  const stage2 = buildStage2SystemPrompt(['clean']);
  assert.match(stage2, /clean\.deleted_accounts_preview/);
  assert.match(stage2, /never repeat your previous reply verbatim/i);
});

test('TEEN_20: ai.status tool summary and action include usage_today', () => {
  const aiStatus = getActionByName('ai.status');
  assert.ok(aiStatus);
  assert.equal(aiStatus!.riskTier, 'read');
  assert.match(aiStatus!.summary, /usage_today/i);
});

test('TEEN_9/18/19: /tokens and /help slash commands run locally at 0 tokens without calling Gemini', async () => {
  let aiCalls = 0;
  const dispatched: Array<{ id: string; source: string }> = [];

  for (const input of ['/tokens', '/help']) {
    const res = await runTwoStageAgentLoop({
      userRequest: input,
      config: TEST_AI_CONFIG,
      nonInteractive: true,
      dryRun: true,
      connectedContext: '',
      onAppControl: async (id, _params, ctx) => {
        dispatched.push({ id, source: ctx.source });
        return { ok: true, controlId: id, message: `Executed ${id}` };
      },
      callAiStage1: async () => {
        aiCalls++;
        throw new Error('Stage 1 must not be called for slash commands');
      },
      callAiStage2: async () => {
        aiCalls++;
        throw new Error('Stage 2 must not be called for slash commands');
      },
      runReadTool: async () => ({}),
      askUser: async () => null,
      confirmPlan: async () => 'cancel',
    });

    assert.equal(res.status, 'direct_reply');
    assert.equal(res.localFastPath, true);
    assert.equal(res.usage?.totalTokens ?? 0, 0);
  }

  assert.equal(aiCalls, 0);
  assert.deepEqual(dispatched, [
    { id: 'tokens', source: 'slash' },
    { id: 'help', source: 'slash' },
  ]);

  assert.equal(
    matchDirectAppControlIntent('how many tokens have I burned today talking to you lol')?.id,
    'tokens'
  );
  assert.equal(matchDirectAppControlIntent('my token usage today')?.id, 'tokens');
});

test('TEEN_19: formatTokensReport includes SQLite Today totals even with 0 session LLM turns', () => {
  const mem = new SessionMemory();
  const report = mem.formatTokensReport({
    sessionTokens: 0,
    localSavedCount: 1,
    usageToday: {
      date_key: '2026-12-27',
      requests: 3,
      prompt_tokens: 2400,
      output_tokens: 250,
      thought_tokens: 57,
      local_saved_requests: 5,
      total_tokens: 2707,
    },
  });
  assert.match(report, /Today \(2026-12-27, SQLite\): 2,707 tok/);
  assert.match(report, /req: 3/);
  assert.match(report, /5 local/);
});

test('TEEN_1/2/4: bored emojis/punctuation/slang hit 0-tok local fast-path; GitHub proof triggers audit.doctor(online:true)', () => {
  for (const input of ['💀', '?', '???', 'bruh', 'idk', 'bored', 'gg', '💀🔥']) {
    const reply = detectLocalGreetingOrHelp(input, { version: '1.0.20' });
    assert.ok(reply, `Expected local 0-tok reply for "${input}"`);
    assert.match(reply!, /list channels/i);
  }

  // Real commands must NOT be hijacked by banter matcher
  assert.equal(detectLocalGreetingOrHelp('download videos #1-#5'), null);
  assert.equal(detectLocalGreetingOrHelp('check unread messages'), null);

  const proofMatch = detectLocalReadOnlyOneLiner(
    "no this repo doesn't exist, prove it by checking GitHub online!"
  );
  assert.ok(proofMatch);
  assert.equal(proofMatch!.tool, 'audit.doctor');
  assert.deepEqual(proofMatch!.args, { online: true });
});
