import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerActiveSecretForRedaction } from '../server/paths.ts';
import {
  buildLauncherDomainOptions,
  buildTwoDoorLauncherOptions,
  createCliProgram,
  normalizeRootUpdateAlias,
} from '../src/cli.ts';
import {
  buildAiFailureRecoveryOptions,
  executeValidatedPlanSteps,
  runAgentSessionWithRecovery,
} from '../src/commands/agent/do.ts';
import {
  ACTION_REGISTRY,
  getActionByName,
  quoteCliArg,
} from '../src/core/action_registry.ts';
import {
  runAgentErrorRecovery,
  runTwoStageAgentLoop,
} from '../src/core/agent_loop.ts';
import {
  buildStage1SystemPrompt,
  buildStage2SystemPrompt,
  detectDeterministicHandoff,
  detectLocalGreetingOrHelp,
  detectLocalReadOnlyOneLiner,
  parseStage1RouteOutput,
  validateStage2Decision,
} from '../src/core/agent_router.ts';
import { createSessionMemory } from '../src/core/agent_session.ts';
import {
  refreshRuntimeLineInSystemText,
  type CachedGeminiStatus,
  type ResolvedAiConfig,
} from '../src/core/ai_client.ts';
import { loadMirrorGramConfig } from '../src/core/config.ts';
import { createColorizer, type GlobalCliOptions } from '../src/core/output.ts';

const REPO_ROOT = process.cwd();
const TSX_BIN = path.join(
  REPO_ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
);

function makeFakeAiConfig(): ResolvedAiConfig {
  return {
    chat: {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIzaSyRouterUnitTestKey1234567890',
    },
    fallback: null,
    stt: {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIzaSyRouterUnitTestKey1234567890',
    },
    configured: true,
    sttConfigured: true,
    sources: { provider: 'gemini', apiKey: 'test', model: 'test' },
  };
}

function makeFakeGlobalOpts(overrides: Partial<GlobalCliOptions> = {}): GlobalCliOptions {
  return {
    dryRun: false,
    json: false,
    yes: false,
    color: false,
    noAnim: false,
    ignoreConfig: true,
    config: loadMirrorGramConfig({ ignoreConfig: true }),
    ...overrides,
  };
}

test('Stage 1 prompt excludes full action schemas, caps domains at 3, and triggers handoff for credentials', async () => {
  const stage1Prompt = buildStage1SystemPrompt();
  assert.ok(!stage1Prompt.includes('"additionalProperties"'), 'Stage 1 must not embed JSON schemas');
  assert.ok(!stage1Prompt.includes('download.search_videos'), 'Stage 1 must not list individual tool names');
  assert.ok(stage1Prompt.includes('auth.login'));
  assert.ok(stage1Prompt.includes('ai.setup'));

  // Caps domains at 3 and deduplicates/filters unknown domain names
  const capped = parseStage1RouteOutput(
    JSON.stringify({
      domains: ['download', 'catalog', 'backup', 'export', 'not_a_real_domain', 'download'],
      handoff: null,
      direct_reply: null,
    })
  );
  assert.deepEqual(capped.domains, ['download', 'catalog', 'backup']);

  // Triggers local handoff immediately without invoking Stage 2
  let stage2Called = false;
  const handoffResult = await runTwoStageAgentLoop({
    userRequest: 'Log me in with my phone number and api_hash',
    config: makeFakeAiConfig(),
    callAiStage1: async () => ({
      text: JSON.stringify({ domains: [], handoff: 'auth.login', direct_reply: null }),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usedFallback: false,
    }),
    callAiStage2: async () => {
      stage2Called = true;
      throw new Error('Stage 2 must not be called on handoff');
    },
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => false,
  });

  assert.equal(handoffResult.status, 'handoff');
  assert.equal(handoffResult.handoff?.command, 'mirrorgram auth login');
  assert.equal(stage2Called, false);
});

