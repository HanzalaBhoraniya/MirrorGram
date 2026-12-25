import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { handleChatPrerequisiteRemediation } from '../src/commands/agent/do.ts';
import type { ActionDomain } from '../src/core/action_registry.ts';
import { runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import { createSessionMemory } from '../src/core/agent_session.ts';
import type { ResolvedAiConfig } from '../src/core/ai_client.ts';
import {
  MissingPrerequisiteError,
  checkPrerequisitesForDomainOrAction,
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

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.name.endsWith('.ts')) {
      out.push(full);
    }
  }
  return out;
}

describe('chat error boundary & structural contracts', () => {
  it('ensures zero process.exit() calls exist inside command/core action handlers', () => {
    const files = [
      ...walkTsFiles(path.resolve('src/commands')),
      ...walkTsFiles(path.resolve('src/core')),
    ];
    const allowed = new Set([path.resolve('src/core/terminal_caps.ts')]);
    const offenders: string[] = [];

    for (const file of files) {
      if (allowed.has(file)) continue;
      const content = fs.readFileSync(file, 'utf8');
      if (/\bprocess\.exit\s*\(/.test(content)) {
        offenders.push(path.relative(process.cwd(), file));
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `Found forbidden process.exit() in handler/core files: ${offenders.join(', ')}`
    );
  });

  it('blocks "Okay, I want to add a channel" with telegram_account BEFORE asking for channel title/@username/ID', async () => {
    const memory = createSessionMemory();
    let stage2Called = false;
    let askUserCalled = false;

    const result = await runTwoStageAgentLoop({
      userRequest: 'Okay, I want to add a channel',
      config: FAKE_AI_CONFIG,
      sessionMemory: memory,
      checkPrerequisites: (target) => checkPrerequisitesForDomainOrAction(target, EMPTY_STATE),
      callAiStage1: async () => ({
        text: JSON.stringify({ domains: ['channel'], handoff: null, direct_reply: null }),
        model: 'gemini-2.5-flash',
        provider: 'gemini',
        usedFallback: false,
      }),
      callAiStage2: async () => {
        stage2Called = true;
        return {
          text: JSON.stringify({
            type: 'ask_user',
            question: 'Please provide the title, @username, or ID of the channel.',
            options: [],
            allow_custom: true,
          }),
          model: 'gemini-2.5-flash',
          provider: 'gemini',
          usedFallback: false,
        };
      },
      runReadTool: async () => ({}),
      askUser: async () => {
        askUserCalled = true;
        return null;
      },
      confirmPlan: async () => false,
    });

    assert.equal(stage2Called, false, 'Stage 2 must NOT run when telegram_account is missing');
    assert.equal(askUserCalled, false, 'ask_user must NOT ask for channel title before login');
    assert.equal(result.status, 'missing_prerequisite');
    assert.equal(result.missingPrerequisite?.key, 'telegram_account');
    assert.equal(memory.getPendingIntent()?.request, 'Okay, I want to add a channel');
    assert.equal(memory.getPendingIntent()?.missingKey, 'telegram_account');
  });

  it('returns missing_prerequisite across the entire empty-DB domain matrix and preserves pendingIntent', async () => {
    const matrix: ActionDomain[] = [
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

    for (const domain of matrix) {
      const memory = createSessionMemory();
      const request = `perform ${domain} operation`;
      const res = await runTwoStageAgentLoop({
        userRequest: request,
        config: FAKE_AI_CONFIG,
        sessionMemory: memory,
        checkPrerequisites: (target) => checkPrerequisitesForDomainOrAction(target, EMPTY_STATE),
        callAiStage1: async () => ({
          text: JSON.stringify({ domains: [domain], handoff: null, direct_reply: null }),
          model: 'gemini-2.5-flash',
          provider: 'gemini',
          usedFallback: false,
        }),
        callAiStage2: async () => {
          throw new Error(`Stage 2 should not run for unauthenticated domain ${domain}`);
        },
        runReadTool: async () => ({}),
        askUser: async () => null,
        confirmPlan: async () => false,
      });

      assert.equal(res.status, 'missing_prerequisite', `Domain ${domain} should pause cleanly`);
      assert.equal(res.missingPrerequisite?.key, 'telegram_account');
      assert.equal(memory.getPendingIntent()?.request, request);
    }
  });

  it('catches mid-tool runtime legacy "No active Telegram accounts found" error inside the loop', async () => {
    const memory = createSessionMemory();
    const res = await runTwoStageAgentLoop({
      userRequest: 'check my unread messages',
      config: FAKE_AI_CONFIG,
      sessionMemory: memory,
      checkPrerequisites: () => null, // Simulate race / preflight bypass
      runReadTool: async () => {
        throw new Error('No active Telegram accounts found. Run `mirrorgram auth login` first.');
      },
      askUser: async () => null,
      confirmPlan: async () => false,
    });

    assert.equal(res.status, 'missing_prerequisite');
    assert.equal(res.missingPrerequisite?.key, 'telegram_account');
    assert.equal(memory.getPendingIntent()?.request, 'check my unread messages');
  });

  it('remediates telegram_account -> chains saved_channel -> resumes pendingIntent inside chat', async () => {
    const memory = createSessionMemory();
    memory.setPendingIntent({
      request: 'repair my channel',
      actionLabel: 'repair that channel',
      missingKey: 'telegram_account',
    });

    const ranCommands: string[] = [];
    const promptTitles: string[] = [];
    const choiceQueue = [
      0, // Yes, Add Telegram account
      0, // Yes, Import saved channels (chained prerequisite!)
      0, // Yes, continue to repair that channel
    ];

    const resumed = await handleChatPrerequisiteRemediation({
      err: new MissingPrerequisiteError('telegram_account', { actionLabel: 'repair that channel' }),
      sessionMemory: memory,
      chatUi: {
        askChoice: async (params) => {
          promptTitles.push(params.title);
          const idx = choiceQueue.shift() ?? 0;
          return { type: 'selected', index: idx, value: params.options[idx] };
        },
        copyText: () => ({ ok: true, method: 'native' }),
        onStatus: () => {},
        onError: () => {},
        withSuspendedRawMode: async (fn) => await fn(),
      },
      runSubcommand: async (argv) => {
        ranCommands.push(argv.join(' '));
      },
      recheckPrerequisite: (_actionLabel, currentErr) => {
        if (currentErr.key === 'telegram_account') {
          return new MissingPrerequisiteError('saved_channel', {
            actionLabel: 'repair that channel',
          });
        }
        return null;
      },
    });

    assert.deepEqual(ranCommands, ['auth login', 'channel import']);
    assert.equal(promptTitles.length, 3);
    assert.match(promptTitles[0], /don't have any Telegram account logged in/i);
    assert.match(promptTitles[1], /don't have any saved channels/i);
    assert.match(promptTitles[2], /Ready to continue to repair that channel/i);
    assert.equal(resumed, 'repair my channel');
    assert.equal(memory.getPendingIntent(), null);
  });

  it('keeps chat alive on copy CLI command and returns null without losing session', async () => {
    const memory = createSessionMemory();
    memory.setPendingIntent({
      request: 'add a channel',
      actionLabel: 'add a channel',
      missingKey: 'telegram_account',
    });

    let copied = '';
    const statuses: string[] = [];
    const resumed = await handleChatPrerequisiteRemediation({
      err: new MissingPrerequisiteError('telegram_account', { actionLabel: 'add a channel' }),
      sessionMemory: memory,
      chatUi: {
        askChoice: async (params) => ({ type: 'selected', index: 1, value: params.options[1] }),
        copyText: (text) => {
          copied = text;
          return { ok: true, method: 'native' };
        },
        onStatus: (text) => statuses.push(text),
        onError: () => {},
        withSuspendedRawMode: async (fn) => await fn(),
      },
      runSubcommand: async () => {
        throw new Error('Should not execute subcommand when copying CLI command');
      },
    });

    assert.equal(resumed, null);
    assert.equal(copied, 'mirrorgram auth login');
    assert.ok(statuses.some((s) => s.includes('mirrorgram auth login')));
  });
});
