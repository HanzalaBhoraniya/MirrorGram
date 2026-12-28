import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildGhostSuggestionFromFacts,
  formatExecutedPlanOutputs,
} from '../src/commands/agent/do.ts';
import { getActionByName } from '../src/core/action_registry.ts';
import {
  applyPinnedAccountToArgs,
  buildCanonicalToolCallKey,
  hasAmbiguousSaveRequest,
  runTwoStageAgentLoop,
  type CachedReadToolResult,
} from '../src/core/agent_loop.ts';
import { parseStage2DecisionText } from '../src/core/agent_router.ts';
import { createSessionMemory } from '../src/core/agent_session.ts';
import type { ResolvedAiConfig } from '../src/core/ai_client.ts';
import { resolveCanonicalAccountIdentifier } from '../src/core/broadcaster.ts';
import type { AccountRecord } from '../server/db.ts';
import { findSequenceBoundary } from '../src/core/tg_primitives.ts';

function makeMockAiConfig(): ResolvedAiConfig {
  return {
    provider: 'gemini',
    modelMode: 'manual',
    chat: {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      apiKey: 'test-key-not-real',
      baseUrl: 'https://generativelanguage.googleapis.com',
    },
    embedding: {
      provider: 'gemini',
      model: 'text-embedding-004',
      apiKey: 'test-key-not-real',
      baseUrl: 'https://generativelanguage.googleapis.com',
    },
    transcription: {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      apiKey: 'test-key-not-real',
      baseUrl: 'https://generativelanguage.googleapis.com',
    },
    apiKeySource: 'env',
    configPath: null,
  } as unknown as ResolvedAiConfig;
}

function makeCourseMessages() {
  const mkDoc = (id: number, name: string, size: number, dateSec: number) => ({
    id,
    date: dateSec,
    message: name,
    media: {
      className: 'MessageMediaDocument',
      document: {
        mimeType: 'video/mp4',
        size,
        attributes: [{ className: 'DocumentAttributeFilename', fileName: name }],
      },
    },
  });
  return [
    mkDoc(2, '01. Welcome.mp4', 2 * 1024 * 1024, 1_700_000_010),
    mkDoc(3, '02. Setup.mp4', 3 * 1024 * 1024, 1_700_000_020),
    mkDoc(4, '03. Core.mp4', 2 * 1024 * 1024, 1_700_000_030),
    mkDoc(5, '04. Practice.mp4', 2 * 1024 * 1024, 1_700_000_040),
    mkDoc(6, '05. Review.mp4', 1 * 1024 * 1024, 1_700_000_050),
    mkDoc(7, '06. Wrap.mp4', 700 * 1024, 1_700_000_060),
    {
      id: 8,
      date: 1_700_000_070,
      message: 'DONE',
      media: undefined,
    },
  ];
}