test('Stage 2 prompt loads only selected domains plus universal read-only helpers', () => {
  const prompt = buildStage2SystemPrompt(['catalog']);

  // Selected domain actions present
  assert.ok(prompt.includes('catalog.pdf'));
  assert.ok(prompt.includes('catalog.list_channel'));

  // Universal read-only helpers present
  assert.ok(prompt.includes('channel.list'));
  assert.ok(prompt.includes('account.list'));
  assert.ok(prompt.includes('fs.inspect_folder'));

  // Unrelated domains excluded
  assert.ok(!prompt.includes('backup.run'));
  assert.ok(!prompt.includes('export.chat'));
  assert.ok(!prompt.includes('clean.my_messages'));
  assert.ok(!prompt.includes('broadcast.run'));
});

test('Action Registry validates types/unknown keys/shell injection and builds quoted CLI commands deterministically', () => {
  const dlRange = getActionByName('download.range');
  assert.ok(dlRange);

  // Rejects unknown key
  const unknown = dlRange.validate({ channel: 'Course Vault', evil_flag: 'x' });
  assert.equal(unknown.ok, false);

  // Rejects invalid integer type
  const badThread = dlRange.validate({ channel: 'Course Vault', threads: 'four' });
  assert.equal(badThread.ok, false);

  // Rejects shell injection characters
  const injected = dlRange.validate({ channel: 'Course; rm -rf /' });
  assert.equal(injected.ok, false);

  const injectedFrom = dlRange.validate({ channel: 'Course Vault', from: '10 && whoami' });
  assert.equal(injectedFrom.ok, false);

  // Valid params produce deterministic properly quoted CLI string
  const valid = dlRange.validate({
    channel: 'Physics Vault',
    from: 142,
    to: 189,
    dir: 'D:\\My Lectures',
    types: 'video',
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    const cmd = dlRange.buildCommand(valid.params);
    assert.equal(
      cmd,
      `mirrorgram download -s ${quoteCliArg('Physics Vault')} --from 142 --to 189 --dir ${quoteCliArg('D:\\My Lectures')} --types video`
    );
  }

  // Rejects unknown tool name in Stage 2 decision
  assert.throws(
    () =>
      validateStage2Decision({
        type: 'call_tool',
        tool: 'shell.exec',
        args: { cmd: 'ls' },
        thought_summary: 'nope',
      }),
    /Disallowed or unknown tool/i
  );

  // Rejects write/confirm tool in call_tool
  assert.throws(
    () =>
      validateStage2Decision({
        type: 'call_tool',
        tool: 'download.range',
        args: { channel: 'Physics Vault' },
        thought_summary: 'cannot auto run',
      }),
    /cannot auto-run via call_tool/i
  );

  // Ensure credential actions are never registered
  const registeredNames = ACTION_REGISTRY.map((a) => a.name);
  assert.ok(!registeredNames.includes('auth.login'));
  assert.ok(!registeredNames.includes('auth.vault'));
  assert.ok(!registeredNames.includes('auth.logout'));
  assert.ok(!registeredNames.includes('ai.setup'));
});

test('Risk tiers: Tier 1 auto-runs, Tier 2 respects --dry-run, destructive actions are available by default and refuse -y bypass', async () => {
  const cfg = makeFakeAiConfig();

  // Tier 1 auto-runs + Tier 2 dry-run plan
  let readRan = false;
  let confirmPrompted = false;
  let stage2Idx = 0;
  const stage2Replies = [
    JSON.stringify({
      type: 'call_tool',
      tool: 'channel.list',
      args: { query: 'Physics' },
      thought_summary: 'Find matching Physics channel',
    }),
    JSON.stringify({
      type: 'confirm_plan',
      summary: 'Download videos #10-#20 and build a PDF catalog',
      steps: [
        { tool: 'download.range', args: { channel: 'Physics Vault', from: 10, to: 20, types: 'video' }, warnings: [] },
        { tool: 'catalog.pdf', args: { source: 'Physics Vault', mode: 'photo-book' }, warnings: ['Takes a few minutes'] },
      ],
      notes: ['Chained multi-step test'],
    }),
  ];

  const multiRes = await runTwoStageAgentLoop({
    userRequest: 'Download videos 10-20 from Physics Vault then build a photo book PDF',
    config: cfg,
    dryRun: true,
    callAiStage1: async () => ({
      text: JSON.stringify({ domains: ['download', 'catalog'], handoff: null, direct_reply: null }),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usedFallback: false,
    }),
    callAiStage2: async () => ({
      text: stage2Replies[stage2Idx++] || '{"type":"abort","reason":"done"}',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usedFallback: false,
    }),
    runReadTool: async (toolName) => {
      if (toolName === 'channel.list') {
        readRan = true;
        return { count: 1, channels: [{ id: '-1001', title: 'Physics Vault', role: 'source' }] };
      }
      return {};
    },
    askUser: async () => null,
    confirmPlan: async () => {
      confirmPrompted = true;
      return true;
    },
  });

  assert.equal(readRan, true, 'Tier 1 read-only tool must auto-run');
  assert.equal(confirmPrompted, false, '--dry-run must skip execution prompt');
  assert.equal(multiRes.status, 'dry_run_plan');
  assert.equal(multiRes.plan?.steps.length, 2);
  assert.equal(multiRes.plan?.steps[0].tool, 'download.range');
  assert.equal(multiRes.plan?.steps[1].tool, 'catalog.pdf');
  assert.match(multiRes.plan?.steps[0].equivalent_command || '', /^mirrorgram download -s /);
  assert.match(multiRes.plan?.steps[1].equivalent_command || '', /^mirrorgram catalog pdf -s /);

  // Clean domain is now available by default in Stage 2 (no beta gate)
  let cleanStage2Seen = false;
  const cleanPlanLoop = await runTwoStageAgentLoop({
    userRequest: 'Delete my old messages in General chat',
    config: cfg,
    dryRun: true,
    callAiStage1: async () => ({
      text: JSON.stringify({ domains: ['clean'], handoff: null, direct_reply: null }),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usedFallback: false,
    }),
    callAiStage2: async (msgs) => {
      cleanStage2Seen = msgs[0].content.includes('clean.my_messages');
      return {
        text: JSON.stringify({
          type: 'confirm_plan',
          summary: 'Clean old messages',
          steps: [{ tool: 'clean.my_messages', args: { chat: 'General', before: '2025-01-01' } }],
          notes: [],
        }),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        usedFallback: false,
      };
    },
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => true,
  });
  assert.equal(cleanStage2Seen, true, 'clean.my_messages must be available in Stage 2 by default');
  assert.equal(cleanPlanLoop.status, 'dry_run_plan');
  assert.equal(cleanPlanLoop.plan?.steps[0].riskTier, 'destructive');

  // Destructive action refuses -y auto-bypass when non-interactive (runs dry-run preview first)
  const cleanAction = getActionByName('clean.my_messages')!;
  const origRun = cleanAction.run;
  const seenDryRuns: boolean[] = [];
  (cleanAction as { run: typeof origRun }).run = async (_params, ctx) => {
    seenDryRuns.push(ctx.dryRun);
    return { previewed: ctx.dryRun };
  };
  try {
    const destructivePlan = validateStage2Decision({
      type: 'confirm_plan',
      summary: 'Clean old messages',
      steps: [{ tool: 'clean.my_messages', args: { chat: 'General', before: '2025-01-01' } }],
      notes: [],
    });
    assert.equal(destructivePlan.type, 'confirm_plan');
    if (destructivePlan.type === 'confirm_plan') {
      const outcome = await executeValidatedPlanSteps({
        plan: destructivePlan,
        globalOpts: makeFakeGlobalOpts({ yes: true }),
        interactive: false,
        aiConfig: cfg,
        pool: new Map(),
        onPreflightCaptured: () => {},
        c: createColorizer(false),
      });
      assert.equal(outcome.ok, false);
      assert.deepEqual(seenDryRuns, [true], 'Must run dry-run preview and refuse real execution when non-interactive even with -y');
      assert.match(outcome.blocked || '', /ignores --yes/i);
    }
  } finally {
    (cleanAction as { run: typeof origRun }).run = origRun;
  }
});

test('Two-door launcher renders cleanly with and without a Gemini key and removes duplicate Smart Assistant row', () => {
  const noKey: CachedGeminiStatus = {
    state: 'not_configured',
    modelMode: 'manual',
    modelId: 'gemini-2.5-flash',
    displayName: 'Gemini 2.5 Flash',
    maskedKey: '(not set)',
    keySource: 'default',
    lastStatus: null,
    lastConnectedAt: null,
    lastCheckedAt: null,
    lastLatencyMs: null,
    lastError: null,
    availableModelCount: null,
  };
  const withKey: CachedGeminiStatus = {
    ...noKey,
    state: 'connected',
    maskedKey: 'AIza...6789',
    keySource: 'db',
    lastStatus: 'connected',
    lastLatencyMs: 120,
  };

  const doorsNoKey = buildTwoDoorLauncherOptions('1.0.0', noKey, null);
  assert.equal(doorsNoKey[0].value, '__door_manual__');
  assert.equal(doorsNoKey[1].value, '__door_ai_setup__');
  assert.equal(doorsNoKey[2].value, '__exit__');

  const doorsWithKey = buildTwoDoorLauncherOptions('1.0.0', withKey, null);
  assert.equal(doorsWithKey[0].value, '__door_ai_assistant__');
  assert.equal(doorsWithKey[1].value, '__door_manual__');
  assert.equal(doorsWithKey[2].value, '__door_ai_settings__');
  assert.equal(doorsWithKey[3].value, '__exit__');

  // Manual domain list must NOT contain duplicate Smart Assistant / agent entry
  const manualOpts = buildLauncherDomainOptions('1.0.0', null, { includeBack: true });
  assert.ok(!manualOpts.some((o) => o.value === '__smart_assistant__' || o.value === 'agent'));
  assert.ok(!manualOpts.some((o) => /BYOK AI/i.test(o.label) || /BYOK AI/i.test(o.hint)));
  assert.equal(manualOpts[manualOpts.length - 1].value, '__back__');
});

test('Lowercase -u update alias works at root level without colliding with subcommand -u/--url', () => {
  // Root-level `-u` rewrites cleanly to `-U`
  assert.deepEqual(normalizeRootUpdateAlias(['node', 'mirrorgram', '-u']), [
    'node',
    'mirrorgram',
    '-U',
  ]);
  assert.deepEqual(
    normalizeRootUpdateAlias(['node', 'mirrorgram', '--dry-run', '-u', '--json']),
    ['node', 'mirrorgram', '--dry-run', '-U', '--json']
  );

  // Subcommand `-u <t.me_link>` is left 100% intact
  assert.deepEqual(
    normalizeRootUpdateAlias(['node', 'mirrorgram', 'download', 'run', '-u', 'https://t.me/x/1']),
    ['node', 'mirrorgram', 'download', 'run', '-u', 'https://t.me/x/1']
  );
  assert.deepEqual(
    normalizeRootUpdateAlias(['node', 'mirrorgram', 'backup', 'run', '-u', 'https://t.me/y/2']),
    ['node', 'mirrorgram', 'backup', 'run', '-u', 'https://t.me/y/2']
  );

  // `--config -u` value is skipped safely
  assert.deepEqual(
    normalizeRootUpdateAlias(['node', 'mirrorgram', '--config', '-u', 'backup', 'run']),
    ['node', 'mirrorgram', '--config', '-u', 'backup', 'run']
  );

  const program = createCliProgram(['node', 'mirrorgram', '--help']);
  const rootUpdateOpt = program.options.find((o) => o.long === '--update');
  assert.ok(rootUpdateOpt);
  assert.equal(rootUpdateOpt.short, '-U');
  // Root must NOT claim `-u` as a Commander option so subcommands keep `-u, --url`
  assert.ok(!program.options.some((o) => o.short === '-u'));

  const dlCmd = program.commands.find((cmd) => cmd.name() === 'download');
  assert.ok(dlCmd);
  const dlRunCmd = dlCmd.commands.find((cmd) => cmd.name() === 'run');
  assert.ok(dlRunCmd);
  assert.ok(dlRunCmd.options.some((o) => o.short === '-u' && o.long === '--url'));
});

test('Graceful no-key fallback and secret redaction during sanitized error recovery', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-router-nokey-'));
  try {
    const res = spawnSync(
      TSX_BIN,
      [path.join(REPO_ROOT, 'src', 'cli.ts'), 'do', 'list my channels', '--json', '--ignore-config'],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          TELEGRAM_STUDIO_DATA_DIR: tmpDir,
          GEMINI_API_KEY: '',
          MIRRORGRAM_AI_KEY: '',
        },
        encoding: 'utf8',
        timeout: 25_000,
      }
    );
    assert.equal(res.status, 0, res.stderr);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ai_configured, false);
    assert.match(json.message, /mirrorgram ai setup/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const secretKey = 'AIzaSyNeverLeakThisKeyInRecovery99999';
  registerActiveSecretForRedaction(secretKey);
  let promptSeen = '';
  const recovery = await runAgentErrorRecovery({
    err: new Error(`ENOSPC failed with key=${secretKey}`),
    stateSummary: { dir: '/tmp', token: secretKey },
    config: makeFakeAiConfig(),
    callAi: async (msgs) => {
      promptSeen = msgs.map((m) => m.content).join('\n');
      return {
        text: JSON.stringify({
          type: 'ask_user',
          question: 'Disk is full. Choose another folder?',
          options: ['Choose a different destination folder', 'Stop here'],
          allow_custom: true,
        }),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        usedFallback: false,
      };
    },
  });
  assert.equal(recovery.sanitizedError.code, 'ENOSPC');
  assert.ok(!promptSeen.includes(secretKey));
});

