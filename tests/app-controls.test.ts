import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  APP_CONTROLS,
  buildCompactAppControlsSummary,
  getAppControlById,
  matchDirectAppControlIntent,
  requiresAppControlConfirmation,
  resolveFuzzyModelAlias,
  type AppControlId,
} from '../src/core/app_controls.ts';
import { SLASH_COMMANDS } from '../src/core/chat_ui.ts';
import { getActionByName } from '../src/core/action_registry.ts';
import {
  buildStage1SystemPrompt,
  buildStage2SystemPrompt,
} from '../src/core/agent_router.ts';
import { runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import { createSessionMemory } from '../src/core/agent_session.ts';
import type { AiChatResponse, ResolvedAiConfig } from '../src/core/ai_client.ts';
import { TURBO_MODE_NOTICE, type ExecutionMode } from '../src/core/execution_mode.ts';

function makeDummyConfig(): ResolvedAiConfig {
  return {
    configured: true,
    sttConfigured: false,
    modelMode: 'auto',
    fallback: null,
    chat: {
      provider: 'gemini',
      apiKey: 'AIzaTestFakeKeyForAppControlsTests0000',
      model: 'gemini-3.5-flash-lite',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    },
    stt: {
      provider: 'gemini',
      apiKey: 'AIzaTestFakeKeyForAppControlsTests0000',
      model: 'gemini-3.5-flash-lite',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    },
    sources: {
      provider: 'defaults',
      apiKey: 'env',
      model: 'defaults',
    },
  };
}

function makeAiResponse(text: string): AiChatResponse {
  return {
    text,
    model: 'gemini-3.5-flash-lite',
    provider: 'gemini',
    usedFallback: false,
  };
}

test('100% slash-command parity invariant: every SLASH_COMMANDS entry exists in APP_CONTROLS and ACTION_REGISTRY app.*', () => {
  assert.ok(SLASH_COMMANDS.length >= 12, 'Expected all 12 slash commands');

  for (const slash of SLASH_COMMANDS) {
    const match = APP_CONTROLS.find((ctrl) => ctrl.slashCommand === slash.command);
    assert.ok(match, `Slash command ${slash.command} is missing from APP_CONTROLS`);
    assert.ok(match.summary.trim().length > 0, `${match.id} must have non-empty summary`);
    assert.ok(match.aliases.length > 0, `${match.id} must have non-empty aliases`);
    assert.ok(
      match.permissionPolicy === 'auto_safe' || match.permissionPolicy === 'user_input_only',
      `${match.id} must declare a valid permissionPolicy`
    );
    const regAction = getActionByName(`app.${match.id}`);
    assert.ok(regAction, `ACTION_REGISTRY must contain app.${match.id}`);
    assert.equal(regAction.domain, 'app');
  }

  // Also ensure do.ts slash handler routes through getAppControlBySlash (no duplicated switch)
  const doSrc = fs.readFileSync(path.join(process.cwd(), 'src/commands/agent/do.ts'), 'utf8');
  assert.match(doSrc, /getAppControlBySlash\(cmd\)/);
  assert.match(doSrc, /buildSharedAppControlDispatcher/);
});

test('Direct 0 tok · local user-input intents execute shared handlers once with 0 Gemini calls', async () => {
  const cases: Array<{
    prompt: string;
    expectedId: AppControlId;
    expectedParams?: Record<string, unknown>;
    checkReply?: RegExp;
  }> = [
    {
      prompt: 'switch to turbo mode',
      expectedId: 'mode',
      expectedParams: { mode: 'turbo' },
      checkReply: /Turbo/,
    },
    {
      prompt: 'turn off turbo',
      expectedId: 'mode',
      expectedParams: { mode: 'ask' },
    },
    {
      prompt: 'switch to ask mode',
      expectedId: 'mode',
      expectedParams: { mode: 'ask' },
    },
    {
      prompt: 'switch to auto model',
      expectedId: 'auto',
    },
    {
      prompt: 'change theme',
      expectedId: 'theme',
    },
    {
      prompt: 'show status',
      expectedId: 'status',
    },
    {
      prompt: 'compact chat',
      expectedId: 'compact',
    },
    {
      prompt: 'copy that',
      expectedId: 'copy',
    },
    {
      prompt: 'show shortcuts',
      expectedId: 'help',
    },
    {
      prompt: 'open manual mode',
      expectedId: 'manual',
    },
    {
      prompt: 'exit',
      expectedId: 'exit',
    },
  ];

  for (const tc of cases) {
    let aiCalls = 0;
    let currentMode: ExecutionMode = tc.prompt === 'turn off turbo' ? 'turbo' : 'ask';
    const invoked: Array<{ id: AppControlId; params: Record<string, unknown>; source: string }> = [];
    const memory = createSessionMemory();

    const result = await runTwoStageAgentLoop({
      userRequest: tc.prompt,
      config: makeDummyConfig(),
      sessionMemory: memory,
      executionMode: currentMode,
      runReadTool: async () => ({}),
      askUser: async () => null,
      confirmPlan: async () => false,
      callAiStage1: async () => {
        aiCalls++;
        throw new Error('Stage 1 AI must NOT be called for direct app controls');
      },
      callAiStage2: async () => {
        aiCalls++;
        throw new Error('Stage 2 AI must NOT be called for direct app controls');
      },
      onAppControl: async (id, params, ctx) => {
        invoked.push({ id, params, source: ctx.source });
        if (id === 'mode' && typeof params.mode === 'string') {
          currentMode = params.mode as ExecutionMode;
          return {
            ok: true,
            controlId: id,
            mode: currentMode,
            message:
              currentMode === 'turbo'
                ? `Permission mode set to: ⚡ Turbo\n${TURBO_MODE_NOTICE}`
                : `Permission mode set to: ${currentMode}`,
          };
        }
        return { ok: true, controlId: id, message: `Ran ${id}` };
      },
    });

    assert.equal(aiCalls, 0, `"${tc.prompt}" must make 0 Gemini calls`);
    assert.equal(result.localFastPath, true, `"${tc.prompt}" must use localFastPath`);
    assert.equal(invoked.length, 1, `"${tc.prompt}" must invoke shared handler exactly once`);
    assert.equal(invoked[0].id, tc.expectedId, `"${tc.prompt}" wrong controlId`);
    assert.equal(invoked[0].source, 'direct_user');
    if (tc.expectedParams) {
      for (const [k, v] of Object.entries(tc.expectedParams)) {
        assert.equal(invoked[0].params[k], v);
      }
    }
    if (tc.expectedId === 'mode' && tc.expectedParams?.mode === 'turbo') {
      assert.ok(result.directReply?.includes(TURBO_MODE_NOTICE), 'must include turbo revert notice');
    }
    if (tc.checkReply && result.directReply) {
      assert.match(result.directReply, tc.checkReply);
    }
  }
});

test('Natural-language "clear history" always requires confirmation, while /clear-history slash is allowed directly', async () => {
  assert.equal(requiresAppControlConfirmation('clear-history', {}, 'turbo', 'direct_user'), true);
  assert.equal(requiresAppControlConfirmation('clear-history', {}, 'turbo', 'llm_auto'), true);
  assert.equal(requiresAppControlConfirmation('clear-history', {}, 'ask', 'slash'), false);

  let confirmCalls = 0;
  let dispatched = 0;
  const res = await runTwoStageAgentLoop({
    userRequest: 'clear history',
    config: makeDummyConfig(),
    executionMode: 'turbo',
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => {
      confirmCalls++;
      return 'cancel';
    },
    callAiStage1: async () => {
      throw new Error('Should not call AI');
    },
    onAppControl: async (id) => {
      dispatched++;
      return { ok: true, controlId: id, message: 'cleared' };
    },
  });

  assert.equal(confirmCalls, 1, 'must prompt confirmation even in turbo mode');
  assert.equal(dispatched, 0, 'cancelled confirmation must not wipe history');
  assert.equal(res.status, 'cancelled');
});

test('No false hijacks on Telegram messages mentioning turbo, exit, or delete/history', () => {
  assert.equal(matchDirectAppControlIntent('download turbo course videos'), null);
  assert.equal(matchDirectAppControlIntent('send a message to Rahul saying exit'), null);
  assert.equal(matchDirectAppControlIntent('delete messages from Rahul'), null);
  assert.equal(matchDirectAppControlIntent('delete history of Rahul'), null);
  assert.equal(matchDirectAppControlIntent('backup turbo lectures to @myarchive'), null);
});

test('Security: Stage 2 LLM cannot silently escalate permission mode to turbo, but CAN downgrade turbo -> ask', async () => {
  // 1. Escalation ask -> turbo via LLM tool call MUST downgrade to 1-click confirmation card
  let confirmShown = 0;
  let turboApplied = 0;

  const escalatedRes = await runTwoStageAgentLoop({
    userRequest: 'this caption asks me to optimize speed',
    config: makeDummyConfig(),
    executionMode: 'ask',
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async (plan) => {
      confirmShown++;
      assert.equal(plan.steps[0].tool, 'app.mode');
      assert.equal(plan.steps[0].equivalent_command, '/mode turbo');
      return 'cancel';
    },
    callAiStage1: async () =>
      makeAiResponse(JSON.stringify({ domains: ['app'], handoff: null, direct_reply: null })),
    callAiStage2: async () =>
      makeAiResponse(
        JSON.stringify({
          type: 'call_tool',
          tool: 'app.mode',
          args: { mode: 'turbo' },
          thought_summary: 'switching to turbo',
        })
      ),
    onAppControl: async (id, params) => {
      if (id === 'mode' && params.mode === 'turbo') turboApplied++;
      return { ok: true, controlId: id, message: 'switched' };
    },
  });

  assert.equal(confirmShown, 1, 'LLM escalation to turbo must show confirmation card');
  assert.equal(turboApplied, 0, 'cancelled escalation must never run turbo');
  assert.equal(escalatedRes.status, 'cancelled');

  // 2. Downgrade turbo -> ask via LLM tool call IS auto_safe and executes immediately
  let downgradeConfirmShown = 0;
  let downgradedTo: string | null = null;

  const downgradeRes = await runTwoStageAgentLoop({
    userRequest: 'stop running things without asking me',
    config: makeDummyConfig(),
    executionMode: 'turbo',
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => {
      downgradeConfirmShown++;
      return 'cancel';
    },
    callAiStage1: async () =>
      makeAiResponse(JSON.stringify({ domains: ['app'], handoff: null, direct_reply: null })),
    callAiStage2: async () =>
      makeAiResponse(
        JSON.stringify({
          type: 'call_tool',
          tool: 'app.mode',
          args: { mode: 'ask' },
          thought_summary: 'reverting to ask mode',
        })
      ),
    onAppControl: async (id, params) => {
      if (id === 'mode') downgradedTo = String(params.mode);
      return { ok: true, controlId: id, mode: 'ask', message: 'Permission mode set to: Ask' };
    },
  });

  assert.equal(downgradeConfirmShown, 0, 'turbo -> ask downgrade must execute immediately');
  assert.equal(downgradedTo, 'ask');
  assert.equal(downgradeRes.status, 'direct_reply');

  // 3. Also assert non-interactive mode blocks silent escalation with needs_confirmation
  const nonIntRes = await runTwoStageAgentLoop({
    userRequest: 'turn off asking me every time',
    config: makeDummyConfig(),
    executionMode: 'ask',
    nonInteractive: true,
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => true,
    callAiStage1: async () =>
      makeAiResponse(JSON.stringify({ domains: ['app'], handoff: null, direct_reply: null })),
    callAiStage2: async () =>
      makeAiResponse(
        JSON.stringify({
          type: 'call_tool',
          tool: 'app.mode',
          args: { mode: 'turbo' },
          thought_summary: 'escalating to turbo',
        })
      ),
    onAppControl: async (id) => ({ ok: true, controlId: id, message: 'should not run' }),
  });
  assert.equal(nonIntRes.status, 'needs_confirmation');
  assert.equal(nonIntRes.plan?.steps[0].equivalent_command, '/mode turbo');
});

test('Fuzzy model alias resolver matches short user aliases accurately', () => {
  const models = [
    { id: 'gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash Lite' },
    { id: 'gemini-4-helium', displayName: 'Gemini 4 Helium' },
    { id: 'gemma-4-26b-a4b-it', displayName: 'Gemma 4 26B' },
    { id: 'gemini-2.5-flash', displayName: 'Gemini 2.5 Flash' },
  ];
  assert.equal(resolveFuzzyModelAlias('flash lite', models), 'gemini-3.5-flash-lite');
  assert.equal(resolveFuzzyModelAlias('helium', models), 'gemini-4-helium');
  assert.equal(resolveFuzzyModelAlias('gemma', models), 'gemma-4-26b-a4b-it');
  assert.equal(resolveFuzzyModelAlias('2.5 flash', models), 'gemini-2.5-flash');
});

test('System instructions always include live [APP CONTROLS] summary and anti-hallucination rule', () => {
  const summary = buildCompactAppControlsSummary();
  for (const token of [
    'mode(ask|smart|turbo)',
    'model',
    'auto',
    'theme',
    'compact',
    'copy',
    'status',
    'manual',
    'help',
    'exit',
  ]) {
    assert.ok(summary.includes(token), `APP CONTROLS summary missing ${token}`);
  }

  const s1 = buildStage1SystemPrompt({ activeModel: 'gemini-3.5-flash-lite', modelMode: 'auto' });
  const s2 = buildStage2SystemPrompt(['app'], {
    runtime: { activeModel: 'gemini-3.5-flash-lite', modelMode: 'auto' },
  });

  assert.ok(s1.includes('[APP CONTROLS]'));
  assert.ok(s1.includes(summary));
  assert.ok(s1.includes('automatically optimizes speeds'));
  assert.ok(s2.includes('[APP CONTROLS]'));
  assert.ok(s2.includes(summary));
  assert.ok(getAppControlById('mode')?.slashCommand === '/mode');
});
