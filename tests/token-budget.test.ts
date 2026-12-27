import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import {
  MAX_LLM_CALLS_PER_TURN,
  MAX_TOKENS_PER_TURN,
  SOFT_TOKENS_WARNING_PER_TURN,
  compactToolResultForLlm,
  estimateTokensFromText,
  measurePromptBreakdown,
  pruneAgentHistory,
  runTwoStageAgentLoop,
} from '../src/core/agent_loop.ts';
import {
  buildStage1SystemPrompt,
  buildStage2SystemPrompt,
} from '../src/core/agent_router.ts';
import { createSessionMemory } from '../src/core/agent_session.ts';
import type { AiChatMessage, AiChatResponse, ResolvedAiConfig } from '../src/core/ai_client.ts';
import {
  APP_CONTROLS,
  getAppControlById,
  getAppControlBySlash,
  matchDirectAppControlIntent,
} from '../src/core/app_controls.ts';
import {
  createChatTheme,
  formatCompactTokenCount,
  renderStatusStripLine,
  stripAnsiText,
  visibleLength,
} from '../src/core/chat_ui.ts';
import { buildErrorRecoveryOptions, isCallLimitError } from '../src/commands/agent/do.ts';

const FAKE_CONFIG: ResolvedAiConfig = {
  configured: true,
  sttConfigured: false,
  modelMode: 'auto',
  fallback: null,
  chat: {
    provider: 'gemini',
    apiKey: 'AIzaTestFakeKeyForTokenBudgetTests0000',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
  stt: {
    provider: 'gemini',
    apiKey: 'AIzaTestFakeKeyForTokenBudgetTests0000',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
  sources: {
    provider: 'defaults',
    apiKey: 'env',
    model: 'defaults',
  },
};

function makeResp(
  text: string,
  usage?: {
    inputTokens?: number;
    cachedTokens?: number;
    outputTokens?: number;
    thoughtTokens?: number;
    totalTokens?: number;
    retriedTokens?: number;
    calls?: number;
  },
  extra?: Partial<AiChatResponse>
): AiChatResponse {
  return {
    text,
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    usedFallback: false,
    usage,
    ...extra,
  };
}

test('Stage 1 prompt budget stays <= 900 est. tokens with [APP CONTROLS], [SESSION CONTEXT], and user message', () => {
  const mem = createSessionMemory();
  mem.updateFacts({
    lastChannel: { id: '-1001234567890', title: 'STAGE Academy' },
    lastMessageIds: [123632, 123779],
    lastAccount: 'Account 4',
  });
  mem.recordTurn('read post #123632', 'Post #123632 is a video: Intro Lecture.');

  const sys = buildStage1SystemPrompt({
    activeModel: 'gemini-3.5-flash-lite',
    modelMode: 'auto',
  });
  const user = mem.buildUserPromptWithContext('do you remember that post?');
  const breakdown = measurePromptBreakdown([
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ]);

  assert.ok(sys.includes('[APP CONTROLS]'));
  assert.ok(user.includes('[SESSION CONTEXT]'));
  assert.ok(
    breakdown.totalTokens <= 900,
    `Expected Stage 1 total <= 900 est. tokens, got ${breakdown.totalTokens} (sys=${breakdown.systemTokens}, user=${breakdown.userTokens})`
  );
});

test('Stage 2 single-domain prompt (msg/download) + 1 msg.read result stays <= 1,800 est. tokens and orders static content first', () => {
  const rawMsgRead = {
    peerId: '-1001234567890',
    account: 'Account 4',
    peer: { id: '-1001234567890', accessHash: '999999999999999' },
    messages: [
      {
        id: 123632,
        date: '2026-12-01T10:00:00Z',
        type: 'video',
        sizeMB: 42.5,
        filename: '01_intro.mp4',
        preview: 'STAGE Academy Module 1 Introduction lecture with notes',
        thumb: { bytes: 'AAAAAAAAAAAAAAAAAAAA' },
        entities: [{ className: 'MessageEntityBold', offset: 0, length: 5 }],
        dcId: 4,
      },
    ],
  };

  const compact = compactToolResultForLlm(rawMsgRead);
  const compactJson = JSON.stringify(compact);
  assert.equal(compactJson.includes('accessHash'), false);
  assert.equal(compactJson.includes('thumb'), false);
  assert.equal(compactJson.includes('entities'), false);
  assert.equal(compactJson.includes('dcId'), false);
  assert.equal(compactJson.includes('Account 4'), false);

  for (const domain of ['msg', 'download'] as const) {
    const sys = buildStage2SystemPrompt([domain], {
      runtime: { activeModel: 'gemini-3.5-flash-lite', modelMode: 'auto' },
      connectedContext: 'Accounts (1): Account 4 (active)',
      pinnedAccount: 'Account 4',
    });

    // Prefix-cache layout check: static READ/ACTIONS schemas come BEFORE volatile context/runtime
    const readIdx = sys.indexOf('READ(');
    const connIdx = sys.indexOf('[CONNECTED CONTEXT]');
    const pinIdx = sys.indexOf('[PINNED ACCOUNT]');
    assert.ok(readIdx > 0 && readIdx < connIdx && connIdx < pinIdx, 'volatile context must come after static schemas');

    const msgs: AiChatMessage[] = [
      { role: 'system', content: sys },
      { role: 'user', content: 'read post #123632' },
      { role: 'assistant', content: '{"type":"call_tool","tool":"msg.read","args":{"peer":"-1001234567890","ids":[123632]},"thought_summary":"read"}' },
      { role: 'user', content: `TOOL_RESULT (msg.read): ${compactJson}` },
    ];
    const breakdown = measurePromptBreakdown(msgs);
    assert.ok(
      breakdown.totalTokens <= 1800,
      `Expected Stage 2 (${domain}) total <= 1800 est. tokens, got ${breakdown.totalTokens} (sys=${breakdown.systemTokens}, tool=${breakdown.toolResultTokens}, user=${breakdown.userTokens})`
    );
  }
});

test('Rolling pruning keeps latest 2 full TOOL_RESULT payloads and collapses older ones to 1-line summaries', () => {
  const messages: AiChatMessage[] = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'scan posts' },
    { role: 'assistant', content: '{"type":"call_tool","tool":"msg.read","args":{"ids":[123632]}}' },
    { role: 'user', content: 'TOOL_RESULT (msg.read): {"id":123632,"type":"video","filename":"STAGE Academy 01.mp4","caption":"' + 'X'.repeat(120) + '"}' },
    { role: 'assistant', content: '{"type":"call_tool","tool":"msg.read","args":{"ids":[123633]}}' },
    { role: 'user', content: 'TOOL_RESULT (msg.read): {"id":123633,"type":"video","filename":"STAGE Academy 02.mp4"}' },
    { role: 'assistant', content: '{"type":"call_tool","tool":"msg.read","args":{"ids":[123634]}}' },
    { role: 'user', content: 'TOOL_RESULT (msg.read): {"id":123634,"type":"photo","filename":"STAGE Academy 03.jpg"}' },
  ];

  const pruned = pruneAgentHistory(messages, 4, 2);
  const oldTool = pruned.find((m) => m.role === 'user' && m.content.includes('123632'));
  assert.ok(oldTool);
  assert.match(oldTool.content, /^TOOL_RESULT \(msg\.read\): msg\.read\(#123632\) -> video "STAGE Academy 01\.mp4"$/);
  assert.ok(estimateTokensFromText(oldTool.content) <= 30);

  // Latest 2 stay intact
  assert.ok(pruned.some((m) => m.content.includes('"STAGE Academy 02.mp4"')));
  assert.ok(pruned.some((m) => m.content.includes('"STAGE Academy 03.jpg"')));
});

test('MAX_TOKENS_PER_TURN = 15,000 stops runaway loops cleanly with partial findings and safe recovery menu', async () => {
  assert.equal(SOFT_TOKENS_WARNING_PER_TURN, 10_000);
  assert.equal(MAX_TOKENS_PER_TURN, 15_000);

  const mem = createSessionMemory();
  let s2Calls = 0;
  let sawSoftWarning = false;

  const res = await runTwoStageAgentLoop({
    userRequest: 'inspect posts repeatedly',
    config: FAKE_CONFIG,
    sessionMemory: mem,
    checkPrerequisites: () => null,
    onThought: (summary, tool) => {
      if (tool === 'budget' && /Approaching per-turn token budget/i.test(summary)) {
        sawSoftWarning = true;
      }
    },
    runReadTool: async (_name, args) => ({
      id: Array.isArray(args.ids) ? args.ids[0] : 1,
      type: 'video',
      title: 'Lesson clip',
    }),
    askUser: async () => null,
    confirmPlan: async () => 'cancel',
    callAiStage1: async () =>
      makeResp('{"domains":["msg"],"handoff":null,"direct_reply":null}', {
        inputTokens: 500,
        cachedTokens: 0,
        outputTokens: 30,
        thoughtTokens: 0,
        totalTokens: 530,
        calls: 1,
      }),
    callAiStage2: async () => {
      s2Calls++;
      return makeResp(
        JSON.stringify({
          type: 'call_tool',
          tool: 'msg.read',
          args: { peer: '-1001234', ids: [100 + s2Calls] },
          thought_summary: 'reading',
        }),
        {
          inputTokens: 9_800,
          cachedTokens: 0,
          outputTokens: 100,
          thoughtTokens: 50,
          totalTokens: 9_950,
          calls: 1,
        }
      );
    },
  });

  assert.equal(res.status, 'max_turns');
  assert.equal(sawSoftWarning, true, 'should emit soft warning after crossing 10,000 tok');
  assert.match(res.reason || '', /15,000 tok/);
  assert.ok(res.partialSummary && res.partialSummary.length > 0, 'should preserve partial findings');
  assert.equal(s2Calls, 2, 'should hard-stop right after crossing 15,000 tok');
  assert.equal(isCallLimitError({ status: res.status, reason: res.reason }), true);
  assert.equal(buildErrorRecoveryOptions({ status: res.status, reason: res.reason }).options.includes('Switch to Auto mode'), false);
});

test('MAX_LLM_CALLS_PER_TURN = 6 holds strictly across failover', async () => {
  assert.equal(MAX_LLM_CALLS_PER_TURN, 6);
  let stage2Calls = 0;

  const res = await runTwoStageAgentLoop({
    userRequest: 'list channels with extra check',
    config: FAKE_CONFIG,
    checkPrerequisites: () => null,
    runReadTool: async () => ({ channels: [] }),
    askUser: async () => null,
    confirmPlan: async () => 'cancel',
    callAiStage1: async () =>
      makeResp('{"domains":["channel"],"handoff":null,"direct_reply":null}', {
        inputTokens: 400,
        outputTokens: 20,
        thoughtTokens: 0,
        totalTokens: 420,
        calls: 1,
      }),
    callAiStage2: async () => {
      stage2Calls++;
      return makeResp(
        JSON.stringify({
          type: 'call_tool',
          tool: 'channel.list',
          args: { query: `unique_${stage2Calls}` },
          thought_summary: 'check',
        }),
        {
          inputTokens: 500,
          outputTokens: 30,
          thoughtTokens: 0,
          totalTokens: 530,
          calls: 1,
        },
        {
          model: 'gemma-4-26b-a4b-it',
          failoverFrom: ['gemini-3.5-flash-lite'],
        }
      );
    },
  });

  assert.equal(res.status, 'max_turns');
  assert.equal(stage2Calls, 5, '1 stage1 + 5 stage2 = 6 total LLM calls');
});

test('/tokens is registered in APP_CONTROLS and prints in/cached/think/out/calls at 0 tok local', async () => {
  assert.ok(APP_CONTROLS.some((c) => c.id === 'tokens'));
  assert.equal(getAppControlById('tokens')?.slashCommand, '/tokens');
  assert.equal(getAppControlBySlash('/tokens')?.id, 'tokens');
  assert.equal(matchDirectAppControlIntent('show token usage')?.id, 'tokens');

  const mem = createSessionMemory();
  mem.recordTokenTurn({
    inTokens: 1_180,
    cachedTokens: 0,
    thinkTokens: 60,
    outTokens: 180,
    totalTokens: 1_420,
    retriedTokens: 0,
    calls: 2,
  });
  const noRetryReport = mem.formatTokensReport();
  assert.match(
    noRetryReport,
    /Last turn: 1,420 tok \(in: 1,180 · cached: 0 · think: 60 · out: 180 · calls: 2\)/
  );
  assert.equal(noRetryReport.includes('retried'), false);

  mem.recordTokenTurn({
    inTokens: 1_180,
    cachedTokens: 400,
    thinkTokens: 60,
    outTokens: 180,
    totalTokens: 1_420,
    retriedTokens: 300,
    calls: 2,
  });
  const retryReport = mem.formatTokensReport();
  assert.match(
    retryReport,
    /Last turn: 1,420 tok \(in: 1,180 · cached: 400 · think: 60 · out: 180 · calls: 2\) \(\+300 retried\)/
  );

  // Verify executing "show token usage" hits 0 tok · local
  let aiCalls = 0;
  const res = await runTwoStageAgentLoop({
    userRequest: 'show token usage',
    config: FAKE_CONFIG,
    sessionMemory: mem,
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => false,
    callAiStage1: async () => {
      aiCalls++;
      throw new Error('Must not call Gemini for /tokens');
    },
    onAppControl: async (id) => ({
      ok: true,
      controlId: id,
      message: mem.formatTokensReport(),
    }),
  });
  assert.equal(aiCalls, 0);
  assert.equal(res.localFastPath, true);
  assert.match(res.directReply || '', /in: 1,180 · cached: 400 · think: 60 · out: 180 · calls: 2/);
});

test('Status footer fits cleanly within columns - 1 with no clipped closing parenthesis across widths 48..120', () => {
  assert.equal(formatCompactTokenCount(4142), '~4142 tok');
  assert.equal(formatCompactTokenCount(141_146), '~141.1k tok');

  const theme = createChatTheme({ color: true, unicode: true, isTty: true });
  for (const cols of [48, 64, 80, 100, 120]) {
    const line = renderStatusStripLine(
      {
        executionMode: 'turbo',
        modelMode: 'auto',
        modelId: 'gemini-3.5-flash-lite',
        sessionTokens: 141_146,
        localSavedCount: 1,
      },
      cols,
      theme
    );
    const plain = stripAnsiText(line);
    assert.ok(
      visibleLength(line) <= cols - 1,
      `Footer overflow at cols=${cols}: len=${visibleLength(line)} "${plain}"`
    );
    assert.ok(plain.includes('~141.1k tok'), `Missing compact token count at cols=${cols}: "${plain}"`);
    assert.equal(
      plain.includes('(1') && !plain.includes(')'),
      false,
      `Closing parenthesis clipped at cols=${cols}: "${plain}"`
    );
    if (cols >= 64) {
      assert.ok(plain.includes('(1 local)'), `Expected intact (1 local) at cols=${cols}: "${plain}"`);
    }
  }
});

test('Custom ask_user answers are echoed as normal user turn lines via chatUi.onUserMessage', () => {
  const doSrc = fs.readFileSync(path.join(process.cwd(), 'src/commands/agent/do.ts'), 'utf8');
  assert.match(
    doSrc,
    /if\s*\(\s*picked\.type\s*===\s*'custom'\s*&&\s*picked\.value\.trim\(\)\s*\)\s*\{\s*chatUi\.onUserMessage\(picked\.value\);\s*\}/
  );
});
