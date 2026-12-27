import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import test from 'node:test';
import { getActionByName } from '../src/core/action_registry.ts';
import { MAX_LLM_CALLS_PER_TURN, runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import {
  MAX_STAGE1_COMPOUND_DOMAINS,
  MAX_STAGE1_DOMAINS,
  buildStage1SystemPrompt,
  buildStage2SystemPrompt,
  extractAccountSelectorFromPrompt,
  isAccountDeclutterIntent,
  isCompoundMultiDomainPrompt,
  parseStage1RouteOutput,
} from '../src/core/agent_router.ts';
import {
  getAttemptTimeoutMs,
  isHeavyReasoningModel,
  type AiChatResponse,
  type ResolvedAiConfig,
} from '../src/core/ai_client.ts';

const FAKE_CONFIG: ResolvedAiConfig = {
  configured: true,
  sttConfigured: false,
  modelMode: 'auto',
  fallback: null,
  chat: {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    apiKey: 'AIzaTestKeyForUnitTestsOnly00000000000',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
  stt: {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    apiKey: 'AIzaTestKeyForUnitTestsOnly00000000000',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
  sources: {
    provider: 'defaults',
    apiKey: 'env',
    model: 'defaults',
  },
};

function makeResp(text: string): AiChatResponse {
  return {
    text,
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    usedFallback: false,
    usage: {
      inputTokens: 400,
      cachedTokens: 0,
      outputTokens: 60,
      thoughtTokens: 0,
      totalTokens: 460,
      calls: 1,
    },
  };
}

test('T10 & T3: audit_dialogs fast-path ignores permission/specific-channel lookups and extracts prompt account', async () => {
  // T10 must NOT be hijacked into chat.audit_dialogs
  assert.equal(
    isAccountDeclutterIntent(
      'Check permissions and unread status for the channel with title 𝐑𝐢𝐘𝐀𝐒𝐌𝐌.𝐒𝐇𝐎𝐏'
    ),
    false
  );
  assert.equal(isAccountDeclutterIntent('Check unread status for @somechannel'), false);
  assert.equal(isAccountDeclutterIntent('What are my permissions in -100123456789?'), false);

  // T3 MUST trigger audit_dialogs AND extract "Account 4"
  const t3Prompt =
    'help me find out the channels that just keep posting posts and they are quite messy and clean up Account 4';
  assert.equal(isAccountDeclutterIntent(t3Prompt), true);
  assert.equal(extractAccountSelectorFromPrompt(t3Prompt), 'Account 4');

  // Known account matching works for @handles and names
  assert.equal(
    extractAccountSelectorFromPrompt('clean up my messy channels on latens0x', [
      { first_name: 'Alice', username: 'latens0x', phone: '+15551234567' },
    ]),
    '@latens0x'
  );

  let seenAuditArgs: Record<string, unknown> | null = null;
  const res = await runTwoStageAgentLoop({
    userRequest: t3Prompt,
    config: FAKE_CONFIG,
    nonInteractive: true,
    checkPrerequisites: () => null,
    runReadTool: async (name, args) => {
      assert.equal(name, 'chat.audit_dialogs');
      seenAuditArgs = args;
      return { totalScanned: 3, unmutedNoisyCount: 1, summaryLines: ['1. Noisy News'] };
    },
    askUser: async () => null,
    confirmPlan: async () => 'cancel',
    callAiStage1: async () => {
      throw new Error('should use zero-token audit_dialogs fast path');
    },
  });

  assert.equal(res.status, 'needs_input');
  assert.equal(res.localFastPath, true);
  assert.equal(seenAuditArgs?.['account'], 'Account 4');
});

test('T4: Stage-2 prompt and chat.resolve explicitly warn metadata-only vs msg.search/msg.read', () => {
  const s2 = buildStage2SystemPrompt(['chat', 'msg']);
  assert.match(s2, /chat\.resolve ONLY returns peer metadata/i);
  assert.match(s2, /msg\.search or msg\.read/i);
  const resolveDef = getActionByName('chat.resolve')!;
  assert.match(resolveDef.summary, /metadata ONLY/i);
});

test('T13, T16 & T12: --account propagation, broadcast -g omission with --to, and reversed download range validation', () => {
  const cleanMy = getActionByName('clean.my_messages')!;
  const cleanMyVal = cleanMy.validate({ chat: 'me', limit: 50, account: 'Account 4' });
  assert.equal(cleanMyVal.ok, true);
  if (cleanMyVal.ok) {
    assert.match(cleanMy.buildCommand(cleanMyVal.params), /--account "Account 4"/);
  }

  const cleanDel = getActionByName('clean.deleted_accounts')!;
  const cleanDelVal = cleanDel.validate({ account: 'Account 4' });
  assert.equal(cleanDelVal.ok, true);
  if (cleanDelVal.ok) {
    assert.match(cleanDel.buildCommand(cleanDelVal.params), /--account "Account 4"/);
  }

  const bcast = getActionByName('broadcast.run')!;
  const bcastVal = bcast.validate({
    group: 'Nice Optician',
    to: '6734585153',
    message: 'Hello ${PATH}',
    account: 'Account 4',
  });
  assert.equal(bcastVal.ok, true);
  if (bcastVal.ok) {
    const cmd = bcast.buildCommand(bcastVal.params);
    assert.match(cmd, /--account "Account 4"/);
    assert.match(cmd, /--to 6734585153/);
    assert.equal(/\s-g\s/.test(cmd), false, `must not emit -g when --to is used: ${cmd}`);
  }

  const dl = getActionByName('download.range')!;
  const rev = dl.validate({ channel: 'QA_Src', from: '4', to: '2', dir: './out' });
  assert.equal(rev.ok, false);
  if (!rev.ok) {
    assert.match(rev.error, /--from \(4\) must be <= --to \(2\)/);
  }
  const overThreads = dl.validate({ channel: 'QA_Src', from: '2', to: '4', threads: 16 });
  assert.equal(overThreads.ok, false);

  const s2 = buildStage2SystemPrompt(['download', 'broadcast']);
  assert.match(s2, /--from <= --to/);
  assert.match(s2, /--threads <1-8>/);
});

test('T15, T18 & T8: ai domain auto-included for audio/transcript, multi-domain partial synthesis, and gemma-4 timeout', async () => {
  assert.equal(MAX_STAGE1_DOMAINS, 3);
  assert.equal(MAX_STAGE1_COMPOUND_DOMAINS, 6);
  assert.equal(
    isCompoundMultiDomainPrompt(
      'check channels, unread inbox, backups, rebrand rules, groups, and schedules'
    ),
    true
  );
  const parsed = parseStage1RouteOutput(
    '{"domains":["channel","inbox","backup","rebrand","schedule","group","ai"],"handoff":null,"direct_reply":null}',
    { maxDomains: MAX_STAGE1_COMPOUND_DOMAINS }
  );
  assert.equal(parsed.domains.length, 6);

  const s1 = buildStage1SystemPrompt();
  assert.match(s1, /Spoken\/audio\/voice\/transcript/i);

  // T15: Stage-1 returns only ["download", "msg"], loop must auto-add "ai" for spoken/audio prompts
  let sawAiAskSchema = false;
  await runTwoStageAgentLoop({
    userRequest: 'find what secret number someone spoke in an audio file inside QA_Live_Src',
    config: FAKE_CONFIG,
    checkPrerequisites: () => null,
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => 'cancel',
    callAiStage1: async () =>
      makeResp('{"domains":["download","msg"],"handoff":null,"direct_reply":null}'),
    callAiStage2: async (msgs) => {
      sawAiAskSchema = msgs[0].content.includes('ai.ask');
      return makeResp('{"type":"direct_reply","message":"Checked index."}');
    },
  });
  assert.equal(sawAiAskSchema, true, 'must include ai domain tools for audio/spoken queries');

  // T18: Multi-domain prompt hitting MAX_LLM_CALLS_PER_TURN returns partial direct_reply instead of crashing
  let s2Calls = 0;
  const multiRes = await runTwoStageAgentLoop({
    userRequest: 'check channels, unread inbox, and schedule list',
    config: FAKE_CONFIG,
    checkPrerequisites: () => null,
    runReadTool: async (name) => ({ tool: name, ok: true }),
    askUser: async () => null,
    confirmPlan: async () => 'cancel',
    callAiStage1: async () =>
      makeResp('{"domains":["channel","inbox","schedule"],"handoff":null,"direct_reply":null}'),
    callAiStage2: async () => {
      s2Calls++;
      const tools = ['channel.list', 'inbox.unread', 'schedule.list', 'account.list', 'channel.permissions'];
      const tool = tools[(s2Calls - 1) % tools.length];
      return makeResp(
        JSON.stringify({
          type: 'call_tool',
          tool,
          args: {},
          thought_summary: `checking ${tool}`,
        })
      );
    },
  });
  assert.equal(s2Calls, MAX_LLM_CALLS_PER_TURN - 1);
  assert.equal(multiRes.status, 'direct_reply');
  assert.match(multiRes.directReply || '', /Partial findings gathered so far/i);
  assert.match(multiRes.directReply || '', /Remaining steps were skipped/i);

  // T8: gemma-4 and gemini-4 get extended >=25s timeout on stage2; flash-lite stays 15s
  assert.equal(isHeavyReasoningModel('gemma-4-26b-a4b-it'), true);
  assert.equal(isHeavyReasoningModel('gemma-4-31b-it'), true);
  assert.equal(isHeavyReasoningModel('gemini-4-hydrogen'), true);
  assert.ok(getAttemptTimeoutMs('stage2', true, undefined, 'gemma-4-26b-a4b-it') >= 25_000);
  assert.ok(getAttemptTimeoutMs('stage2', true, undefined, 'gemma-4-31b-it') >= 25_000);
  assert.ok(getAttemptTimeoutMs('stage2', true, undefined, 'gemini-4-hydrogen') >= 25_000);
  assert.equal(getAttemptTimeoutMs('stage2', true, undefined, 'gemini-3.5-flash-lite'), 15_000);
});

test('R3_live_watch_v17: watch start reuses warm pool/cached roles and emits mirrored/error NDJSON events', () => {
  const watchSrc = fs.readFileSync(path.join(process.cwd(), 'src/commands/watch/start.ts'), 'utf8');
  const engineSrc = fs.readFileSync(path.join(process.cwd(), 'server/backupEngine.ts'), 'utf8');
  assert.match(watchSrc, /discoverRolesForPair\(sourceRecord,\s*destRecord,\s*pool\)/);
  assert.match(watchSrc, /sharedPool:\s*pool/);
  assert.match(watchSrc, /prediscoveredRoles:\s*cachedRoles/);
  assert.match(watchSrc, /event:\s*'error'/);
  assert.match(watchSrc, /event:\s*'mirrored'/);
  assert.match(engineSrc, /fetchSmallRangeMessages/);
  assert.match(engineSrc, /if \(!params\.sharedPool\)/);
});
