import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getActionByName } from '../src/core/action_registry.ts';
import { runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import { buildStage1SystemPrompt, buildStage2SystemPrompt } from '../src/core/agent_router.ts';
import { classifyGeminiFailure, type ResolvedAiConfig } from '../src/core/ai_client.ts';
import { cleanupOldWindowsBinaries } from '../src/core/self_install.ts';
import { summarizeMessage } from '../src/core/tg_primitives.ts';
import { installPreparedBinaryAtomically } from '../src/core/updater.ts';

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

function makeAiResp(text: string, inputTokens = 100, outputTokens = 20) {
  return {
    text,
    model: 'gemini-3.5-flash-lite',
    provider: 'gemini' as const,
    usedFallback: false,
    usage: {
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
    },
  };
}

test('installPreparedBinaryAtomically ignores EFAULT when removing stale Windows .old binary', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-v1019-upd-'));
  const origRmSync = fs.rmSync;
  try {
    const exePath = path.join(tmpDir, 'mirrorgram.exe');
    const oldPath = `${exePath}.old`;
    const newPath = path.join(tmpDir, 'mirrorgram.exe.new');
    fs.writeFileSync(exePath, 'CURRENT_V1017');
    fs.writeFileSync(oldPath, 'STALE_V1016');
    fs.writeFileSync(newPath, 'NEW_V1019');

    // Simulate Windows EFAULT removing mirrorgram.exe.old
    (fs as unknown as { rmSync: typeof fs.rmSync }).rmSync = ((target: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(target) === oldPath) {
        const err = new Error(`EFAULT: bad address in system call argument, rm '${oldPath}'`) as NodeJS.ErrnoException;
        err.code = 'EFAULT';
        throw err;
      }
      return origRmSync(target, opts);
    }) as typeof fs.rmSync;

    installPreparedBinaryAtomically(exePath, newPath, 'win32');

    assert.equal(fs.readFileSync(exePath, 'utf8'), 'NEW_V1019');
    const entries = fs.readdirSync(tmpDir);
    assert.ok(
      entries.some((e) => /^mirrorgram\.exe\.old\.\d+$/.test(e)),
      `Expected fallback timestamped .old backup in ${JSON.stringify(entries)}`
    );
  } finally {
    (fs as unknown as { rmSync: typeof fs.rmSync }).rmSync = origRmSync;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('cleanupOldWindowsBinaries removes both .exe.old and timestamped .exe.old.<ts> files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-v1019-clean-'));
  try {
    const exePath = path.join(tmpDir, 'mirrorgram.exe');
    const oldPlain = path.join(tmpDir, 'mirrorgram.exe.old');
    const oldTs = path.join(tmpDir, 'mirrorgram.exe.old.1735290000000');
    const keep = path.join(tmpDir, 'mirrorgram.exe.bak');
    fs.writeFileSync(exePath, 'BIN');
    fs.writeFileSync(oldPlain, 'OLD1');
    fs.writeFileSync(oldTs, 'OLD2');
    fs.writeFileSync(keep, 'KEEP');

    const removed = cleanupOldWindowsBinaries(exePath);
    assert.equal(removed.length, 2);
    assert.equal(fs.existsSync(oldPlain), false);
    assert.equal(fs.existsSync(oldTs), false);
    assert.equal(fs.existsSync(keep), true);
    assert.equal(fs.existsSync(exePath), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('classifyGeminiFailure keeps transient RPM free_tier_requests 429 as cooldown, not paid_only', () => {
  const nowMs = Date.now();
  const rpmDetail =
    'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 15, quotaValue: "15". For more information on this error, check your plan and billing details.';
  const rpmClass = classifyGeminiFailure(429, rpmDetail, { nowMs });
  assert.equal(rpmClass.kind, 'rate_limit_burst');
  assert.equal(rpmClass.healthStatus, 'cooldown');

  const rpdDetail =
    'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests_per_day, limit: 1500, quotaValue: "1500". Check billing details.';
  const rpdClass = classifyGeminiFailure(429, rpdDetail, { nowMs });
  assert.equal(rpdClass.kind, 'rate_limit_daily');
  assert.equal(rpdClass.healthStatus, 'cooldown');

  const zeroDetail = 'limit: 0 on free tier, please enable billing';
  const zeroClass = classifyGeminiFailure(429, zeroDetail, { nowMs });
  assert.equal(zeroClass.kind, 'rate_limit_paid');
  assert.equal(zeroClass.healthStatus, 'paid_only');

  const zeroJsonDetail = '{"error":{"details":[{"violations":[{"quotaValue":"0"}]}]}}';
  const zeroJsonClass = classifyGeminiFailure(429, zeroJsonDetail, { nowMs });
  assert.equal(zeroJsonClass.kind, 'rate_limit_paid');
  assert.equal(zeroJsonClass.healthStatus, 'paid_only');
});

test('runTwoStageAgentLoop preserves partialSummary when Stage 2 fails after read tools succeeded', async () => {
  let stage2Call = 0;
  const result = await runTwoStageAgentLoop({
    userRequest: 'Resolve Saved Messages and check the latest post',
    config: TEST_AI_CONFIG,
    nonInteractive: true,
    dryRun: true,
    connectedContext: '',
    callAiStage1: async () =>
      makeAiResp(JSON.stringify({ domains: ['msg'], handoff: null, direct_reply: null })),
    callAiStage2: async () => {
      stage2Call++;
      if (stage2Call === 1) {
        return makeAiResp(
          JSON.stringify({
            type: 'call_tool',
            tool: 'chat.resolve',
            args: { query: 'me' },
            thought_summary: 'Resolving Saved Messages',
          }),
          200,
          30
        );
      }
      throw new Error('All 4 tried Gemini model(s) failed: rate limited (429)');
    },
    runReadTool: async () => ({ peer: 'me', title: 'Saved Messages', type: 'me' }),
    askUser: async () => null,
    confirmPlan: async () => 'cancel',
  });

  assert.equal(result.status, 'error');
  assert.ok(result.partialSummary, 'Expected partialSummary to be preserved on mid-turn AI error');
  assert.match(result.partialSummary!, /chat\.resolve/);
  assert.match(result.partialSummary!, /Saved Messages/);
});

test('ai.transcribe is read-only and destructive summaries clarify AI mode vs standalone CLI --yes', () => {
  const transcribe = getActionByName('ai.transcribe');
  assert.ok(transcribe);
  assert.equal(transcribe!.riskTier, 'read');

  for (const name of ['clean.my_messages', 'clean.service', 'clean.deleted_accounts', 'broadcast.run']) {
    const action = getActionByName(name);
    assert.ok(action, `Missing action ${name}`);
    assert.match(action!.summary, /ignores -y in AI mode/i);
    assert.match(action!.summary, /standalone CLI --yes executes/i);
  }

  const backup = getActionByName('backup.run');
  assert.ok(backup);
  assert.match(backup!.summary, /not a bot/i);
});

test('clean + specific phrase/typo prompt auto-includes msg domain and Stage-2 prompt documents rules', async () => {
  let capturedStage2System = '';
  const result = await runTwoStageAgentLoop({
    userRequest: 'delete my embarrassing QA_DOES_NOT_EXIST_9999 typos in Saved Messages if there are none tell me',
    config: TEST_AI_CONFIG,
    nonInteractive: true,
    dryRun: true,
    connectedContext: '',
    callAiStage1: async () =>
      makeAiResp(JSON.stringify({ domains: ['clean'], handoff: null, direct_reply: null })),
    callAiStage2: async (messages) => {
      capturedStage2System = messages[0]?.content || '';
      return makeAiResp(
        JSON.stringify({
          type: 'direct_reply',
          message: 'Checked.',
        }),
        100,
        10
      );
    },
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => 'cancel',
  });

  assert.equal(result.status, 'direct_reply');
  assert.ok(result.domains.includes('clean'));
  assert.ok(result.domains.includes('msg'), `Expected msg domain in ${JSON.stringify(result.domains)}`);
  assert.match(capturedStage2System, /msg\.search/);

  const stage1Prompt = buildStage1SystemPrompt();
  assert.match(stage1Prompt, /clean \(\+msg for specific text\/phrases\/typos\)/i);

  const stage2Prompt = buildStage2SystemPrompt(['clean', 'msg']);
  assert.match(stage2Prompt, /never put chat\.resolve inside confirm_plan/i);
  assert.match(stage2Prompt, /standalone CLI --yes executes deletion/i);
  assert.match(stage2Prompt, /text\/phrase\/typo\/message was or was not found/i);
});

test('summarizeMessage preserves YYYY-MM-DD date and adds full ISO timestamp', () => {
  const epoch = Math.floor(Date.parse('2026-12-27T04:05:06Z') / 1000);
  const summary = summarizeMessage({ id: 42, date: epoch, message: 'hello world' });
  assert.equal(summary.id, 42);
  assert.equal(summary.date, '2026-12-27');
  assert.equal(summary.timestamp, '2026-12-27T04:05:06.000Z');

  const emptySummary = summarizeMessage({ id: 43, date: epoch, className: 'MessageEmpty' });
  assert.equal(emptySummary.date, '2026-12-27');
  assert.equal(emptySummary.timestamp, '2026-12-27T04:05:06.000Z');
});