test('Deterministic credential handoff skips Gemini completely and avoids false positives on normal queries', async () => {
  assert.equal(
    detectDeterministicHandoff('can you help me login the account.')?.command,
    'mirrorgram auth login'
  );
  assert.equal(
    detectDeterministicHandoff('please add a new telegram account')?.command,
    'mirrorgram auth login'
  );
  assert.equal(
    detectDeterministicHandoff('change my api key')?.command,
    'mirrorgram ai setup'
  );
  assert.equal(
    detectDeterministicHandoff('lock the vault password')?.command,
    'mirrorgram auth vault --status'
  );
  assert.equal(
    detectDeterministicHandoff('log out of my account')?.command,
    'mirrorgram auth logout'
  );
  // Non-credential requests should NOT trigger deterministic handoff
  assert.equal(detectDeterministicHandoff('download videos from my channel'), null);
  assert.equal(detectDeterministicHandoff('search messages about login'), null);

  let stage1Called = false;
  let stage2Called = false;
  const res = await runTwoStageAgentLoop({
    userRequest: 'can you help me login the account.',
    config: makeFakeAiConfig(),
    callAiStage1: async () => {
      stage1Called = true;
      throw new Error('Stage 1 must not be called for deterministic credential handoff');
    },
    callAiStage2: async () => {
      stage2Called = true;
      throw new Error('Stage 2 must not be called for deterministic credential handoff');
    },
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => false,
  });
  assert.equal(res.status, 'handoff');
  assert.equal(res.handoff?.command, 'mirrorgram auth login');
  assert.equal(stage1Called, false);
  assert.equal(stage2Called, false);
});

