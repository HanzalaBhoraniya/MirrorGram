import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerActiveSecretForRedaction } from '../server/paths.ts';
import type { AiChatMessage, AiChatResponse, ResolvedAiConfig } from '../src/core/ai_client.ts';
import {
  parseAgentDecisionText,
  runAgentErrorRecovery,
  runAgentLoop,
  sanitizeErrorForLlm,
  validateAgentDecision,
  type AgentReadOnlyTools,
  type AskUserDecision,
  type ConfirmPlanDecision,
} from '../src/core/agent_loop.ts';
import {
  buildDownloadPreflight,
  compactVideoSummary,
  normalizeRangeEndpoints,
  parseMessageEndpoint,
  type PreflightItem,
} from '../src/core/download_preflight.ts';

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

function makeFakeAiConfig(): ResolvedAiConfig {
  return {
    chat: {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIzaSyFakeTestKeyForUnitTests123456',
    },
    fallback: null,
    stt: {
      provider: 'groq',
      model: 'whisper-large-v3-turbo',
      baseUrl: 'https://api.groq.com/openai/v1',
      apiKey: '',
      localCmd: '',
    },
    configured: true,
    sttConfigured: false,
    sources: {
      provider: 'test',
      apiKey: 'test',
      sttProvider: 'default',
      sttKey: 'default',
    },
  };
}

function makeStubTools(overrides: Partial<AgentReadOnlyTools> = {}): AgentReadOnlyTools {
  return {
    list_channels: async () => ({ count: 0, channels: [] }),
    search_channel_videos: async () => ({ videos: [] }),
    inspect_range_preflight: async () => ({ ok: true }),
    inspect_folder: async () => ({ exists: true, writable: true, freeBytes: 10_000_000_000 }),
    list_saved_accounts: async () => ({ count: 1, accounts: [] }),
    ...overrides,
  };
}

test('parseMessageEndpoint & normalizeRangeEndpoints extract IDs from t.me URLs and detect reversed ranges', () => {
  assert.deepEqual(parseMessageEndpoint('42'), { id: 42, raw: '42' });
  assert.deepEqual(parseMessageEndpoint('#120'), { id: 120, raw: '#120' });

  const priv = parseMessageEndpoint('https://t.me/c/2149837102/88');
  assert.equal(priv.id, 88);
  assert.equal(priv.channelLocator, '-1002149837102');

  const pub = parseMessageEndpoint('https://t.me/CourseVault/15?single');
  assert.equal(pub.id, 15);
  assert.equal(pub.channelLocator, '@CourseVault');

  const pubPreview = parseMessageEndpoint('https://t.me/s/CourseVault/23');
  assert.equal(pubPreview.id, 23);
  assert.equal(pubPreview.channelLocator, '@CourseVault');

  assert.throws(() => parseMessageEndpoint('not-a-link'), /Invalid endpoint/i);

  const reversed = normalizeRangeEndpoints(
    'https://t.me/c/2149837102/50',
    'https://t.me/c/2149837102/12'
  );
  assert.equal(reversed.wasReversed, true);
  assert.equal(reversed.originalFrom, 50);
  assert.equal(reversed.originalTo, 12);
  assert.equal(reversed.startId, 12);
  assert.equal(reversed.endId, 50);

  const ordered = normalizeRangeEndpoints('12', '50');
  assert.equal(ordered.wasReversed, false);
  assert.equal(ordered.startId, 12);
  assert.equal(ordered.endId, 50);
});

