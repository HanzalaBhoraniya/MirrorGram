import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { getActionByName } from '../src/core/action_registry.ts';
import { MAX_LLM_CALLS_PER_TURN, runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import {
  buildDomainActionPicker,
  buildStage1SystemPrompt,
  buildStage2SystemPrompt,
  isImperativeActionRequest,
  isPassiveDeflectionReply,
} from '../src/core/agent_router.ts';
import { createSessionMemory, isAffirmativeFollowUp } from '../src/core/agent_session.ts';
import type { ResolvedAiConfig } from '../src/core/ai_client.ts';
import { createChatTheme, renderComposerLines, renderStatusStripLine } from '../src/core/chat_ui.ts';
import {
  MissingPrerequisiteError,
  checkPrerequisitesForDomainOrAction,
  detectLocalMissingAccountIntent,
  type LocalPrerequisiteState,
} from '../src/core/prerequisites.ts';
import { stripAnsiText, visibleLength } from '../src/core/progress.ts';

const EMPTY_STATE: LocalPrerequisiteState = {
  activeAccounts: 0,
  savedChannels: 0,
  sourceChannels: 0,
  destChannels: 0,
  contactGroups: 0,
  backupPairs: 0,
  geminiConfigured: true,
  aiArchiveItems: 0,
};

const ONE_ACCOUNT_STATE: LocalPrerequisiteState = {
  ...EMPTY_STATE,
  activeAccounts: 1,
};

const FAKE_AI_CONFIG: ResolvedAiConfig = {
  configured: true,
  sttConfigured: true,
  fallback: null,
  modelMode: 'auto',
  sources: {
    provider: 'default',
    apiKey: 'db',
    model: 'auto',
  },
  chat: {
    provider: 'gemini',
    apiKey: 'AIzaTestKeyForUnitTestsOnly0000000000',
    model: 'gemini-2.5-flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
  stt: {
    provider: 'gemini',
    apiKey: 'AIzaTestKeyForUnitTestsOnly0000000000',
    model: 'gemini-2.5-flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
};

function makeFakeResp(text: string, model = 'gemini-2.5-flash', totalTokens = 120) {
  return {
    text,
    provider: 'gemini' as const,
    model,
    usedFallback: false,
    usage: { inputTokens: 80, outputTokens: 40, thoughtTokens: 0, totalTokens },
  };
}

describe('chat operator contract', () => {
  it('registers channel.import and channel.create as real confirm-tier actions', () => {
    const importAction = getActionByName('channel.import');
    const createAction = getActionByName('channel.create');
    assert.ok(importAction, 'channel.import must be registered');
    assert.ok(createAction, 'channel.create must be registered');
    assert.equal(importAction.domain, 'channel');
    assert.equal(createAction.domain, 'channel');
    assert.equal(importAction.riskTier, 'confirm');
    assert.equal(createAction.riskTier, 'confirm');

    const validImport = importAction.validate({ manual: '@mychannel', role: 'source' });
    assert.equal(validImport.ok, true);
    if (validImport.ok) {
      assert.equal(importAction.buildCommand(validImport.params), 'mirrorgram channel import --manual @mychannel --role source');
    }

    const validCreate = createAction.validate({ title: 'My Backup', source: '@src', count: 2, with_list: true });
    assert.equal(validCreate.ok, true);
    if (validCreate.ok) {
      assert.equal(
        createAction.buildCommand(validCreate.params),
        'mirrorgram channel create --title "My Backup" --source @src --count 2 --with-list'
      );
    }
  });

  it('0 accounts: "Okay, let\'s add a channel" then "Yeah, help me in that." triggers login prereq at 0 tokens', async () => {
    const memory = createSessionMemory();
    let stage1Calls = 0;
    let stage2Calls = 0;
    let askedUser = false;

    const first = await runTwoStageAgentLoop({
      userRequest: "Okay, let's add a channel",
      config: FAKE_AI_CONFIG,
      sessionMemory: memory,
      checkPrerequisites: (target) => checkPrerequisitesForDomainOrAction(target, EMPTY_STATE),
      runReadTool: async () => ({}),
      askUser: async () => {
        askedUser = true;
        return 'test';
      },
      confirmPlan: async () => 'cancel',
      callAiStage1: async () => {
        stage1Calls++;
        return makeFakeResp('{"domains":["channel"],"handoff":null,"direct_reply":null}');
      },
      callAiStage2: async () => {
        stage2Calls++;
        return makeFakeResp('{"type":"direct_reply","message":"Run the channel configuration command in your terminal."}');
      },
    });

    assert.equal(first.status, 'missing_prerequisite');
    assert.equal(first.missingPrerequisite?.key, 'telegram_account');
    assert.equal(first.localFastPath, true);
    assert.equal(askedUser, false, 'Must not ask for channel title/@username/ID before login');
    assert.equal(stage1Calls, 0);
    assert.equal(stage2Calls, 0);

    const second = await runTwoStageAgentLoop({
      userRequest: 'Yeah, help me in that.',
      config: FAKE_AI_CONFIG,
      sessionMemory: memory,
      checkPrerequisites: (target) => checkPrerequisitesForDomainOrAction(target, EMPTY_STATE),
      runReadTool: async () => ({}),
      askUser: async () => {
        askedUser = true;
        return 'test';
      },
      confirmPlan: async () => 'cancel',
      callAiStage1: async () => {
        stage1Calls++;
        return makeFakeResp('{"domains":["channel"],"handoff":null,"direct_reply":null}');
      },
      callAiStage2: async () => {
        stage2Calls++;
        return makeFakeResp('{"type":"direct_reply","message":"You can use the interactive CLI setup."}');
      },
    });

    assert.equal(second.status, 'missing_prerequisite');
    assert.equal(second.missingPrerequisite?.key, 'telegram_account');
    assert.equal(second.localFastPath, true);
    assert.equal(askedUser, false);
    assert.equal(stage1Calls, 0);
    assert.equal(stage2Calls, 0);
  });

  it('detectLocalMissingAccountIntent ignores informational questions and CLI updates', () => {
    assert.equal(detectLocalMissingAccountIntent('what is a channel?', EMPTY_STATE), null);
    assert.equal(detectLocalMissingAccountIntent('how do I add a channel?', EMPTY_STATE), null);
    assert.equal(detectLocalMissingAccountIntent('update mirrorgram', EMPTY_STATE), null);
    const hit = detectLocalMissingAccountIntent("Okay, let's add a channel", EMPTY_STATE);
    assert.equal(hit?.domain, 'channel');
    assert.equal(hit?.error.key, 'telegram_account');
    assert.equal(detectLocalMissingAccountIntent("Okay, let's add a channel", ONE_ACCOUNT_STATE), null);
  });

  it('1 account: anti-deflection guard retries once with nudge, then falls back to channel action picker', async () => {
    const memory = createSessionMemory();
    const seenUserNudges: string[] = [];
    let askedQuestion = '';
    let askedOptions: string[] = [];
    let stage2Calls = 0;

    const res = await runTwoStageAgentLoop({
      userRequest: "Okay, let's add a channel",
      config: FAKE_AI_CONFIG,
      sessionMemory: memory,
      checkPrerequisites: (target) => checkPrerequisitesForDomainOrAction(target, ONE_ACCOUNT_STATE),
      runReadTool: async () => ({}),
      askUser: async (decision) => {
        askedQuestion = decision.question;
        askedOptions = decision.options;
        return decision.options[0] ?? 'Import existing channels';
      },
      confirmPlan: async () => 'run',
      callAiStage1: async () =>
        makeFakeResp('{"domains":["channel"],"handoff":null,"direct_reply":null}'),
      callAiStage2: async (msgs) => {
        stage2Calls++;
        const last = msgs[msgs.length - 1];
        if (last?.role === 'user') seenUserNudges.push(last.content);
        if (stage2Calls <= 2) {
          return makeFakeResp(
            '{"type":"direct_reply","message":"You can run the channel configuration command directly in your terminal."}'
          );
        }
        return makeFakeResp(
          '{"type":"confirm_plan","summary":"Import existing channels","steps":[{"tool":"channel.import","args":{"role":"source"},"warnings":[]}],"notes":[]}'
        );
      },
    });

    assert.equal(res.status, 'confirmed');
    assert.equal(res.plan?.steps[0]?.tool, 'channel.import');
    assert.ok(seenUserNudges.some((m) => /Do not tell the user to run CLI commands manually/i.test(m)));
    assert.match(askedQuestion, /add a channel/i);
    assert.ok(askedOptions.some((o) => o.includes('channel.import')));
    assert.ok(askedOptions.some((o) => o.includes('channel.create')));
  });

  it('affirmative follow-up inherits lastIntent domains and skips Stage 1', async () => {
    const memory = createSessionMemory();
    memory.setLastIntent({ request: "Okay, let's add a channel", domains: ['channel'] });
    assert.equal(isAffirmativeFollowUp('Yeah, help me in that.'), true);
    assert.equal(isImperativeActionRequest("Okay, let's add a channel"), true);
    assert.equal(isImperativeActionRequest('How does channel backup work?'), false);
    assert.equal(
      isPassiveDeflectionReply('You can run the channel configuration command directly in your terminal.'),
      true
    );

    let stage1Calls = 0;
    let askedPicker = false;
    const res = await runTwoStageAgentLoop({
      userRequest: 'Yeah, help me in that.',
      config: FAKE_AI_CONFIG,
      sessionMemory: memory,
      checkPrerequisites: (target) => checkPrerequisitesForDomainOrAction(target, ONE_ACCOUNT_STATE),
      runReadTool: async () => ({}),
      askUser: async (decision) => {
        askedPicker = decision.options.some((o) => o.includes('channel.import'));
        return null;
      },
      confirmPlan: async () => 'cancel',
      callAiStage1: async () => {
        stage1Calls++;
        return makeFakeResp('{"domains":["channel"],"handoff":null,"direct_reply":null}');
      },
      callAiStage2: async () =>
        makeFakeResp('{"type":"direct_reply","message":"Please use the interactive CLI setup."}'),
    });

    assert.equal(stage1Calls, 0, 'Follow-up should reuse inherited domains without re-running Stage 1');
    assert.equal(askedPicker, true);
    assert.equal(res.status, 'cancelled');
    assert.ok(buildDomainActionPicker(['channel'])?.options.length === 3);
  });

  it('mid-tool MissingPrerequisiteError returns missing_prerequisite and stays inside chat', async () => {
    const res = await runTwoStageAgentLoop({
      userRequest: 'list my channels',
      config: FAKE_AI_CONFIG,
      checkPrerequisites: () => null,
      runReadTool: async () => {
        throw new MissingPrerequisiteError('telegram_account', { actionLabel: 'list channels' });
      },
      askUser: async () => null,
      confirmPlan: async () => 'cancel',
    });

    assert.equal(res.status, 'missing_prerequisite');
    assert.equal(res.missingPrerequisite?.key, 'telegram_account');
  });

  it('status strip never clips ~4142 tok and fits within columns - 1 across terminal widths', () => {
    const theme = createChatTheme({ color: true, unicode: true, isTty: true });
    const meta = {
      modelMode: 'auto' as const,
      modelId: 'gemini-3.1-flash-lite',
      sessionTokens: 4142,
      localSavedCount: 0,
    };

    for (const cols of [48, 64, 80, 120]) {
      const status = renderStatusStripLine(meta, cols, theme);
      const plain = stripAnsiText(status);
      assert.ok(visibleLength(status) <= cols - 1, `cols=${cols} overflowed: ${visibleLength(status)} "${plain}"`);
      assert.ok(plain.includes('~4142 tok'), `cols=${cols} clipped token counter: "${plain}"`);

      const composer = renderComposerLines(
        {
          buffer: '',
          cursor: 0,
          focused: true,
          slashOpen: false,
          slashMatches: [],
          slashSelected: 0,
          statusMeta: meta,
        },
        cols,
        theme
      );
      for (const line of composer.lines) {
        assert.ok(
          visibleLength(line) <= cols,
          `composer cols=${cols} overflowed: ${visibleLength(line)} "${stripAnsiText(line)}"`
        );
      }
      assert.ok(!composer.lines.some((l) => /[╭╮╰╯│]/.test(stripAnsiText(l))));
    }
  });

  it('enforces MAX_LLM_CALLS_PER_TURN and surfaces failover activeModel', async () => {
    assert.equal(MAX_LLM_CALLS_PER_TURN, 6);
    let stage2Calls = 0;

    const res = await runTwoStageAgentLoop({
      userRequest: 'list channels with status',
      config: FAKE_AI_CONFIG,
      checkPrerequisites: () => null,
      runReadTool: async () => ({ channels: [] }),
      askUser: async () => null,
      confirmPlan: async () => 'cancel',
      callAiStage1: async () =>
        makeFakeResp('{"domains":["channel"],"handoff":null,"direct_reply":null}', 'gemini-2.5-flash', 90),
      callAiStage2: async () => {
        stage2Calls++;
        return {
          ...makeFakeResp(
            JSON.stringify({
              type: 'call_tool',
              tool: 'channel.list',
              args: { query: `step_${stage2Calls}` },
              thought_summary: 'inspect',
            }),
            'gemini-3.1-flash-lite',
            100
          ),
          failoverFrom: ['gemini-2.5-flash'],
        };
      },
    });

    assert.equal(res.status, 'max_turns');
    assert.equal(stage2Calls, MAX_LLM_CALLS_PER_TURN - 1);
    assert.equal(res.activeModel, 'gemini-3.1-flash-lite');
    assert.equal(res.failoverFrom, 'gemini-2.5-flash');
  });

  it('keeps 0-token fast paths for creator, version, and missing-account add-channel', async () => {
    let aiCalls = 0;
    const failAi = async () => {
      aiCalls++;
      throw new Error('Should not call Gemini');
    };

    const creator = await runTwoStageAgentLoop({
      userRequest: 'who has created you?',
      config: FAKE_AI_CONFIG,
      runReadTool: async () => ({}),
      askUser: async () => null,
      confirmPlan: async () => 'cancel',
      callAiStage1: failAi,
      callAiStage2: failAi,
    });
    assert.equal(creator.status, 'direct_reply');
    assert.equal(creator.localFastPath, true);
    assert.match(creator.directReply || '', /Hanzala Bhoraniya/i);

    const version = await runTwoStageAgentLoop({
      userRequest: 'what is the exact version of mirrorgram',
      config: FAKE_AI_CONFIG,
      runReadTool: async () => ({}),
      askUser: async () => null,
      confirmPlan: async () => 'cancel',
      callAiStage1: failAi,
      callAiStage2: failAi,
    });
    assert.equal(version.status, 'direct_reply');
    assert.equal(version.localFastPath, true);
    assert.match(version.directReply || '', /v\d+\.\d+\.\d+/);

    const addChannel = await runTwoStageAgentLoop({
      userRequest: 'add a channel',
      config: FAKE_AI_CONFIG,
      checkPrerequisites: (target) => checkPrerequisitesForDomainOrAction(target, EMPTY_STATE),
      runReadTool: async () => ({}),
      askUser: async () => null,
      confirmPlan: async () => 'cancel',
      callAiStage1: failAi,
      callAiStage2: failAi,
    });
    assert.equal(addChannel.status, 'missing_prerequisite');
    assert.equal(addChannel.localFastPath, true);
    assert.equal(aiCalls, 0);
  });

  it('prompts enforce the operator contract and ban passive terminal deflections', () => {
    const p1 = buildStage1SystemPrompt({ activeModel: 'gemini-3.1-flash-lite', modelMode: 'auto' });
    const p2 = buildStage2SystemPrompt(['channel'], {
      runtime: { activeModel: 'gemini-3.1-flash-lite', modelMode: 'auto' },
    });
    assert.match(p1, /channel configuration command/i);
    assert.match(p2, /NEVER act as a passive help-doc chatbot/i);
    assert.match(p2, /channel\.import/);
    assert.match(p2, /channel\.create/);

    const doSource = fs.readFileSync(path.join(process.cwd(), 'src/commands/agent/do.ts'), 'utf8');
    assert.match(doSource, /onActiveModelChange/);
  });
});