test('AI Assistant recovery flow stays inside session on transient failure and supports retry, switch model, and manual redirect', async () => {
  const options = buildAiFailureRecoveryOptions();
  assert.deepEqual(
    options.map((o) => o.label),
    [
      'Retry request',
      'Switch to Auto mode',
      'Refresh model list',
      'Manual mode (pick model)',
      'Browse Commands (Manual)',
      'Exit Assistant',
    ]
  );

  // Switch model -> Retry -> Succeed stays inside session
  let turnCount = 0;
  let modelSwitched = false;
  const choices: Array<'retry' | 'switch_model' | 'manual' | 'exit'> = ['switch_model'];
  const outcome1 = await runAgentSessionWithRecovery({
    initialRequest: 'list my channels',
    continuousMode: false,
    interactive: true,
    runTurn: async () => {
      turnCount++;
      if (turnCount === 1) return { status: 'error', reason: 'Empty response on gemini-4-helium' };
      return { status: 'ok' };
    },
    pickRecovery: async () => choices.shift() || 'exit',
    switchModel: async () => {
      modelSwitched = true;
    },
  });
  assert.equal(outcome1, 'done');
  assert.equal(turnCount, 2);
  assert.equal(modelSwitched, true);

  // Selecting manual sets redirect flag and returns 'manual'
  let redirected = false;
  const outcome2 = await runAgentSessionWithRecovery({
    initialRequest: 'list my channels',
    continuousMode: true,
    interactive: true,
    runTurn: async () => ({ status: 'error', reason: 'Temporary 429' }),
    pickRecovery: async () => 'manual',
    onManualRedirect: () => {
      redirected = true;
    },
  });
  assert.equal(outcome2, 'manual');
  assert.equal(redirected, true);
});

