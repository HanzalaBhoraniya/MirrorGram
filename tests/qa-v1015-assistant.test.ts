import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  ACTION_REGISTRY,
  getActionByName,
} from '../src/core/action_registry.ts';
import {
  MAX_LLM_CALLS_PER_TURN,
  runTwoStageAgentLoop,
} from '../src/core/agent_loop.ts';
import {
  DEFAULT_MAX_AGENT_TURNS_V2,
  DEFAULT_MAX_READ_TOOLS_PER_TURN,
  buildStage2SystemPrompt,
  validateStage2Decision,
} from '../src/core/agent_router.ts';
import {
  rankModelsForAuto,
  type AiChatResponse,
  type GeminiModelInfo,
  type ResolvedAiConfig,
} from '../src/core/ai_client.ts';

function makeDummyConfig(model = 'gemini-2.5-flash'): ResolvedAiConfig {
  return {
    configured: true,
    sttConfigured: false,
    modelMode: 'auto',
    fallback: null,
    chat: {
      provider: 'gemini',
      apiKey: 'AIzaTestFakeKeyForUnitTestsOnly00000000',
      model,
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    },
    stt: {
      provider: 'gemini',
      apiKey: 'AIzaTestFakeKeyForUnitTestsOnly00000000',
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

function makeAiResponse(text: string, model = 'gemini-2.5-flash'): AiChatResponse {
  return {
    text,
    model,
    provider: 'gemini',
    usedFallback: false,
  };
}

function makeModelInfo(id: string, displayName: string): GeminiModelInfo {
  return {
    id,
    displayName,
    description: '',
    inputTokenLimit: 1048576,
    outputTokenLimit: 8192,
  };
}

test('Gemini Auto pool excludes omni/video/audio-only models and skips paid_only/unavailable cooldowns', () => {
  const models: GeminiModelInfo[] = [
    makeModelInfo('gemini-2.5-pro', 'Gemini 2.5 Pro'),
    makeModelInfo('gemini-omni-1.1-flash', 'Gemini Omni 1.1 Flash'),
    makeModelInfo('gemini-omni-1.2-flash', 'Gemini Omni 1.2 Flash'),
    makeModelInfo('gemini-2.5-flash-audio', 'Gemini 2.5 Flash Audio'),
    makeModelInfo('gemini-2.5-flash-lite', 'Gemini 2.5 Flash Lite'),
    makeModelInfo('gemini-2.0-flash', 'Gemini 2.0 Flash'),
  ];

  const nowIso = new Date().toISOString();
  const futureIso = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const ranked = rankModelsForAuto(models, 'stage2', [
    {
      model_id: 'gemini-2.5-pro',
      status: 'paid_only',
      cooldown_until: futureIso,
      last_error_code: '429',
      last_success_at: null,
      avg_latency_ms: null,
      updated_at: nowIso,
    },
    {
      model_id: 'gemini-2.0-flash',
      status: 'unavailable',
      cooldown_until: futureIso,
      last_error_code: '404',
      last_success_at: null,
      avg_latency_ms: null,
      updated_at: nowIso,
    },
  ]);
  const ids = ranked.map((m) => m.id);
  assert.deepEqual(ids, ['gemini-2.5-flash-lite']);
});

test('Action registry includes all power-user tools and preserves Windows paths + --account in equivalent_command', () => {
  const requiredTools = [
    'schedule.remove',
    'group.create',
    'group.add',
    'group.show',
    'group.remove',
    'audit.doctor',
    'backup.audit',
    'ai.index',
    'ai.ask',
    'ai.digest',
    'ai.transcribe',
  ];
  for (const name of requiredTools) {
    assert.ok(ACTION_REGISTRY.some((a) => a.name === name), `Missing action "${name}"`);
  }

  const dl = getActionByName('download.range');
  assert.ok(dl);
  const dlCmd = dl.buildCommand({
    channel: 'Course Vault',
    dir: 'C:\\Users\\Alex\\Downloads',
    account: 'Account 2',
  });
  assert.match(dlCmd, /C:\\Users\\Alex\\Downloads/);
  assert.doesNotMatch(dlCmd, /C:\\\\Users/);
  assert.match(dlCmd, /--account "Account 2"/);

  const noteAdd = getActionByName('note.add');
  assert.ok(noteAdd);
  const noteValidated = noteAdd.validate({
    text: 'Check invoices',
    account: 'Account 4',
  });
  assert.equal(noteValidated.ok, true);
  if (noteValidated.ok) {
    const cmd = noteAdd.buildCommand(noteValidated.params);
    assert.match(cmd, /--account "Account 4"/);
  }

  const schedAdd = getActionByName('schedule.add');
  assert.ok(schedAdd);
  const schedValidated = schedAdd.validate({
    target: '@demo',
    message: 'Morning update',
    at: '+10m',
    account: 'Account 1',
  });
  assert.equal(schedValidated.ok, true);
  if (schedValidated.ok) {
    const cmd = schedAdd.buildCommand(schedValidated.params);
    assert.match(cmd, /--account "Account 1"/);
  }
});

test('Stage-2 budgets, direct_reply limit, and prompt injections are configured cleanly', () => {
  assert.equal(MAX_LLM_CALLS_PER_TURN, 12);
  assert.equal(DEFAULT_MAX_AGENT_TURNS_V2, 12);
  assert.equal(DEFAULT_MAX_READ_TOOLS_PER_TURN, 8);

  const prompt = buildStage2SystemPrompt(['backup', 'audit'], {
    connectedContext: 'Accounts (2): Alice (@alice, +1***11, active)',
    pinnedAccount: 'Alice',
  });
  assert.match(prompt, /\[CLI QUICK REFERENCE\]/);
  assert.match(prompt, /--relay-only/);
  assert.match(prompt, /NEVER "account login"/);
  assert.match(prompt, /\[CONNECTED CONTEXT\]/);
  assert.match(prompt, /Accounts \(2\): Alice/);
  assert.match(prompt, /\[PINNED ACCOUNT\] Always pass account="Alice"/);

  const longReply = 'A'.repeat(3500);
  const decision = validateStage2Decision({ type: 'direct_reply', message: longReply });
  assert.equal(decision.type, 'direct_reply');
  if (decision.type === 'direct_reply') {
    assert.equal(decision.message.length, 3500);
  }
});

test('runTwoStageAgentLoop auto-executes read-only confirm_plan steps and synthesizes direct_reply', async () => {
  const ranTools: string[] = [];
  let stage2Call = 0;
  let seenToolResult = false;

  const res = await runTwoStageAgentLoop({
    userRequest: 'Give me a full status report of my accounts and db',
    config: makeDummyConfig(),
    executionMode: 'ask',
    connectedContext: 'Accounts (1): Bob (+1***99, active)',
    checkPrerequisites: () => null,
    runReadTool: async (toolName) => {
      ranTools.push(toolName);
      if (toolName === 'audit.db_verify') return { ok: true, integrity: 'ok' };
      return { ok: true, count: 1 };
    },
    askUser: async () => null,
    confirmPlan: async () => {
      throw new Error('confirmPlan must NOT be called for read-only steps');
    },
    callAiStage1: async () =>
      makeAiResponse(JSON.stringify({ domains: ['audit'], handoff: null, direct_reply: null })),
    callAiStage2: async (messages) => {
      stage2Call++;
      if (stage2Call === 1) {
        return makeAiResponse(
          JSON.stringify({
            type: 'confirm_plan',
            summary: 'Check database integrity',
            steps: [{ tool: 'audit.db_verify', args: {}, warnings: [] }],
            notes: [],
          })
        );
      }
      seenToolResult = messages.some(
        (m) => m.role === 'user' && m.content.includes('TOOL_RESULT (audit.db_verify)')
      );
      return makeAiResponse(
        JSON.stringify({
          type: 'direct_reply',
          message: 'SQLite integrity check passed: ok.',
        })
      );
    },
  });

  assert.equal(res.status, 'direct_reply');
  assert.deepEqual(ranTools, ['audit.db_verify']);
  assert.equal(seenToolResult, true);
  assert.match(res.directReply || '', /integrity check passed/i);
});

test('runTwoStageAgentLoop applies pinnedAccount and returns needs_confirmation in nonInteractive mode', async () => {
  const res = await runTwoStageAgentLoop({
    userRequest: 'Schedule a reminder for tomorrow',
    config: makeDummyConfig(),
    executionMode: 'ask',
    nonInteractive: true,
    pinnedAccount: 'Account 4',
    connectedContext: 'Accounts (2): Account 1, Account 4',
    checkPrerequisites: () => null,
    runReadTool: async () => ({ ok: true }),
    askUser: async () => null,
    confirmPlan: async () => false,
    callAiStage1: async () =>
      makeAiResponse(JSON.stringify({ domains: ['schedule'], handoff: null, direct_reply: null })),
    callAiStage2: async () =>
      makeAiResponse(
        JSON.stringify({
          type: 'confirm_plan',
          summary: 'Schedule message to @demo',
          steps: [
            {
              tool: 'schedule.add',
              args: { target: '@demo', message: 'Ping', at: '+15m' },
              warnings: [],
            },
          ],
          notes: [],
        })
      ),
  });

  assert.equal(res.status, 'needs_confirmation');
  assert.ok(res.plan);
  assert.equal(res.plan.steps[0].params.account, 'Account 4');
  assert.match(res.plan.steps[0].equivalent_command, /--account "Account 4"/);
});

test('action_registry captures stdout in all modes and do.ts writes human replies to stdout + exits non-zero on JSON errors', () => {
  const registrySrc = fs.readFileSync(path.resolve('src/core/action_registry.ts'), 'utf8');
  assert.doesNotMatch(registrySrc, /const captureStdout = Boolean\(ctx\.globalOpts\.json\)/);
  assert.match(registrySrc, /const captureJson = options\.captureJson !== false/);

  const doSrc = fs.readFileSync(path.resolve('src/commands/agent/do.ts'), 'utf8');
  assert.match(
    doSrc,
    /process\.stdout\.write\(`\$\{result\.directReply \|\| 'No matching MirrorGram action found\.'\}\\n`\)/
  );
  assert.match(doSrc, /if \(isErrorOrLimit\)\s*\{\s*throw new CliExitError\(reason, 1, \{ alreadyEmittedJson: true \}\);/);
  assert.match(doSrc, /const isNeedsConfirmation = result\.status === 'needs_confirmation'/);
});
