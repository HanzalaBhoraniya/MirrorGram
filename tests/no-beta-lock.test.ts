import assert from 'node:assert/strict';
import test from 'node:test';
import { createCliProgram } from '../src/cli.ts';
import { executeValidatedPlanSteps } from '../src/commands/agent/do.ts';
import {
  ACTION_DOMAINS,
  ACTION_REGISTRY,
  getActionByName,
  getScopedActionsForDomains,
} from '../src/core/action_registry.ts';
import { runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import {
  buildStage1SystemPrompt,
  buildStage2SystemPrompt,
  detectLocalReadOnlyOneLiner,
  validateStage2Decision,
} from '../src/core/agent_router.ts';
import type { ResolvedAiConfig } from '../src/core/ai_client.ts';
import { SLASH_COMMANDS, createChatTheme, renderHeaderLines } from '../src/core/chat_ui.ts';
import { loadMirrorGramConfig } from '../src/core/config.ts';
import { createColorizer, type GlobalCliOptions } from '../src/core/output.ts';

function makeFakeAiConfig(): ResolvedAiConfig {
  return {
    chat: {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIzaSyNoBetaLockUnitTestKey123456',
    },
    fallback: null,
    stt: {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIzaSyNoBetaLockUnitTestKey123456',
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

test('No beta actions remain and every registered action is scoped and callable by default', () => {
  assert.ok(ACTION_REGISTRY.length > 0);
  for (const action of ACTION_REGISTRY) {
    assert.equal(
      action.status,
      'core',
      `Action "${action.name}" must not be gated as beta (status=${String(action.status)})`
    );
    assert.equal(typeof action.run, 'function', `Action "${action.name}" missing run handler`);
    const scoped = getScopedActionsForDomains([action.domain]);
    assert.ok(
      scoped.allAllowedNames.has(action.name),
      `Action "${action.name}" must appear in getScopedActionsForDomains([${action.domain}])`
    );
  }
  assert.equal(getActionByName('inbox.read'), undefined, 'inbox.read must be renamed to inbox.mark_read');
  assert.ok(getActionByName('inbox.mark_read'));
  assert.ok(getActionByName('schedule.list'));
  assert.ok(getActionByName('group.list'));
});

test('Prompts, UI slash commands, and loop never emit beta refusal wording', async () => {
  const s1 = buildStage1SystemPrompt();
  for (const forbidden of [/experimental \(beta\)/i, /disabled in AI mode/i, /--allow-beta/i]) {
    assert.doesNotMatch(s1, forbidden, `Stage 1 prompt leaked ${forbidden}`);
  }

  for (const domain of ACTION_DOMAINS) {
    const s2 = buildStage2SystemPrompt([domain]);
    for (const forbidden of [/experimental \(beta\)/i, /disabled in AI mode/i, /--allow-beta/i, /\[beta\//i]) {
      assert.doesNotMatch(s2, forbidden, `Stage 2 prompt for "${domain}" leaked ${forbidden}`);
    }
  }

  assert.ok(!SLASH_COMMANDS.some((cmd) => cmd.command === '/beta'), '/beta slash command must be removed');

  const theme = createChatTheme({ color: false, unicode: true, isTty: false, env: {} });
  const header = renderHeaderLines({
    version: '1.0.4',
    cwd: '/tmp',
    statusMeta: {
      modelMode: 'auto',
      modelId: 'gemini-2.5-flash',
      sessionTokens: 0,
      localSavedCount: 0,
    },
    columns: 80,
    theme,
  });
  assert.ok(!header.join('\n').includes('Beta ON'), 'Header must not render Beta ON badge');

  // Verify every former beta domain enters Stage 2 directly (never beta_blocked)
  for (const domain of ['clean', 'broadcast', 'away', 'schedule', 'inbox', 'channel'] as const) {
    let stage2Invoked = false;
    const res = await runTwoStageAgentLoop({
      userRequest: `run a task in ${domain}`,
      config: makeFakeAiConfig(),
      checkPrerequisites: () => null,
      callAiStage1: async () => ({
        text: JSON.stringify({ domains: [domain], handoff: null, direct_reply: null }),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        usedFallback: false,
      }),
      callAiStage2: async () => {
        stage2Invoked = true;
        return {
          text: JSON.stringify({ type: 'abort', reason: 'test done' }),
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          usedFallback: false,
        };
      },
      runReadTool: async () => ({}),
      askUser: async () => null,
      confirmPlan: async () => false,
    });
    assert.equal(stage2Invoked, true, `Domain "${domain}" must reach Stage 2 without beta blocking`);
    assert.notEqual(res.status, 'aborted' === res.status ? '' : 'beta_blocked');
    assert.equal(res.status, 'aborted');
  }
});

test('Risk-tier safety: inbox.unread auto-runs, inbox.mark_read confirms with mark-read command, destructive actions force dry-run preview and ignore -y', async () => {
  const unreadDef = getActionByName('inbox.unread')!;
  assert.equal(unreadDef.riskTier, 'read');

  const markReadDef = getActionByName('inbox.mark_read')!;
  assert.equal(markReadDef.riskTier, 'confirm');
  assert.match(markReadDef.buildCommand({}), /^mirrorgram inbox mark-read /);
  assert.match(markReadDef.buildCommand({}), /--dry-run/);
  assert.match(markReadDef.summary, /Does NOT read or show message contents/i);

  // inbox.mark_read MUST be rejected inside call_tool
  assert.throws(
    () =>
      validateStage2Decision({
        type: 'call_tool',
        tool: 'inbox.mark_read',
        args: { channels: true },
        thought_summary: 'nope',
      }),
    /cannot auto-run via call_tool/i
  );

  // channel.repair is confirm tier (not destructive / not beta)
  assert.equal(getActionByName('channel.repair')?.riskTier, 'confirm');

  // Destructive actions force dry-run preview and ignore -y when non-interactive
  for (const [toolName, args] of [
    ['clean.my_messages', { chat: 'General', before: '2026-01-01' }],
    ['broadcast.run', { group: 'VIP', message: 'Hi {first_name}' }],
    ['msg.delete', { peer: 'General', ids: [10] }],
  ] as const) {
    const action = getActionByName(toolName)!;
    assert.equal(action.riskTier, 'destructive', `${toolName} must be destructive`);
    const origRun = action.run;
    const seenDryRun: boolean[] = [];
    (action as { run: typeof origRun }).run = async (_params, ctx) => {
      seenDryRun.push(ctx.dryRun);
      return { previewed: ctx.dryRun };
    };
    try {
      const plan = validateStage2Decision({
        type: 'confirm_plan',
        summary: `Run ${toolName}`,
        steps: [{ tool: toolName, args }],
        notes: [],
      });
      assert.equal(plan.type, 'confirm_plan');
      if (plan.type === 'confirm_plan') {
        const res = await executeValidatedPlanSteps({
          plan,
          globalOpts: makeFakeGlobalOpts({ yes: true }),
          interactive: false,
          aiConfig: makeFakeAiConfig(),
          pool: new Map(),
          onPreflightCaptured: () => {},
          c: createColorizer(false),
        });
        assert.equal(res.ok, false);
        assert.deepEqual(seenDryRun, [true], `${toolName} must run dry-run preview first`);
        assert.match(res.blocked || '', /ignores --yes/i);
      }
    } finally {
      (action as { run: typeof origRun }).run = origRun;
    }
  }
});

test('Semantic disambiguation routes reading incoming messages to inbox.unread (never inbox.mark_read)', () => {
  const dmQueries = [
    'can you read the messages I have got from the people',
    'read the messages I got from people',
    'who messaged me',
    'show my DMs',
  ];
  for (const q of dmQueries) {
    const match = detectLocalReadOnlyOneLiner(q);
    assert.ok(match, `Expected local read-only match for "${q}"`);
    assert.equal(match.tool, 'inbox.unread', `Wrong tool for "${q}"`);
    assert.deepEqual(match.args, { type: 'dm' }, `Expected type="dm" for "${q}"`);
  }

  for (const q of ['check unread messages', 'read incoming messages']) {
    const match = detectLocalReadOnlyOneLiner(q);
    assert.ok(match, `Expected local read-only match for "${q}"`);
    assert.equal(match.tool, 'inbox.unread', `Wrong tool for "${q}"`);
  }

  // Must NEVER hijack explicit mark-read commands
  assert.equal(detectLocalReadOnlyOneLiner('mark all messages as read'), null);
  assert.equal(detectLocalReadOnlyOneLiner('mark channels read'), null);
});

test('Legacy --allow-beta flag is accepted as a hidden no-op and omitted from help output', () => {
  const program = createCliProgram(['node', 'mirrorgram', 'do', '--allow-beta', 'list channels']);
  const doCmd = program.commands.find((c) => c.name() === 'do');
  assert.ok(doCmd);
  const opt = doCmd.options.find((o) => o.long === '--allow-beta');
  assert.ok(opt, '--allow-beta must stay registered as hidden no-op for legacy scripts');
  assert.equal(opt.hidden, true, '--allow-beta must be hidden from help output');

  const helpText = doCmd.helpInformation();
  assert.ok(!helpText.includes('--allow-beta'), 'do --help must not advertise --allow-beta');

  // Verify inbox mark-read alias is registered alongside read
  const inboxCmd = program.commands.find((c) => c.name() === 'inbox');
  assert.ok(inboxCmd);
  const readCmd = inboxCmd.commands.find((c) => c.name() === 'read');
  assert.ok(readCmd);
  assert.ok(readCmd.aliases().includes('mark-read'), 'inbox read must expose mark-read alias');
});