test('buildDownloadPreflight counts videos vs non-videos, flags missing folder, reversed range, and low disk space', () => {
  const tmpDir = createTempDir('mirrorgram-preflight-');
  try {
    const missingFolder = path.join(tmpDir, 'new-lectures-dir');
    const items: PreflightItem[] = [
      {
        id: 10,
        type: 'video',
        sizeBytes: 300 * 1024 * 1024,
        dateEpochSec: 1700000000,
        filename: 'lecture_01.mp4',
        caption: 'Lecture 1 ' + 'x'.repeat(120),
        durationSec: 1850,
      },
      {
        id: 11,
        type: 'doc',
        sizeBytes: 5 * 1024 * 1024,
        dateEpochSec: 1700000100,
        filename: 'slides_01.pdf',
        caption: 'PDF slides',
      },
      {
        id: 12,
        type: 'photo',
        sizeBytes: 1 * 1024 * 1024,
        dateEpochSec: 1700000200,
        filename: 'board.jpg',
        caption: 'Whiteboard snapshot',
      },
      {
        id: 13,
        type: 'video',
        sizeBytes: 400 * 1024 * 1024,
        dateEpochSec: 1700000300,
        filename: 'lecture_02.mp4',
        caption: 'Lecture 2',
        durationSec: 2100,
      },
      {
        id: 99,
        type: 'video',
        sizeBytes: 900 * 1024 * 1024,
        dateEpochSec: 1700009000,
        filename: 'outside_range.mp4',
        caption: 'Should be excluded',
      },
    ];

    const compact = compactVideoSummary(items[0]);
    assert.ok(compact.captionPreview.length <= 80);
    assert.equal(compact.sizeMB, 300);

    const preflight = buildDownloadPreflight({
      channel: { id: '-100123456', title: 'Course Vault', accessible: true },
      fromId: 13,
      toId: 10,
      items,
      targetDir: missingFolder,
      freeBytesOverride: 500 * 1024 * 1024, // less than total ~706 MB
    });

    assert.equal(preflight.range.wasReversed, true);
    assert.equal(preflight.range.startId, 10);
    assert.equal(preflight.range.endId, 13);
    assert.equal(preflight.counts.total, 4);
    assert.equal(preflight.counts.videos, 2);
    assert.equal(preflight.counts.nonVideos, 2);
    assert.equal(preflight.counts.docs, 1);
    assert.equal(preflight.counts.photos, 1);
    assert.equal(preflight.folder.exists, false);
    assert.equal(preflight.lowDiskSpace, true);
    assert.ok(preflight.warnings.some((w) => /non-video/i.test(w)));
    assert.ok(preflight.warnings.some((w) => /does not exist/i.test(w)));
    assert.ok(preflight.warnings.some((w) => /Insufficient disk space/i.test(w)));
    assert.ok(preflight.warnings.some((w) => /greater than End/i.test(w)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('validateAgentDecision & parseAgentDecisionText reject malformed JSON and disallowed/shell tools', () => {
  assert.throws(() => parseAgentDecisionText('not json at all'), /invalid JSON/i);
  assert.throws(
    () =>
      validateAgentDecision({
        type: 'call_tool',
        tool: 'exec_shell',
        args: { cmd: 'rm -rf /' },
        thought_summary: 'bad',
      }),
    /disallowed or unknown tool/i
  );
  assert.throws(
    () =>
      validateAgentDecision({
        type: 'confirm_plan',
        summary: 'test',
        equivalent_command: 'mirrorgram download',
        action: 'arbitrary_exec',
        params: {},
        warnings: [],
      }),
    /invalid action/i
  );

  // Code-fenced valid JSON should still parse cleanly
  const ok = parseAgentDecisionText(
    '```json\n{"type":"ask_user","question":"Which channel?","options":["A","B"],"allow_custom":true}\n```'
  );
  assert.equal(ok.type, 'ask_user');
});

test('runAgentLoop handles (a) ambiguous channel -> ask_user, (b) mixed PDFs + reversed range -> ask_user, (c) confirm_plan dry-run, and max-turns cap', async () => {
  const cfg = makeFakeAiConfig();

  // Scenario (a) + (b) + (c): multi-turn inspection -> ask_user (ambiguous channel) -> inspect_range_preflight -> ask_user (mixed PDFs + reversed) -> confirm_plan (dry-run)
  const scriptedReplies: string[] = [
    JSON.stringify({
      type: 'call_tool',
      tool: 'list_channels',
      args: { query: 'Course' },
      thought_summary: 'Check matching channels',
    }),
    JSON.stringify({
      type: 'ask_user',
      question: 'Two channels match "Course". Which one did you mean?',
      options: ['Course Vault A', 'Course Vault B'],
      allow_custom: true,
    }),
    JSON.stringify({
      type: 'call_tool',
      tool: 'inspect_range_preflight',
      args: { channel: 'Course Vault A', from: 25, to: 10, dir: './videos' },
      thought_summary: 'Inspect requested range and disk space',
    }),
    JSON.stringify({
      type: 'ask_user',
      question: 'Range #25->#10 is reversed and contains 2 PDFs alongside 4 videos. Swap to #10-#25 and download videos only?',
      options: ['Swap and videos only', 'Swap and include PDFs'],
      allow_custom: false,
    }),
    JSON.stringify({
      type: 'confirm_plan',
      summary: 'Download 4 videos (#10-#25) from Course Vault A into ./videos',
      equivalent_command: 'mirrorgram download -s "Course Vault A" --from 10 --to 25 --dir "./videos" --types video',
      action: 'download_range',
      params: { channel: 'Course Vault A', from: 10, to: 25, dir: './videos', types: 'video' },
      warnings: ['Folder ./videos will be created'],
    }),
  ];

  let callIdx = 0;
  const askedQuestions: AskUserDecision[] = [];
  let confirmCalled = false;

  const tools = makeStubTools({
    list_channels: async () => ({
      count: 2,
      channels: [
        { id: '-1001', title: 'Course Vault A', role: 'source' },
        { id: '-1002', title: 'Course Vault B', role: 'source' },
      ],
    }),
    inspect_range_preflight: async () => ({
      range: { startId: 10, endId: 25, wasReversed: true },
      counts: { total: 6, videos: 4, nonVideos: 2, docs: 2 },
    }),
  });

  const userAnswers = ['Course Vault A', 'Swap and videos only'];
  const res = await runAgentLoop({
    userRequest: 'download videos from Course #25 to #10 into ./videos',
    config: cfg,
    tools,
    dryRun: true,
    maxTurns: 6,
    callAi: async (_msgs: AiChatMessage[]): Promise<AiChatResponse> => ({
      text: scriptedReplies[callIdx++] || JSON.stringify({ type: 'abort', reason: 'done' }),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usedFallback: false,
    }),
    askUser: async (q) => {
      askedQuestions.push(q);
      return userAnswers[askedQuestions.length - 1] ?? null;
    },
    confirmPlan: async (_plan: ConfirmPlanDecision) => {
      confirmCalled = true;
      return true;
    },
  });

  assert.equal(res.status, 'dry_run_plan');
  assert.equal(res.toolCallsMade, 2);
  assert.equal(askedQuestions.length, 2);
  assert.equal(confirmCalled, false, 'dry-run must return plan without prompting to execute');
  assert.equal(res.plan?.action, 'download_range');
  assert.equal(res.plan?.params.from, 10);
  assert.equal(res.plan?.params.to, 25);

  // Max-turns cap check
  const loopForever = await runAgentLoop({
    userRequest: 'keep asking forever',
    config: cfg,
    tools,
    maxTurns: 2,
    callAi: async (): Promise<AiChatResponse> => ({
      text: JSON.stringify({
        type: 'ask_user',
        question: 'Need more info?',
        options: ['More'],
        allow_custom: true,
      }),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usedFallback: false,
    }),
    askUser: async () => 'still ambiguous',
    confirmPlan: async () => true,
  });
  assert.equal(loopForever.status, 'max_turns');
  assert.equal(loopForever.turnsUsed, 2);
});

test('sanitizeErrorForLlm and runAgentErrorRecovery redact secrets and offer recovery choices', async () => {
  const fakeApiHash = 'abcdef0123456789abcdef0123456789';
  const fakeAiKey = 'AIzaSySecretKeyNeverLeakToLlm987654321';
  const fakeSession = '1' + 'A'.repeat(110) + '==';
  registerActiveSecretForRedaction(fakeAiKey);

  const err = Object.assign(
    new Error(
      `CHANNEL_PRIVATE api_hash=${fakeApiHash} key=${fakeAiKey} session=${fakeSession}`
    ),
    { errorMessage: 'CHANNEL_PRIVATE' }
  );

  const sanitized = sanitizeErrorForLlm(err);
  assert.equal(sanitized.code, 'CHANNEL_PRIVATE');
  assert.ok(!sanitized.message.includes(fakeApiHash));
  assert.ok(!sanitized.message.includes(fakeAiKey));
  assert.ok(!sanitized.message.includes(fakeSession));

  let capturedPrompt = '';
  const recovery = await runAgentErrorRecovery({
    err,
    stateSummary: {
      channel: 'Private Course',
      api_key: fakeAiKey,
      note: `session=${fakeSession}`,
    },
    config: makeFakeAiConfig(),
    callAi: async (msgs) => {
      capturedPrompt = msgs.map((m) => m.content).join('\n');
      return {
        text: JSON.stringify({
          type: 'ask_user',
          question: 'This channel appears private to your current account. How should we continue?',
          options: ['Run channel repair', 'Try another saved account', 'Stop here'],
          allow_custom: false,
        }),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        usedFallback: false,
      };
    },
  });

  assert.equal(recovery.sanitizedError.code, 'CHANNEL_PRIVATE');
  assert.ok(!capturedPrompt.includes(fakeApiHash));
  assert.ok(!capturedPrompt.includes(fakeAiKey));
  assert.ok(!capturedPrompt.includes(fakeSession));
  assert.equal(recovery.decision.type, 'ask_user');
  if (recovery.decision.type === 'ask_user') {
    assert.ok(recovery.decision.options.length >= 2);
  }
});

test('mirrorgram do / agent gracefully falls back with setup guidance when no AI key is configured', () => {
  const tmpDir = createTempDir('mirrorgram-no-ai-agent-');
  try {
    const cleanEnv: NodeJS.ProcessEnv = {
      ...process.env,
      TELEGRAM_STUDIO_DATA_DIR: tmpDir,
      MIRRORGRAM_AI_KEY: '',
      MIRRORGRAM_AI_PROVIDER: '',
      GEMINI_API_KEY: '',
      GROQ_API_KEY: '',
      OPENROUTER_API_KEY: '',
      OPENAI_API_KEY: '',
    };

    const res = spawnSync(
      TSX_BIN,
      [
        path.join(REPO_ROOT, 'src', 'cli.ts'),
        'do',
        'download videos from Test Channel',
        '--json',
        '--ignore-config',
      ],
      { cwd: REPO_ROOT, env: cleanEnv, encoding: 'utf8', timeout: 25_000 }
    );
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ai_configured, false);
    assert.equal(parsed.fallback, 'download --pick');
    assert.match(parsed.message, /mirrorgram ai setup/i);

    const helpRes = spawnSync(
      TSX_BIN,
      [path.join(REPO_ROOT, 'src', 'cli.ts'), 'download', '--help', '--no-color'],
      { cwd: REPO_ROOT, env: cleanEnv, encoding: 'utf8', timeout: 25_000 }
    );
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /--pick/);
    assert.match(helpRes.stdout, /--from/);
    assert.match(helpRes.stdout, /--to/);
    assert.match(helpRes.stdout, /--dir/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