test('v1.0.27 #1: Turbo mode reports boundary findings and asks how/where instead of inventing D:\\Demo_Course_Vault', async () => {
  const prompt =
    'Scan "Demo Course Vault" from post #2 – find where the course ends, its total size, and help me save it.';
  assert.equal(hasAmbiguousSaveRequest(prompt), true);
  assert.equal(
    hasAmbiguousSaveRequest('Scan "Demo Course Vault" from post #2 and download it locally to D:\\Courses'),
    false
  );

  const boundary = findSequenceBoundary(makeCourseMessages(), {
    peer: '-1005694297267',
    title: 'Demo Course Vault',
    startId: 2,
  });
  assert.equal(boundary.start_id, 2);
  assert.equal(boundary.end_id, 7);
  assert.equal(boundary.boundaryReason, 'done_marker');
  assert.equal(boundary.boundaryId, 8);
  assert.equal(boundary.countsByType.video, 6);
  assert.ok(BigInt(boundary.totalSizeBytes) > 0n);
  assert.ok(boundary.totalSizeBinary.includes('MiB'));
  assert.ok(boundary.totalSizeDecimal.includes('MB'));

  const sessionMemory = createSessionMemory();
  const readCalls: string[] = [];
  let stage2Idx = 0;
  const stage2Replies = [
    JSON.stringify({
      type: 'call_tool',
      tool: 'msg.find_boundary',
      args: { peer: 'Demo Course Vault', fromId: 2 },
      thought_summary: 'Find exact course end and size',
    }),
    // Even if Gemini tries to fabricate D:\Demo_Course_Vault and auto-execute in Turbo mode:
    JSON.stringify({
      type: 'confirm_plan',
      summary: 'Download Demo Course Vault to D:\\Demo_Course_Vault',
      steps: [
        {
          tool: 'fs.ensure_output_dir',
          args: { path: 'D:\\Demo_Course_Vault' },
          warnings: [],
        },
        {
          tool: 'download.range',
          args: {
            channel: '-1005694297267',
            from: '2',
            to: '7',
            dir: 'D:\\Demo_Course_Vault',
            preserve_names: true,
          },
          warnings: [],
        },
      ],
      notes: [],
    }),
  ];

  const result = await runTwoStageAgentLoop({
    userRequest: prompt,
    config: makeMockAiConfig(),
    executionMode: 'turbo',
    nonInteractive: true,
    sessionMemory,
    checkPrerequisites: () => null,
    callAiStage1: async () => ({
      text: JSON.stringify({ domains: ['msg', 'download', 'fs'], handoff: null, direct_reply: null }),
      model: 'gemini-2.5-flash',
      provider: 'gemini',
      usedFallback: false,
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    }),
    callAiStage2: async () => ({
      text: stage2Replies[stage2Idx++] ?? JSON.stringify({ type: 'direct_reply', message: 'Done.' }),
      model: 'gemini-2.5-flash',
      provider: 'gemini',
      usedFallback: false,
      usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
    }),
    runReadTool: async (toolName, args) => {
      readCalls.push(toolName);
      assert.equal(toolName, 'msg.find_boundary');
      assert.equal(args.fromId, 2);
      return boundary;
    },
    askUser: async () => null,
    confirmPlan: async () => {
      throw new Error('Turbo guardrail must ask_user before confirming fabricated download plan');
    },
  });

  assert.equal(readCalls.length, 1);
  assert.equal(result.status, 'needs_input');
  assert.ok(result.needsInput);
  assert.match(result.needsInput.question, /#2–#7/);
  assert.match(result.needsInput.question, /done_marker at #8/);
  assert.match(result.needsInput.question, /MiB/);
  assert.ok(result.needsInput.options.some((o) => /Download locally/i.test(o)));
  assert.ok(result.needsInput.options.some((o) => /Relay\/mirror/i.test(o)));
  assert.ok(result.needsInput.options.some((o) => /Both/i.test(o)));
  assert.ok(result.needsInput.options.some((o) => /HTML/i.test(o)));
});

test('v1.0.27 #2: download.range accepts accounts as string, string[], or singular account alias and rejects unsafe values', () => {
  const action = getActionByName('download.range');
  assert.ok(action);

  const singleStr = action.validate({ channel: 'Demo Course Vault', from: '2', to: '7', accounts: '@alice' });
  assert.equal(singleStr.ok, true);
  if (singleStr.ok) assert.equal(singleStr.params.accounts, '@alice');

  const csvStr = action.validate({ channel: 'Demo Course Vault', accounts: '@alice,@bob' });
  assert.equal(csvStr.ok, true);
  if (csvStr.ok) assert.equal(csvStr.params.accounts, '@alice,@bob');

  const allStr = action.validate({ channel: 'Demo Course Vault', accounts: 'all' });
  assert.equal(allStr.ok, true);
  if (allStr.ok) assert.equal(allStr.params.accounts, 'all');

  const arrSingle = action.validate({ channel: 'Demo Course Vault', accounts: ['@alice'] });
  assert.equal(arrSingle.ok, true);
  if (arrSingle.ok) assert.equal(arrSingle.params.accounts, '@alice');

  const arrMulti = action.validate({ channel: 'Demo Course Vault', accounts: ['@alice', '@bob'] });
  assert.equal(arrMulti.ok, true);
  if (arrMulti.ok) assert.equal(arrMulti.params.accounts, '@alice,@bob');

  const singularAlias = action.validate({ channel: 'Demo Course Vault', account: '@alice' });
  assert.equal(singularAlias.ok, true);
  if (singularAlias.ok) assert.equal(singularAlias.params.accounts, '@alice');

  // Invalid cases
  assert.equal(action.validate({ channel: 'Demo Course Vault', accounts: [] }).ok, false);
  assert.equal(action.validate({ channel: 'Demo Course Vault', accounts: [123] }).ok, false);
  assert.equal(action.validate({ channel: 'Demo Course Vault', accounts: ['@alice; rm -rf /'] }).ok, false);
  assert.equal(action.validate({ channel: 'Demo Course Vault', accounts: 42 }).ok, false);

  // Stage 2 error includes crisp schema hint
  assert.throws(
    () =>
      parseStage2DecisionText(
        JSON.stringify({
          type: 'confirm_plan',
          summary: 'Bad accounts type',
          steps: [{ tool: 'download.range', args: { channel: 'Demo', accounts: [] }, warnings: [] }],
          notes: [],
        }),
        { scopedNames: new Set(['download.range']) }
      ),
    /string or string\[\]/i
  );
});

test('v1.0.27 #3: msg.find_boundary normalizes start_id -> fromId and shares readCache across Retry and peer-alias drift', async () => {
  const findBoundary = getActionByName('msg.find_boundary');
  assert.ok(findBoundary);
  const v = findBoundary.validate({ peer: 'Demo Course Vault', start_id: 2 });
  assert.equal(v.ok, true);
  if (v.ok) {
    assert.equal(v.params.fromId, 2);
    assert.equal('start_id' in v.params, false);
  }

  const peerAliasMap = new Map<string, string>([['demo course vault', '-1005694297267']]);
  const keyTitleFromId = buildCanonicalToolCallKey(
    'msg.find_boundary',
    { peer: 'Demo Course Vault', fromId: 2 },
    peerAliasMap
  );
  const keyNumericStartId = buildCanonicalToolCallKey(
    'msg.find_boundary',
    { peer: '-1005694297267', start_id: 2 },
    peerAliasMap
  );
  assert.equal(keyTitleFromId, keyNumericStartId);

  // Simulate Retry reusing readCache + peerAliasMap without hitting Telegram again
  const readCache = new Map<string, CachedReadToolResult>();
  const sharedAliases = new Map<string, string>();
  let liveReadCalls = 0;
  const mockBoundary = findSequenceBoundary(makeCourseMessages(), {
    peer: '-1005694297267',
    title: 'Demo Course Vault',
    startId: 2,
  });

  // Attempt 1: runs live msg.find_boundary, then hits validation failure / error
  let a1 = 0;
  const firstRun = await runTwoStageAgentLoop({
    userRequest: 'Find where Demo Course Vault ends from post #2',
    config: makeMockAiConfig(),
    executionMode: 'ask',
    nonInteractive: true,
    readCache,
    peerAliasMap: sharedAliases,
    checkPrerequisites: () => null,
    callAiStage1: async () => ({
      text: JSON.stringify({ domains: ['msg'], handoff: null, direct_reply: null }),
      model: 'gemini-2.5-flash',
      provider: 'gemini',
      usedFallback: false,
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    }),
    callAiStage2: async () => {
      if (a1++ === 0) {
        return {
          text: JSON.stringify({
            type: 'call_tool',
            tool: 'msg.find_boundary',
            args: { peer: 'Demo Course Vault', fromId: 2 },
            thought_summary: 'scan',
          }),
          model: 'gemini-2.5-flash',
          provider: 'gemini',
          usedFallback: false,
          usage: { inputTokens: 200, outputTokens: 40, totalTokens: 240 },
        };
      }
      throw new Error('simulated downstream failure');
    },
    runReadTool: async () => {
      liveReadCalls++;
      return mockBoundary;
    },
    askUser: async () => null,
    confirmPlan: async () => false,
  });
  assert.equal(firstRun.status, 'error');
  assert.equal(liveReadCalls, 1);

  // Attempt 2 (Retry): LLM asks using numeric ID + start_id alias -> must HIT readCache (0 new Telegram calls)
  let a2 = 0;
  const retryRun = await runTwoStageAgentLoop({
    userRequest: 'Find where Demo Course Vault ends from post #2',
    config: makeMockAiConfig(),
    executionMode: 'ask',
    nonInteractive: true,
    readCache,
    peerAliasMap: sharedAliases,
    initialTokens: firstRun.usage?.totalTokens ?? 0,
    checkPrerequisites: () => null,
    callAiStage1: async () => ({
      text: JSON.stringify({ domains: ['msg'], handoff: null, direct_reply: null }),
      model: 'gemini-2.5-flash',
      provider: 'gemini',
      usedFallback: false,
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
    }),
    callAiStage2: async () => {
      if (a2++ === 0) {
        return {
          text: JSON.stringify({
            type: 'call_tool',
            tool: 'msg.find_boundary',
            args: { peer: '-1005694297267', start_id: 2 },
            thought_summary: 'scan alias',
          }),
          model: 'gemini-2.5-flash',
          provider: 'gemini',
          usedFallback: false,
          usage: { inputTokens: 150, outputTokens: 30, totalTokens: 180 },
        };
      }
      return {
        text: JSON.stringify({ type: 'direct_reply', message: 'Ends at #7 (DONE at #8).' }),
        model: 'gemini-2.5-flash',
        provider: 'gemini',
        usedFallback: false,
        usage: { inputTokens: 150, outputTokens: 20, totalTokens: 170 },
      };
    },
    runReadTool: async () => {
      liveReadCalls++;
      return mockBoundary;
    },
    askUser: async () => null,
    confirmPlan: async () => false,
  });

  assert.equal(retryRun.status, 'direct_reply');
  assert.equal(liveReadCalls, 1);
  assert.equal(retryRun.usage?.totalTokens, (firstRun.usage?.totalTokens ?? 0) + 120 + 180 + 170);
});

test('v1.0.27 #4: canonical account helper & sessionFacts.activeAccount prevent repeated multi-account errors', () => {
  const acct = {
    phone: '+919876543210',
    username: 'hanzala_dev',
    first_name: 'Hanzala',
    last_name: 'Bhoraniya',
    telegram_user_id: '123456789',
  } as unknown as AccountRecord;
  assert.equal(resolveCanonicalAccountIdentifier(acct), '@hanzala_dev');

  const noHandle = {
    phone: '+919876543210',
    username: '',
    first_name: 'Hanzala',
    last_name: 'Bhoraniya',
  } as unknown as AccountRecord;
  assert.equal(resolveCanonicalAccountIdentifier(noHandle), '+919876543210');

  const mem = createSessionMemory();
  mem.updateFactsFromToolResult(
    'msg.find_boundary',
    { peer: 'Demo Course Vault', fromId: 2, account: '@hanzala_dev' },
    { peer: '-1005694297267', title: 'Demo Course Vault', start_id: 2, end_id: 7 }
  );
  assert.equal(mem.facts.activeAccount, '@hanzala_dev');

  const patched = applyPinnedAccountToArgs(
    'msg.find_boundary',
    { peer: '-1005694297267', fromId: 2 },
    undefined,
    'scan again',
    mem.facts.activeAccount
  );
  assert.equal(patched.changed, true);
  assert.equal(patched.args.account, '@hanzala_dev');
});

test('v1.0.27 #5: ghost suggestion preserves human channel title and suggests relay/HTML instead of raw ID or PDF', () => {
  const mem = createSessionMemory();
  mem.updateFactsFromToolResult(
    'msg.find_boundary',
    { peer: 'Demo Course Vault', fromId: 2 },
    { peer: '-1005694297267', title: 'Demo Course Vault', start_id: 2, end_id: 7 }
  );
  // Plan step uses raw numeric ID -1005694297267 — must NOT overwrite human title!
  mem.updateFactsFromPlan({
    type: 'confirm_plan',
    summary: 'Download Demo Course Vault',
    steps: [
      {
        tool: 'download.range',
        domain: 'download',
        riskTier: 'confirm',
        status: 'core',
        params: { channel: '-1005694297267', from: '2', to: '7', dir: 'D:\\Demo_Course_Vault' },
        equivalent_command: 'mirrorgram download -s -1005694297267 --from 2 --to 7',
        warnings: [],
      },
    ],
    notes: [],
  });

  assert.equal(mem.facts.lastChannel?.title, 'Demo Course Vault');
  const suggestion = buildGhostSuggestionFromFacts(mem.facts, mem);
  assert.ok(suggestion);
  assert.ok(suggestion.includes('Demo Course Vault'));
  assert.ok(!suggestion.includes('-1005694297267'));
  assert.match(suggestion, /relay/i);
  assert.doesNotMatch(suggestion, /as PDF/i);

  // Unknown raw ID with no title anywhere must not leak raw ID
  assert.equal(
    buildGhostSuggestionFromFacts({
      lastChannel: { id: '-1009998887776', title: '-1009998887776' },
      lastAction: 'download.range',
    }),
    null
  );
});

test('v1.0.27 #6: completion reply echoes boundary range, total size, destination path, and saved/failed counts', () => {
  const rendered = formatExecutedPlanOutputs(
    {
      summary: 'Download Demo Course Vault',
      steps: [
        {
          tool: 'download.range',
          params: { from: '2', to: '7', dir: 'D:\\Demo_Course_Vault' },
        },
      ],
    },
    {
      1: {
        ok: true,
        from: '2',
        to: '7',
        downloaded_count: 6,
        failed_count: 0,
        skipped_archive_count: 0,
        total_size_human: '10.68 MiB',
        outputPath: 'D:\\Demo_Course_Vault',
      },
    },
    [
      {
        decision: { type: 'call_tool', tool: 'msg.find_boundary' },
        toolResult: {
          start_id: 2,
          end_id: 7,
          boundaryReason: 'done_marker',
          boundaryId: 8,
        },
      },
    ]
  );

  assert.ok(rendered);
  assert.match(rendered, /#2–#7/);
  assert.match(rendered, /done_marker at #8/);
  assert.match(rendered, /Saved: 6/);
  assert.match(rendered, /Failed: 0/);
  assert.match(rendered, /10\.68 MiB/);
  assert.match(rendered, /D:\\Demo_Course_Vault/);
});
