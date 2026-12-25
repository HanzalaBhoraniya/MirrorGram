import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildCompactFeatureInventory,
  type ActionDomain,
} from '../src/core/action_registry.ts';
import {
  buildStage1SystemPrompt,
  buildStage2SystemPrompt,
  detectLocalGreetingOrHelp,
  isExploratoryOrMetaQuestion,
} from '../src/core/agent_router.ts';
import { runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import { createSessionMemory } from '../src/core/agent_session.ts';
import type { ResolvedAiConfig } from '../src/core/ai_client.ts';
import {
  MissingPrerequisiteError,
  buildPrerequisitePrompt,
  checkPrerequisitesForDomainOrAction,
  isMissingPrerequisiteError,
  type LocalPrerequisiteState,
} from '../src/core/prerequisites.ts';

const EMPTY_STATE: LocalPrerequisiteState = {
  activeAccounts: 0,
  savedChannels: 0,
  sourceChannels: 0,
  destChannels: 0,
  contactGroups: 0,
  backupPairs: 0,
  geminiConfigured: false,
  aiArchiveItems: 0,
};

const LOGGED_IN_EMPTY_DB: LocalPrerequisiteState = {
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

describe('prerequisites gatekeeper', () => {
  it('returns telegram_account for empty DB across all Telegram-dependent domains', () => {
    const domains: ActionDomain[] = [
      'channel',
      'backup',
      'download',
      'inbox',
      'export',
      'schedule',
      'broadcast',
      'clean',
      'msg',
    ];
    for (const domain of domains) {
      const err = checkPrerequisitesForDomainOrAction(
        { domains: [domain], userRequest: `run ${domain} task` },
        EMPTY_STATE
      );
      assert.ok(err instanceof MissingPrerequisiteError, `Expected error for domain ${domain}`);
      assert.equal(err.key, 'telegram_account');
      assert.equal(err.remediationCommand, 'mirrorgram auth login');
    }
  });

  it('allows local-only read actions and bare "list channels" with zero Telegram accounts', () => {
    assert.equal(
      checkPrerequisitesForDomainOrAction({ tool: 'channel.list', domains: ['channel'] }, EMPTY_STATE),
      null
    );
    assert.equal(
      checkPrerequisitesForDomainOrAction({ domains: ['channel'], userRequest: 'list channels' }, EMPTY_STATE),
      null
    );
    assert.equal(
      checkPrerequisitesForDomainOrAction({ domains: ['audit'] }, EMPTY_STATE),
      null
    );
    assert.equal(
      checkPrerequisitesForDomainOrAction({ domains: ['update'] }, EMPTY_STATE),
      null
    );
  });

  it('chains secondary prerequisites after Telegram account is connected', () => {
    const repairErr = checkPrerequisitesForDomainOrAction(
      { domains: ['channel'], tool: 'channel.repair' },
      LOGGED_IN_EMPTY_DB
    );
    assert.equal(repairErr?.key, 'saved_channel');
    assert.equal(repairErr?.remediationCommand, 'mirrorgram channel import');

    const syncErr = checkPrerequisitesForDomainOrAction(
      { domains: ['backup'], tool: 'backup.sync' },
      LOGGED_IN_EMPTY_DB
    );
    assert.equal(syncErr?.key, 'backup_cursor');

    const broadcastErr = checkPrerequisitesForDomainOrAction(
      { domains: ['broadcast'], tool: 'broadcast.run' },
      LOGGED_IN_EMPTY_DB
    );
    assert.equal(broadcastErr?.key, 'contact_group');

    const askErr = checkPrerequisitesForDomainOrAction(
      { domains: ['ai'], tool: 'ai.ask' },
      LOGGED_IN_EMPTY_DB
    );
    assert.equal(askErr?.key, 'ai_index');

    const digestErr = checkPrerequisitesForDomainOrAction(
      { domains: ['ai'], tool: 'ai.digest' },
      LOGGED_IN_EMPTY_DB
    );
    assert.equal(digestErr?.key, 'gemini_key');
  });

  it('maps legacy raw prerequisite error strings into typed MissingPrerequisiteError', () => {
    const mapped = isMissingPrerequisiteError(
      new Error('No active Telegram accounts found. Run `mirrorgram auth login` first.'),
      'add a channel'
    );
    assert.ok(mapped instanceof MissingPrerequisiteError);
    assert.equal(mapped.key, 'telegram_account');
    assert.equal(mapped.actionLabel, 'add a channel');

    const prompt = buildPrerequisitePrompt(mapped);
    assert.match(prompt.title, /add a channel/i);
    assert.equal(prompt.options.length, 3);
    assert.match(prompt.options[0], /auth login/);
    assert.equal(prompt.options[1], 'Copy CLI command');
    assert.equal(prompt.options[2], 'No, cancel');
  });
});

describe('installed feature inventory & anti-hallucination', () => {
  it('auto-generates compact inventory containing digest, index, and ask', () => {
    const inventory = buildCompactFeatureInventory();
    assert.match(inventory, /\bai:.*digest/);
    assert.match(inventory, /\bai:.*index/);
    assert.match(inventory, /\bai:.*ask/);
    assert.match(inventory, /\bchannel:.*list/);
    assert.match(inventory, /\bchannel:.*import/);
    assert.match(inventory, /\bchannel:.*create/);
    assert.match(inventory, /\bupdate:.*check/);
  });

  it('detects exploratory/meta questions and injects [INSTALLED FEATURES] into prompts', () => {
    assert.equal(isExploratoryOrMetaQuestion('what is missing in MirrorGram?'), true);
    assert.equal(isExploratoryOrMetaQuestion('what features should we add next?'), true);
    assert.equal(isExploratoryOrMetaQuestion('compare with manual menu'), true);
    assert.equal(isExploratoryOrMetaQuestion('download videos from #1 to #5'), false);

    const s1 = buildStage1SystemPrompt({ version: '1.0.12' }, { includeInventory: true });
    assert.match(s1, /\[INSTALLED FEATURES\]/);
    assert.match(s1, /\bdigest\b/);
    assert.match(s1, /\bindex\b/);
    assert.match(s1, /\bask\b/);

    const s2 = buildStage2SystemPrompt(['ai'], {
      runtime: { version: '1.0.12' },
      includeInventory: true,
    });
    assert.match(s2, /\[INSTALLED FEATURES\]/);
    assert.match(s2, /Anti-hallucination/);
  });
});

describe('0-token local identity & version fast-paths', () => {
  it('matches expanded creator, version, and identity phrasings without hitting Gemini', async () => {
    const runtime = {
      version: '1.0.12',
      activeModel: 'gemini-2.5-flash',
      modelMode: 'auto' as const,
    };

    for (const q of [
      'who has created you?',
      "who's the creator?",
      'who made mirrorgram?',
      'creator',
    ]) {
      const reply = detectLocalGreetingOrHelp(q, runtime);
      assert.ok(reply, `Expected local reply for "${q}"`);
      assert.match(reply, /Hanzala Bhoraniya/);
    }

    for (const q of [
      'Hey, what is the exact version of mirrorgram',
      'what version am I on?',
      'version',
      'v',
    ]) {
      const reply = detectLocalGreetingOrHelp(q, runtime);
      assert.ok(reply, `Expected local version reply for "${q}"`);
      assert.match(reply, /v1\.0\.12/);
    }

    // Must NOT hijack update queries into static version string
    assert.equal(detectLocalGreetingOrHelp('is there a newer version available?', runtime), null);

    // Verify 0 Gemini calls and SessionMemory turn recording
    const memory = createSessionMemory();
    let aiCalls = 0;
    const res = await runTwoStageAgentLoop({
      userRequest: 'Hey, what is the exact version of mirrorgram',
      config: FAKE_AI_CONFIG,
      sessionMemory: memory,
      callAiStage1: async () => {
        aiCalls++;
        throw new Error('Should not call Stage 1 AI');
      },
      runReadTool: async () => ({}),
      askUser: async () => null,
      confirmPlan: async () => false,
    });

    assert.equal(aiCalls, 0);
    assert.equal(res.status, 'direct_reply');
    assert.equal(res.localFastPath, true);
    assert.match(res.directReply || '', /v\d+\.\d+\.\d+/);
    assert.equal(memory.turns.length, 2);
  });
});