test('Identity/version/runtime injected in systemInstruction and updated dynamically on Auto failover', async () => {
  const s1 = buildStage1SystemPrompt({
    version: '2.3.4',
    activeModel: 'gemini-3.5-flash-lite',
    modelMode: 'auto',
  });
  assert.match(s1, /Hanzala Bhoraniya/);
  assert.match(s1, /https:\/\/github\.com\/HanzalaBhoraniya\/MirrorGram/);
  assert.match(s1, /v2\.3\.4/);
  assert.match(s1, /^Runtime: model=gemini-3\.5-flash-lite, mode=Auto$/m);

  const s2 = buildStage2SystemPrompt(['msg'], {
    runtime: { version: '2.3.4', activeModel: 'gemini-3.5-flash-lite', modelMode: 'auto' },
  });
  assert.match(s2, /Hanzala Bhoraniya/);
  assert.match(s2, /v2\.3\.4/);
  assert.match(s2, /^Runtime: model=gemini-3\.5-flash-lite, mode=Auto$/m);

  const refreshed = refreshRuntimeLineInSystemText(s2, 'gemini-2.5-flash', 'auto');
  assert.match(refreshed, /^Runtime: model=gemini-2\.5-flash, mode=Auto$/m);
  assert.ok(!refreshed.includes('Runtime: model=gemini-3.5-flash-lite'));

  // Verify live failover updates Stage 2 system prompt on subsequent turns inside loop
  const seenStage2Sys: string[] = [];
  let stage2Call = 0;
  const loopRes = await runTwoStageAgentLoop({
    userRequest: 'explain how msg.search works',
    config: { ...makeFakeAiConfig(), modelMode: 'auto', chat: { ...makeFakeAiConfig().chat, model: 'gemini-3.5-flash-lite' } },
    callAiStage1: async () => ({
      text: JSON.stringify({ domains: ['msg'], handoff: null, direct_reply: null }),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usedFallback: true,
      failoverFrom: ['gemini-3.5-flash-lite'],
    }),
    callAiStage2: async (msgs) => {
      seenStage2Sys.push(msgs[0].content);
      stage2Call++;
      if (stage2Call === 1) {
        return {
          text: JSON.stringify({
            type: 'call_tool',
            tool: 'channel.list',
            args: {},
            thought_summary: 'check',
          }),
          provider: 'gemini',
          model: 'gemini-2.5-pro',
          usedFallback: true,
          failoverFrom: ['gemini-2.5-flash'],
        };
      }
      return {
        text: JSON.stringify({
          type: 'direct_reply',
          message: 'msg.search queries messages inside a peer by text, sender, type, extension, and date.',
        }),
        provider: 'gemini',
        model: 'gemini-2.5-pro',
        usedFallback: false,
      };
    },
    runReadTool: async () => ({ count: 0, channels: [] }),
    askUser: async () => {
      throw new Error('must not ask_user for informational direct_reply');
    },
    confirmPlan: async () => false,
  });

  assert.equal(loopRes.status, 'direct_reply');
  assert.match(loopRes.directReply || '', /msg\.search/);
  assert.equal(loopRes.activeModel, 'gemini-2.5-pro');
  assert.match(seenStage2Sys[0], /Runtime: model=gemini-2\.5-flash, mode=Auto/);
  assert.match(seenStage2Sys[1], /Runtime: model=gemini-2\.5-pro, mode=Auto/);
});

