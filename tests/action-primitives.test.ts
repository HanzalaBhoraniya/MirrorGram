import assert from 'node:assert/strict';
import test from 'node:test';
import {
  executeValidatedPlanSteps,
} from '../src/commands/agent/do.ts';
import {
  getActionByName,
  parseStepReference,
} from '../src/core/action_registry.ts';
import { resolveStepReferences } from '../src/core/agent_loop.ts';
import {
  validatePlanStepReferences,
  validateStage2Decision,
} from '../src/core/agent_router.ts';
import type { ResolvedAiConfig } from '../src/core/ai_client.ts';
import { loadMirrorGramConfig } from '../src/core/config.ts';
import { createColorizer, type GlobalCliOptions } from '../src/core/output.ts';
import { selectDeleteMessagesKind } from '../src/core/tg_primitives.ts';

function makeFakeAiConfig(): ResolvedAiConfig {
  return {
    chat: {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIzaSyPrimitivesUnitTestKey123456',
    },
    fallback: null,
    stt: {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIzaSyPrimitivesUnitTestKey123456',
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

test('All 16 new atomic Lego-brick primitives are registered with correct risk tiers and validate/reject shell injection', () => {
  const expected: Array<[string, 'read' | 'confirm' | 'destructive']> = [
    ['chat.resolve', 'read'],
    ['msg.search', 'read'],
    ['msg.read', 'read'],
    ['member.list', 'read'],
    ['update.check', 'read'],
    ['msg.send', 'confirm'],
    ['msg.forward', 'confirm'],
    ['msg.edit', 'confirm'],
    ['msg.pin', 'confirm'],
    ['msg.react', 'confirm'],
    ['chat.unread_flag', 'confirm'],
    ['chat.folder', 'confirm'],
    ['chat.join', 'confirm'],
    ['update.apply', 'confirm'],
    ['msg.delete', 'destructive'],
    ['chat.leave', 'destructive'],
  ];

  for (const [name, tier] of expected) {
    const def = getActionByName(name);
    assert.ok(def, `Missing registered action: ${name}`);
    assert.equal(def.riskTier, tier, `Wrong riskTier for ${name}`);
    assert.equal(def.status, 'core', `Expected core status for ${name}`);
  }

  // Input validation & shell injection rejection
  assert.equal(getActionByName('chat.resolve')!.validate({ query: 'Rahul; rm -rf /' }).ok, false);
  assert.equal(getActionByName('chat.resolve')!.validate({ query: 'Rahul' }).ok, true);

  assert.equal(getActionByName('msg.search')!.validate({ peer: '-1001', ext: ['.pdf'] }).ok, true);
  assert.equal(getActionByName('msg.search')!.validate({ peer: '-1001', ext: ['pdf;whoami'] }).ok, false);
  assert.equal(getActionByName('msg.search')!.validate({ peer: '-1001', limit: 999 }).ok, false);

  assert.equal(getActionByName('msg.send')!.validate({ to: '@rahul', text: 'Hello!' }).ok, true);
  assert.equal(getActionByName('msg.send')!.validate({ to: '@rahul && id', text: 'Hello' }).ok, false);

  assert.equal(getActionByName('msg.forward')!.validate({ from: 'me', to: '@rahul', ids: [1, 2], drop_author: true }).ok, true);
  assert.equal(getActionByName('msg.forward')!.validate({ from: 'me', to: '@rahul', ids: [-5] }).ok, false);

  assert.equal(getActionByName('chat.folder')!.validate({ peer: '@news', folder_id: 1 }).ok, true);
  assert.equal(getActionByName('chat.folder')!.validate({ peer: '@news', folder_id: 300 }).ok, false);

  assert.equal(getActionByName('chat.join')!.validate({ target: 'https://t.me/+AbCdEfGhIjKl' }).ok, true);
  assert.equal(getActionByName('chat.join')!.validate({ target: '@pub; echo bad' }).ok, false);

  // Confirm-tier actions cannot auto-run via call_tool
  assert.throws(
    () =>
      validateStage2Decision({
        type: 'call_tool',
        tool: 'msg.send',
        args: { to: '@rahul', text: 'hi' },
        thought_summary: 'nope',
      }),
    /cannot auto-run via call_tool/i
  );
  assert.throws(
    () =>
      validateStage2Decision({
        type: 'call_tool',
        tool: 'msg.forward',
        args: { from: 'me', to: '@rahul', ids: [1] },
        thought_summary: 'nope',
      }),
    /cannot auto-run via call_tool/i
  );
});

test('selectDeleteMessagesKind maps DMs/basic groups/Saved Messages to messages.deleteMessages and channels to channels.deleteMessages', () => {
  assert.equal(selectDeleteMessagesKind('channel'), 'channel');
  assert.equal(selectDeleteMessagesKind('user'), 'user_or_chat');
  assert.equal(selectDeleteMessagesKind('user_or_chat'), 'user_or_chat');
  assert.equal(selectDeleteMessagesKind('group'), 'user_or_chat');
  assert.equal(selectDeleteMessagesKind('me'), 'user_or_chat');
});

test('Core destructive actions (msg.delete, chat.leave) run mandatory dry-run preview and IGNORE --yes when non-interactive', async () => {
  for (const [toolName, args] of [
    ['msg.delete', { peer: '@rahul', ids: [11, 12] }],
    ['chat.leave', { peer: '@oldgroup' }],
  ] as const) {
    const def = getActionByName(toolName)!;
    const origRun = def.run;
    const dryRunCalls: boolean[] = [];
    (def as { run: typeof origRun }).run = async (_params, ctx) => {
      dryRunCalls.push(ctx.dryRun);
      return { ok: true, dry_run: ctx.dryRun };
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
        const outcome = await executeValidatedPlanSteps({
          plan,
          globalOpts: makeFakeGlobalOpts({ yes: true }),
          interactive: false,
          allowBeta: false,
          aiConfig: makeFakeAiConfig(),
          pool: new Map(),
          onPreflightCaptured: () => {},
          c: createColorizer(false),
        });
        assert.equal(outcome.ok, false);
        assert.deepEqual(dryRunCalls, [true], `${toolName} must run dry-run preview only when non-interactive`);
        assert.match(outcome.blocked || '', /ignores --yes/i);
      }
    } finally {
      (def as { run: typeof origRun }).run = origRun;
    }
  }
});

test('Typed $step pipe chaining validates references, rejects invalid/forward/self/undeclared refs, and resolves outputs across chained steps', async () => {
  // Parser checks
  assert.deepEqual(parseStepReference('$step1.peer'), { stepIndex: 1, outputKey: 'peer', raw: '$step1.peer' });
  assert.deepEqual(parseStepReference('$step2.ids'), { stepIndex: 2, outputKey: 'ids', raw: '$step2.ids' });
  assert.equal(parseStepReference('$step0.peer'), null);
  assert.equal(parseStepReference('$step1.peer; rm'), null);
  assert.equal(parseStepReference('plain-text'), null);

  // Valid chain 1: resolve -> search -> forward
  const validForward = validateStage2Decision({
    type: 'confirm_plan',
    summary: 'Find PDFs from Rahul and forward to Saved Messages',
    steps: [
      { tool: 'chat.resolve', args: { query: 'Rahul' } },
      { tool: 'msg.search', args: { peer: '$step1.peer', types: ['doc'], ext: ['.pdf'] } },
      { tool: 'msg.forward', args: { from: '$step1.peer', to: 'me', ids: '$step2.ids' } },
    ],
    notes: [],
  });
  assert.equal(validForward.type, 'confirm_plan');

  // Valid chain 2: resolve -> search -> delete
  const validDelete = validateStage2Decision({
    type: 'confirm_plan',
    summary: 'Delete matched messages',
    steps: [
      { tool: 'chat.resolve', args: { query: 'Rahul' } },
      { tool: 'msg.search', args: { peer: '$step1.peer', q: 'spam' } },
      { tool: 'msg.delete', args: { peer: '$step1.peer', ids: '$step2.ids' } },
    ],
    notes: [],
  });
  assert.equal(validDelete.type, 'confirm_plan');

  // Valid chain 3: join -> read
  const validJoinRead = validateStage2Decision({
    type: 'confirm_plan',
    summary: 'Join channel and read latest posts',
    steps: [
      { tool: 'chat.join', args: { target: '@updates' } },
      { tool: 'msg.read', args: { peer: '$step1.peer', limit: 5 } },
    ],
    notes: [],
  });
  assert.equal(validJoinRead.type, 'confirm_plan');

  // Reject forward ref
  assert.equal(
    validatePlanStepReferences([
      { tool: 'msg.search', params: { peer: '$step2.peer' } },
      { tool: 'chat.resolve', params: { query: 'Rahul' } },
    ]).ok,
    false
  );

  // Reject self ref
  assert.equal(
    validatePlanStepReferences([
      { tool: 'chat.resolve', params: { query: '$step1.peer' } },
    ]).ok,
    false
  );

  // Reject $step0
  assert.equal(
    validatePlanStepReferences([
      { tool: 'msg.search', params: { peer: '$step0.peer' } },
    ]).ok,
    false
  );

  // Reject undeclared output key
  const badKey = validatePlanStepReferences([
    { tool: 'chat.resolve', params: { query: 'Rahul' } },
    { tool: 'msg.search', params: { peer: '$step1.nonexistent' } },
  ]);
  assert.equal(badKey.ok, false);
  if (!badKey.ok) assert.match(badKey.error, /undeclared output/i);

  // Runtime execution resolves $step1.peer and $step2.ids deterministically
  const resolveDef = getActionByName('chat.resolve')!;
  const searchDef = getActionByName('msg.search')!;
  const forwardDef = getActionByName('msg.forward')!;
  const origResolve = resolveDef.run;
  const origSearch = searchDef.run;
  const origForward = forwardDef.run;
  let seenSearchPeer: unknown;
  let seenForwardArgs: Record<string, unknown> | null = null;

  (resolveDef as { run: typeof origResolve }).run = async () => ({ peer: '987654', peerId: '987654', title: 'Rahul', type: 'user' });
  (searchDef as { run: typeof origSearch }).run = async (p) => {
    seenSearchPeer = p.peer;
    return { peer: '987654', ids: [101, 102], count: 2 };
  };
  (forwardDef as { run: typeof origForward }).run = async (p) => {
    seenForwardArgs = p;
    return { ok: true, to: 'me', ids: p.ids, count: 2 };
  };

  try {
    if (validForward.type === 'confirm_plan') {
      const execRes = await executeValidatedPlanSteps({
        plan: validForward,
        globalOpts: makeFakeGlobalOpts({ yes: true }),
        interactive: false,
        allowBeta: false,
        aiConfig: makeFakeAiConfig(),
        pool: new Map(),
        onPreflightCaptured: () => {},
        c: createColorizer(false),
      });
      assert.equal(execRes.ok, true);
      assert.equal(seenSearchPeer, '987654');
      assert.deepEqual(seenForwardArgs, { from: '987654', to: 'me', ids: [101, 102] });
    }
  } finally {
    (resolveDef as { run: typeof origResolve }).run = origResolve;
    (searchDef as { run: typeof origSearch }).run = origSearch;
    (forwardDef as { run: typeof origForward }).run = origForward;
  }

  // Direct resolver throws on missing output key
  assert.throws(
    () => resolveStepReferences({ peer: '$step1.missing' }, new Map([[1, { peer: '123' }]])),
    /missing from step 1/i
  );
});
