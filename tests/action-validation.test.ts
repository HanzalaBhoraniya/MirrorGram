import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTION_REGISTRY,
  assertNonEmptyString,
  getActionByName,
  isPlaceholderValue,
  isValidTelegramTarget,
  type AgentActionDef,
} from '../src/core/action_registry.ts';
import { runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import {
  buildStage1SystemPrompt,
  buildStage2SystemPrompt,
  detectCliSelfIntentMismatch,
  detectLocalReadOnlyOneLiner,
  validateStage2Decision,
} from '../src/core/agent_router.ts';
import type { ResolvedAiConfig } from '../src/core/ai_client.ts';

function makeFakeAiConfig(): ResolvedAiConfig {
  return {
    chat: {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIzaSyValidationContractTestKey12345',
    },
    fallback: null,
    stt: {
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIzaSyValidationContractTestKey12345',
    },
    configured: true,
    sttConfigured: true,
    sources: { provider: 'gemini', apiKey: 'test', model: 'test' },
  };
}

function buildValidSampleArgs(action: AgentActionDef): Record<string, unknown> {
  if (action.name === 'rebrand.config') {
    return { swap: ['@old=@new'] };
  }
  if (action.name === 'chat.archive') {
    return { peers: ['-100111'], archive: true };
  }
  if (action.name === 'chat.folder') {
    return { peers: ['-100111'], folder_id: 1 };
  }
  const out: Record<string, unknown> = {};
  const required = action.paramsSchema.required || [];
  for (const key of required) {
    const prop = action.paramsSchema.properties[key];
    if (!prop) continue;
    if (prop.enum && prop.enum.length > 0) {
      out[key] = prop.enum[0];
    } else if (prop.type === 'string') {
      if (key === 'at') out[key] = '+2h';
      else if (key === 'dir' || key === 'output' || key === 'file') out[key] = './sample';
      else if (key === 'text' || key === 'message') out[key] = 'Hello sample';
      else if (key === 'target' || key === 'channel' || key === 'peer' || key === 'source' || key === 'dest' || key === 'chat' || key === 'from' || key === 'to' || key === 'query') {
        out[key] = '@sample_channel';
      } else {
        out[key] = 'sample_value';
      }
    } else if (prop.type === 'number') {
      out[key] = Math.max(1, prop.minimum ?? 1);
    } else if (prop.type === 'boolean') {
      out[key] = true;
    } else if (prop.type === 'array') {
      out[key] = prop.items?.type === 'number' ? [1, 2] : ['doc'];
    }
  }
  return out;
}

test('Validation helpers reject empty, whitespace, null/undefined, and LLM placeholders', () => {
  for (const bad of ['', '   ', '\t', null, undefined, '<channel>', '<id>', 'TBD', 'TODO', 'none', 'null', 'N/A', 'channel_id', 'unknown', 'default']) {
    assert.equal(isPlaceholderValue(bad), true, `Expected placeholder for ${JSON.stringify(bad)}`);
    assert.equal(assertNonEmptyString(bad, 'channel').ok, false, `Expected failure for ${JSON.stringify(bad)}`);
  }
  assert.equal(isPlaceholderValue('default', { allowDefault: true }), false);
  assert.equal(assertNonEmptyString('Physics Vault', 'channel').ok, true);

  // Telegram target shape checks
  assert.equal(isValidTelegramTarget('-1001234567890'), true);
  assert.equal(isValidTelegramTarget('123456'), true);
  assert.equal(isValidTelegramTarget('@my_channel'), true);
  assert.equal(isValidTelegramTarget('me'), true);
  assert.equal(isValidTelegramTarget('https://t.me/my_channel'), true);
  assert.equal(isValidTelegramTarget('Physics Vault'), true);
  for (const badTarget of ['', '   ', '<channel>', '@a', '-', '.', '/', '0', 'https://t.me/']) {
    assert.equal(isValidTelegramTarget(badTarget), false, `Should reject invalid target ${JSON.stringify(badTarget)}`);
  }
});

test('Universal contract: every action rejects empty/placeholder required strings and unknown keys', () => {
  const badValues = ['', '   ', '<channel>', 'TBD', 'none', 'null'];

  for (const action of ACTION_REGISTRY) {
    // Unknown key must ALWAYS be rejected
    const baseValid = buildValidSampleArgs(action);
    const unknownRes = action.validate({ ...baseValid, __unexpected_key__: 'x' });
    assert.equal(unknownRes.ok, false, `Action "${action.name}" must reject unknown keys`);

    // Every required string field must reject empty & placeholder values
    const required = action.paramsSchema.required || [];
    for (const key of required) {
      const prop = action.paramsSchema.properties[key];
      if (prop?.type !== 'string') continue;

      for (const bad of badValues) {
        const res = action.validate({ ...baseValid, [key]: bad });
        assert.equal(
          res.ok,
          false,
          `Action "${action.name}" must reject ${JSON.stringify(bad)} for required field "${key}"`
        );
      }
      const missingArgs = { ...baseValid };
      delete missingArgs[key];
      const missingRes = action.validate(missingArgs);
      assert.equal(
        missingRes.ok,
        false,
        `Action "${action.name}" must reject missing required field "${key}"`
      );
    }
  }
});

test('Universal contract: buildCommand() never emits empty quotes or trailing empty flags', () => {
  const emptyQuotedRe = /(?:^|\s)(?:""|'')(?=\s|$)/;
  const trailingFlagRe =
    /(?:^|\s)(?:-[sdcpqtmgon]|--(?:dir|from|to|range|topic|types|ext|min-size|max-size|after|before|match|exclude-match|output|threads|accounts|role|limit|level|account|mode|format|ai-filter|translate|cooldown|until|at|file|inactive|reply-to|ids|id|emoji|folder-id))$/;

  for (const action of ACTION_REGISTRY) {
    const validArgs = buildValidSampleArgs(action);
    const validated = action.validate(validArgs);
    assert.equal(validated.ok, true, `Sample args for "${action.name}" failed validation: ${validated.ok ? '' : validated.error}`);

    const validCmd = action.buildCommand(validated.ok ? validated.params : validArgs);
    assert.ok(validCmd.startsWith('mirrorgram'), `Action "${action.name}" command must start with mirrorgram: ${validCmd}`);
    assert.ok(!emptyQuotedRe.test(validCmd), `Action "${action.name}" emitted empty quotes: ${validCmd}`);
    assert.ok(!trailingFlagRe.test(validCmd), `Action "${action.name}" emitted trailing flag: ${validCmd}`);

    const required = action.paramsSchema.required || [];
    if (required.length > 0) {
      const fallbackCmd = action.buildCommand({});
      assert.ok(!emptyQuotedRe.test(fallbackCmd), `Action "${action.name}" fallback emitted empty quotes: ${fallbackCmd}`);
      assert.ok(!trailingFlagRe.test(fallbackCmd), `Action "${action.name}" fallback emitted trailing flag: ${fallbackCmd}`);
      assert.match(fallbackCmd, /--help$/, `Action "${action.name}" missing required args should emit --help fallback, got: ${fallbackCmd}`);
    }
  }

  // Explicitly assert the exact bug case never returns `mirrorgram channel repair "" --dry-run`
  const repair = getActionByName('channel.repair')!;
  assert.equal(repair.buildCommand({ channel: '' }), 'mirrorgram channel repair --help');
  assert.equal(repair.buildCommand({}), 'mirrorgram channel repair --help');
});

test('End-to-end routing: update mirrorgram fast-paths locally with 0 Gemini calls and never hits channel.repair', async () => {
  const updatePhrases = [
    'update mirrorgram',
    'upgrade mirrorgram',
    'check updates',
    'check for updates',
    'is mirrorgram up to date',
    'mirrorgram -u',
    'mirrorgram -U',
  ];

  for (const phrase of updatePhrases) {
    const match = detectLocalReadOnlyOneLiner(phrase);
    assert.ok(match, `Expected local fast-path match for "${phrase}"`);
    assert.equal(match.tool, 'update.check', `Expected update.check for "${phrase}"`);

    let aiCalls = 0;
    let ranTool = '';
    const res = await runTwoStageAgentLoop({
      userRequest: phrase,
      config: makeFakeAiConfig(),
      callAiStage1: async () => {
        aiCalls++;
        throw new Error(`Must not invoke Stage 1 for "${phrase}"`);
      },
      callAiStage2: async () => {
        aiCalls++;
        throw new Error(`Must not invoke Stage 2 for "${phrase}"`);
      },
      runReadTool: async (toolName) => {
        ranTool = toolName;
        return { current_version: '1.0.0', latest_version: '1.0.0', update_available: false };
      },
      askUser: async () => null,
      confirmPlan: async () => false,
    });
    assert.equal(aiCalls, 0);
    assert.equal(ranTool, 'update.check');
    assert.equal(res.status, 'local_tool');
    assert.equal(res.localToolName, 'update.check');
    assert.equal(res.localFastPath, true);
  }
});

test('Stage 1 & 2 negative routing boundaries, unrelated exit ramp, and validation self-healing', async () => {
  const s1 = buildStage1SystemPrompt();
  assert.match(s1, /NEVER force-map onto the closest-sounding unrelated domain/i);
  assert.match(s1, /domains:\s*\[\]/i);
  assert.match(s1, /update\/upgrade\/newer version.*=>update/i);
  assert.match(s1, /does NOT update MirrorGram CLI/i);

  const s2 = buildStage2SystemPrompt(['channel']);
  assert.match(s2, /Does NOT update, upgrade, or repair the MirrorGram CLI app itself/i);
  assert.match(s2, /NEVER pass empty strings \(""\)/i);

  // Unrelated request returns domains: [] + honest direct_reply
  const unrelated = await runTwoStageAgentLoop({
    userRequest: 'order pizza',
    config: makeFakeAiConfig(),
    callAiStage1: async () => ({
      text: JSON.stringify({
        domains: [],
        handoff: null,
        direct_reply: 'I can only help with Telegram and MirrorGram tasks — ordering pizza is outside what I support.',
      }),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usedFallback: false,
    }),
    runReadTool: async () => {
      throw new Error('Must not invoke any tool for unrelated request');
    },
    askUser: async () => {
      throw new Error('Must not ask_user for unrelated request');
    },
    confirmPlan: async () => false,
  });
  assert.equal(unrelated.status, 'direct_reply');
  assert.deepEqual(unrelated.domains, []);
  assert.match(unrelated.directReply || '', /outside|only help with Telegram/i);

  // Mocked Stage 1 check for newer version routes to update, NOT channel
  let stage2SystemSeen = '';
  const versionRes = await runTwoStageAgentLoop({
    userRequest: 'could you check if a newer mirrorgram build exists right now',
    config: makeFakeAiConfig(),
    callAiStage1: async () => ({
      text: JSON.stringify({ domains: ['update'], handoff: null, direct_reply: null }),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usedFallback: false,
    }),
    callAiStage2: async (msgs) => {
      stage2SystemSeen = msgs[0].content;
      return {
        text: JSON.stringify({
          type: 'call_tool',
          tool: 'update.check',
          args: {},
          thought_summary: 'Check latest release',
        }),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        usedFallback: false,
      };
    },
    runReadTool: async (name) => {
      if (name === 'update.check') return { latest_version: '1.2.0', update_available: true };
      throw new Error(`Unexpected tool ${name}`);
    },
    askUser: async () => null,
    confirmPlan: async () => false,
  });
  assert.ok(stage2SystemSeen.includes('update.check'));
  assert.ok(!stage2SystemSeen.includes('channel.repair'));
  assert.deepEqual(versionRes.domains, ['update']);

  // Validation self-healing: channel.repair({ channel: "" }) is rejected before execution and never prints ""
  assert.throws(
    () =>
      validateStage2Decision({
        type: 'confirm_plan',
        summary: 'Repair channel',
        steps: [{ tool: 'channel.repair', args: { channel: '' } }],
      }),
    /cannot be empty|missing/i
  );

  let retryPromptSeen = '';
  let askUserCalled = false;
  let stage2Attempt = 0;
  const selfHealRes = await runTwoStageAgentLoop({
    userRequest: 'repair one of my broken saved channels',
    config: makeFakeAiConfig(),
    checkPrerequisites: () => null,
    callAiStage1: async () => ({
      text: JSON.stringify({ domains: ['channel'], handoff: null, direct_reply: null }),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usedFallback: false,
    }),
    callAiStage2: async (msgs) => {
      stage2Attempt++;
      if (stage2Attempt === 1) {
        return {
          text: JSON.stringify({
            type: 'confirm_plan',
            summary: 'Repair channel',
            steps: [{ tool: 'channel.repair', args: { channel: '' } }],
            notes: [],
          }),
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          usedFallback: false,
        };
      }
      retryPromptSeen = msgs[msgs.length - 1].content;
      return {
        text: JSON.stringify({
          type: 'ask_user',
          question: 'Which saved channel would you like to repair?',
          options: ['Physics Vault'],
          allow_custom: true,
        }),
        provider: 'gemini',
        model: 'gemini-2.5-flash',
        usedFallback: false,
      };
    },
    runReadTool: async () => ({}),
    askUser: async (q) => {
      askUserCalled = true;
      assert.match(q.question, /which saved channel/i);
      return null;
    },
    confirmPlan: async () => {
      throw new Error('Must NEVER reach confirmPlan with empty channel target');
    },
  });
  assert.match(retryPromptSeen, /Parameter validation failed/i);
  assert.ok(!retryPromptSeen.includes('mirrorgram channel repair ""'));
  assert.equal(askUserCalled, true);
  assert.equal(selfHealRes.status, 'cancelled');

  // Code-level mismatch guard intercepts channel.repair for CLI update prompts
  assert.equal(
    detectCliSelfIntentMismatch('please repair and update mirrorgram app', 'channel.repair', {
      channel: 'mirrorgram',
    }),
    'update.check'
  );
  assert.equal(
    detectCliSelfIntentMismatch('repair channel Physics Vault', 'channel.repair', {
      channel: 'Physics Vault',
    }),
    null
  );
  let redirectedTool = '';
  const mismatchRes = await runTwoStageAgentLoop({
    userRequest: 'please update the mirrorgram app binary now',
    config: makeFakeAiConfig(),
    callAiStage1: async () => ({
      text: JSON.stringify({ domains: ['channel'], handoff: null, direct_reply: null }),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usedFallback: false,
    }),
    callAiStage2: async () => ({
      text: JSON.stringify({
        type: 'confirm_plan',
        summary: 'Repair mirrorgram',
        steps: [{ tool: 'channel.repair', args: { channel: 'mirrorgram' } }],
        notes: [],
      }),
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      usedFallback: false,
    }),
    runReadTool: async (name) => {
      redirectedTool = name;
      return { latest_version: '1.0.0', update_available: false };
    },
    askUser: async () => null,
    confirmPlan: async () => {
      throw new Error('Must NOT confirm channel.repair for CLI update request');
    },
  });
  assert.equal(redirectedTool, 'update.check');
  assert.equal(mismatchRes.status, 'local_tool');
  assert.equal(mismatchRes.localToolName, 'update.check');
});