test('Zero-token local fast-paths handle identity, creator, name origin, reactions, and capability questions without hijacking actions', async () => {
  const mem = createSessionMemory();
  const cfg: ResolvedAiConfig = {
    ...makeFakeAiConfig(),
    modelMode: 'auto',
    chat: { ...makeFakeAiConfig().chat, model: 'gemini-3.5-flash-lite' },
  };
  let aiCalls = 0;

  const prompts = [
    { q: 'who made you?', expect: /Hanzala Bhoraniya/i },
    { q: 'who are you and in which model you are working.', expect: /gemini-3\.5-flash-lite.*Auto/i },
    { q: 'why your name is mirrorgram', expect: /mirroring/i },
    { q: 'haha', expect: /ready|next|glad/i },
    {
      q: 'Okay, now list me your some mindblowing powers you can do with mirrorgram',
      expect: /Core Pipelines.*Atomic Tools/s,
    },
  ];

  for (const item of prompts) {
    const res = await runTwoStageAgentLoop({
      userRequest: item.q,
      config: cfg,
      sessionMemory: mem,
      callAiStage1: async () => {
        aiCalls++;
        throw new Error(`Must not invoke AI for "${item.q}"`);
      },
      runReadTool: async () => ({}),
      askUser: async () => {
        throw new Error(`Must not ask_user for "${item.q}"`);
      },
      confirmPlan: async () => false,
    });
    assert.equal(res.status, 'direct_reply', `failed for "${item.q}"`);
    assert.equal(res.localFastPath, true, `not local for "${item.q}"`);
    assert.match(res.directReply || '', item.expect, `unexpected reply for "${item.q}"`);
  }
  assert.equal(aiCalls, 0);
  assert.ok(mem.turns.length >= 2, 'local fast-path replies should be recorded in SessionMemory');

  // Guard: real action requests must NOT be hijacked by capability fast-path
  assert.equal(detectLocalGreetingOrHelp('list my channels'), null);
  assert.equal(detectLocalGreetingOrHelp('download videos from Course Vault'), null);
  assert.equal(detectLocalGreetingOrHelp('show all your powers?')?.includes('Core Pipelines'), true);
  assert.equal(detectLocalReadOnlyOneLiner('list my channels')?.tool, 'channel.list');

  // Informational Stage 1 query uses direct_reply (never ask_user)
  const infoRes = await runTwoStageAgentLoop({
    userRequest: 'explain how noforwards relay works',
    config: cfg,
    callAiStage1: async () => ({
      text: JSON.stringify({
        domains: [],
        handoff: null,
        direct_reply: 'Protected (noforwards) relay downloads each message to a temp buffer and re-uploads it cleanly to your destination channel.',
      }),
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      usedFallback: false,
    }),
    runReadTool: async () => ({}),
    askUser: async () => {
      throw new Error('must not ask_user');
    },
    confirmPlan: async () => false,
  });
  assert.equal(infoRes.status, 'direct_reply');
  assert.match(infoRes.directReply || '', /noforwards/i);
});
