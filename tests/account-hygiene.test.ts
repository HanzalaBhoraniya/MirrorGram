import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DOMAIN_SUMMARIES, getActionByName } from '../src/core/action_registry.ts';
import { estimateTokensFromText, runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import {
  ACCOUNT_DECLUTTER_FOLLOW_UP_OPTIONS,
  buildStage1SystemPrompt,
  buildStage2SystemPrompt,
  detectLocalGreetingOrHelp,
  isAccountDeclutterIntent,
} from '../src/core/agent_router.ts';
import type { ResolvedAiConfig } from '../src/core/ai_client.ts';
import { planNeedsDestructivePreview, shouldConfirmPlan } from '../src/core/execution_mode.ts';
import type { RawDialogLike } from '../src/core/qol.ts';
import { auditDialogsList, resolveArchiveFolderId } from '../src/core/tg_primitives.ts';
import { execTsxSync } from './helpers/tsx.ts';

const FAKE_AI_CONFIG: ResolvedAiConfig = {
  modelMode: 'manual',
  chat: {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    apiKey: 'AIzaSyFakeTestKey123456',
    baseUrl: 'https://example.invalid',
  },
  fallback: null,
  stt: {
    provider: 'gemini',
    apiKey: '',
    model: '',
    baseUrl: '',
  },
  configured: true,
  sttConfigured: false,
  sources: {
    provider: 'test',
    apiKey: 'test',
    model: 'test',
  },
};

function makeChannelDialog(params: {
  id: string;
  title: string;
  username?: string;
  unreadCount: number;
  muted?: boolean;
  folderId?: number;
  lastDateSec: number;
  megagroup?: boolean;
}): RawDialogLike {
  return {
    id: params.id,
    title: params.title,
    unreadCount: params.unreadCount,
    folderId: params.folderId ?? 0,
    isChannel: !params.megagroup,
    isGroup: Boolean(params.megagroup),
    entity: {
      className: 'Channel',
      id: params.id.replace(/^-100/, ''),
      title: params.title,
      username: params.username ?? null,
      megagroup: Boolean(params.megagroup),
      broadcast: !params.megagroup,
    },
    dialog: {
      folderId: params.folderId ?? 0,
      topMessage: 999,
      notifySettings: {
        muteUntil: params.muted ? 2147483647 : 0,
      },
    },
    message: {
      id: 999,
      date: params.lastDateSec,
      message: 'Latest post',
    },
  };
}

test('account-declutter intent routes to chat.audit_dialogs first and never proposes clean.service/my_messages', async () => {
  const prompt = 'help me find out the channels that just keep posting posts and they are quite messy and clearn up the account';
  assert.equal(isAccountDeclutterIntent(prompt), true);

  let aiCalls = 0;
  const calledTools: string[] = [];
  const res = await runTwoStageAgentLoop({
    userRequest: prompt,
    config: FAKE_AI_CONFIG,
    nonInteractive: true,
    checkPrerequisites: () => null,
    callAiStage1: async () => {
      aiCalls++;
      throw new Error('Stage 1 should not run when discover-first account audit triggers');
    },
    callAiStage2: async () => {
      aiCalls++;
      throw new Error('Stage 2 should not run during initial audit discovery');
    },
    runReadTool: async (toolName) => {
      calledTools.push(toolName);
      return {
        totalScanned: 2,
        unmutedNoisyCount: 1,
        highUnreadCount: 1,
        inactiveCount: 0,
        archivedCount: 0,
        dialogs: [
          {
            id: '-100111',
            title: 'Daily Promo Hub',
            username: 'dailypromo',
            type: 'channel',
            unreadCount: 1420,
            isMuted: false,
            isArchived: false,
            lastMessageAgeDays: 0,
            estimatedPostsPerDay: 35,
            isSavedInDb: false,
          },
        ],
        summaryLines: ['1. Daily Promo Hub (@dailypromo) — 1,420 unread · unmuted · ~35 posts/day [channel]'],
      };
    },
    askUser: async () => null,
    confirmPlan: async () => 'cancel',
  });

  assert.equal(aiCalls, 0);
  assert.deepEqual(calledTools, ['chat.audit_dialogs']);
  assert.equal(res.status, 'needs_input');
  assert.deepEqual(res.domains, ['chat', 'inbox']);
  assert.deepEqual(res.needsInput?.options, [...ACCOUNT_DECLUTTER_FOLLOW_UP_OPTIONS]);
  assert.ok(res.needsInput?.question.includes('Daily Promo Hub'));
  const combined = `${res.needsInput?.question}\n${(res.needsInput?.options ?? []).join('\n')}`;
  assert.equal(/clean service messages/i.test(combined), false);
  assert.equal(/bulk delete my own messages/i.test(combined), false);
});

test('domain descriptions and prompts disambiguate clean vs chat.audit_dialogs vs channel.list', () => {
  const cleanSummary = DOMAIN_SUMMARIES.find((d) => d.domain === 'clean')?.summary ?? '';
  const channelSummary = DOMAIN_SUMMARIES.find((d) => d.domain === 'channel')?.summary ?? '';
  const chatSummary = DOMAIN_SUMMARIES.find((d) => d.domain === 'chat')?.summary ?? '';
  assert.match(cleanSummary, /Does NOT find, mute, archive/i);
  assert.match(channelSummary, /tele_manager\.db/);
  assert.match(channelSummary, /chat\.audit_dialogs/);
  assert.match(chatSummary, /chat\.audit_dialogs/);
  assert.match(buildStage1SystemPrompt(), /chat,inbox \(NEVER clean\)/);
  assert.match(buildStage2SystemPrompt(['chat', 'inbox']), /DISCOVER FIRST for account cleanup/i);
});

test('auditDialogsList ranks unmuted high-unread/high-velocity channels first, marks isSavedInDb, and stays compact', () => {
  const nowSec = 1_700_000_000;
  const dialogs: RawDialogLike[] = [
    makeChannelDialog({
      id: '-100101',
      title: 'Daily Promo Hub',
      username: 'dailypromo',
      unreadCount: 1420,
      muted: false,
      lastDateSec: nowSec - 600,
    }),
    makeChannelDialog({
      id: '-100102',
      title: 'Quiet Backup Channel',
      username: 'mybackup',
      unreadCount: 2,
      muted: true,
      lastDateSec: nowSec - 45 * 86400,
    }),
    makeChannelDialog({
      id: '-100103',
      title: 'Muted Spam Feed',
      unreadCount: 900,
      muted: true,
      lastDateSec: nowSec - 1200,
    }),
    makeChannelDialog({
      id: '-100104',
      title: 'Already Archived Channel',
      unreadCount: 5000,
      muted: false,
      folderId: 1,
      lastDateSec: nowSec - 300,
    }),
  ];

  const postsPerDay = new Map<string, number>([
    ['-100101', 35],
    ['-100103', 20],
  ]);

  const res = auditDialogsList(dialogs, {
    nowSec,
    filter: 'channels',
    sortBy: 'noise',
    includeArchived: false,
    savedChannelIds: ['-100102'],
    postsPerDayById: postsPerDay,
  });

  assert.equal(res.totalScanned, 4);
  assert.equal(res.archivedCount, 1);
  assert.equal(res.dialogs.length, 3, 'archived channel should be excluded when includeArchived=false');
  assert.equal(res.dialogs[0].id, '-100101');
  assert.equal(res.dialogs[0].isSavedInDb, false);
  assert.equal(res.dialogs[0].estimatedPostsPerDay, 35);
  assert.equal(res.dialogs.find((d) => d.id === '-100102')?.isSavedInDb, true);
  assert.match(res.summaryLines[0], /^1\. Daily Promo Hub \(@dailypromo\) — 1,420 unread · unmuted · ~35 posts\/day \[channel\]$/);
  assert.ok(estimateTokensFromText(JSON.stringify(res)) < 1500);
});

test('chat.archive uses folderId 1/0 and rejects empty peer lists in validate()', async () => {
  const archiveDef = getActionByName('chat.archive');
  assert.ok(archiveDef);
  assert.equal(archiveDef.riskTier, 'confirm');
  assert.equal(archiveDef.validate({ peers: [] }).ok, false);
  assert.equal(archiveDef.validate({ peers: ['   '] }).ok, false);
  assert.equal(archiveDef.validate({}).ok, false);
  assert.equal(archiveDef.validate({ peers: ['-100111', '-100222'], archive: true }).ok, true);

  const muteDef = getActionByName('inbox.mute');
  assert.ok(muteDef);
  assert.equal(muteDef.validate({ peers: [] }).ok, false);

  const folderDef = getActionByName('chat.folder');
  assert.ok(folderDef);
  assert.equal(folderDef.validate({ peers: [], folder_id: 2 }).ok, false);

  assert.equal(resolveArchiveFolderId(true), 1);
  assert.equal(resolveArchiveFolderId(undefined), 1);
  assert.equal(resolveArchiveFolderId(false), 0);
  assert.equal(archiveDef.buildCommand({ peer: '-100111', archive: true }).includes('--archive'), true);
  assert.equal(archiveDef.buildCommand({ peer: '-100111', archive: false }).includes('--unarchive'), true);

  // Verify live EditPeerFolders uses folderId 1 (archive) and 0 (unarchive) with an isolated temp DB
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-archive-'));
  try {
    const script = `
      import assert from 'node:assert/strict';
      import { Api } from 'telegram';
      import { initializeCoreStorage, db } from '${path.join(process.cwd(), 'src/core/db.ts').replace(/\\/g, '/')}';
      import { archivePeersInAccount } from '${path.join(process.cwd(), 'src/core/tg_primitives.ts').replace(/\\/g, '/')}';
      await initializeCoreStorage();
      db.upsertAccount({
        phone: '+15550009999',
        api_id: 12345,
        api_hash: '0123456789abcdef0123456789abcdef',
        session_string: 'dummy-session',
        first_name: 'Test',
        username: 'tester',
        account_status: 'active',
      });
      const seenFolderIds = [];
      const fakeClient = {
        getEntity: async (q) => ({ className: 'Channel', id: q.replace(/^-100/, ''), title: 'Ch ' + q }),
        getInputEntity: async (e) => new Api.InputPeerChannel({ channelId: BigInt(e.id), accessHash: BigInt(1) }),
        invoke: async (req) => {
          if (req instanceof Api.folders.EditPeerFolders) {
            for (const fp of req.folderPeers) seenFolderIds.push(Number(fp.folderId));
          }
          return {};
        },
        disconnect: async () => {},
      };
      const pool = new Map([['+15550009999', fakeClient]]);
      const dry = await archivePeersInAccount({ peer: '-100111', archive: true }, pool, true);
      assert.equal(dry.dry_run, true);
      assert.equal(dry.folder_id, 1);
      assert.equal(seenFolderIds.length, 0);

      const arch = await archivePeersInAccount({ peers: ['-100111', '-100222'], archive: true }, pool, false);
      assert.equal(arch.folder_id, 1);
      assert.equal(arch.updated, 2);
      const unarch = await archivePeersInAccount({ peer: '-100111', archive: false }, pool, false);
      assert.equal(unarch.folder_id, 0);
      assert.deepEqual(seenFolderIds, [1, 1, 0]);
      console.log('ARCHIVE_FOLDER_OK');
    `;
    const out = execTsxSync(['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        TELEGRAM_STUDIO_DATA_DIR: tmpDir,
        MIRRORGRAM_MASTER_KEY: '',
        GEMINI_API_KEY: '',
        GOOGLE_API_KEY: '',
        MIRRORGRAM_AI_KEY: '',
      },
      encoding: 'utf8',
    });
    assert.match(String(out), /ARCHIVE_FOLDER_OK/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('chat.leave stays destructive and enforces dry-run preview in ask and smart modes', () => {
  const leaveDef = getActionByName('chat.leave');
  assert.ok(leaveDef);
  assert.equal(leaveDef.riskTier, 'destructive');
  const leavePlan = {
    type: 'confirm_plan' as const,
    summary: 'Leave Daily Promo Hub (-100111)',
    steps: [
      {
        tool: 'chat.leave',
        domain: 'chat' as const,
        riskTier: 'destructive' as const,
        status: 'core' as const,
        params: { peer: '-100111' },
        equivalent_command: 'mirrorgram chat leave -p -100111 --dry-run',
        warnings: [],
      },
    ],
    notes: [],
  };
  assert.equal(shouldConfirmPlan(leavePlan, 'ask'), true);
  assert.equal(shouldConfirmPlan(leavePlan, 'smart'), true);
  assert.equal(planNeedsDestructivePreview(leavePlan, 'ask'), true);
  assert.equal(planNeedsDestructivePreview(leavePlan, 'smart'), true);
});

test('explicit in-chat message cleanup requests are NOT captured as account-declutter intents', () => {
  assert.equal(isAccountDeclutterIntent('delete join/leave service messages in DevGroup'), false);
  assert.equal(isAccountDeclutterIntent('bulk delete my messages older than 30 days'), false);
  assert.equal(isAccountDeclutterIntent('remove dead account DMs'), false);
});

test('alive/ping fast-path returns 0-token reply without hijacking real commands', async () => {
  for (const ping of [
    'hey, are you alive',
    'are you alive?',
    'you there',
    'u there?',
    'still there',
    'ping',
    'wake up',
    'sup',
  ]) {
    const reply = detectLocalGreetingOrHelp(ping);
    assert.ok(reply, `expected local reply for "${ping}"`);
  }

  let aiCalls = 0;
  const loopRes = await runTwoStageAgentLoop({
    userRequest: 'hey, are you alive',
    config: FAKE_AI_CONFIG,
    callAiStage1: async () => {
      aiCalls++;
      throw new Error('must not call Gemini');
    },
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => 'cancel',
  });
  assert.equal(loopRes.status, 'direct_reply');
  assert.equal(loopRes.localFastPath, true);
  assert.equal(aiCalls, 0);

  assert.equal(detectLocalGreetingOrHelp('hey, backup Physics Vault'), null);
  assert.equal(detectLocalGreetingOrHelp('are you alive enough to check unreads'), null);
});
