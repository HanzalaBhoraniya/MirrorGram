import assert from 'node:assert/strict';
import test from 'node:test';
import { getActionByName } from '../src/core/action_registry.ts';
import { estimateTokensFromText, runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import {
  detectLocalReadOnlyOneLiner,
  isSessionRecallRequest,
} from '../src/core/agent_router.ts';
import {
  SessionMemory,
  MAX_RECALL_BROAD_TOKENS,
  MAX_RECALL_TARGETED_TOKENS,
  MAX_SESSION_TOKENS,
  type SessionRecallResult,
} from '../src/core/agent_session.ts';
import type { AiChatResponse, ResolvedAiConfig } from '../src/core/ai_client.ts';
import { getAppControlById, matchDirectAppControlIntent } from '../src/core/app_controls.ts';
import {
  createChatTheme,
  renderStatusStripLine,
} from '../src/core/chat_ui.ts';
import { createByteProgress, stripAnsiText, visibleLength } from '../src/core/progress.ts';

function makeFakeConfig(): ResolvedAiConfig {
  return {
    modelMode: 'auto',
    chat: {
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      apiKey: 'AIzaTestFakeKey12345678901234567890',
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
}

function populate12TurnCourseSession(memory: SessionMemory): void {
  // Turn 1: greeting
  memory.recordTurn('hey', "Hi! I'm MirrorGram AI Assistant.");
  // Turn 2: start thumbnail post (#123632) — falls outside the 6-exchange hot window by Turn 10+!
  memory.recordTurn(
    'This is the start thumbnail post https://t.me/c/2625930318/123632 ("STAGE Academy By Vinh Giang Updated Courses")',
    'Saved reference to start thumbnail post #123632 for STAGE Academy By Vinh Giang Updated Courses.'
  );
  // Turns 3..9: unrelated prompts pushing #123632 completely out of the 6-exchange hot window
  memory.recordTurn('update the mirrorgram', 'MirrorGram is up to date (v1.0.17).');
  memory.recordTurn('hey, are you alive', "Yes, I'm online and ready!");
  memory.recordTurn('what can you do', 'I can list channels, download ranges, backup, catalog, and export.');
  memory.recordTurn('list channels', 'Listed 2 saved channels: Archive, Backup.');
  memory.recordTurn('check ai status', 'Gemini status: Auto mode (gemini-3.5-flash-lite).');
  memory.recordTurn('show logs', 'Recent logs look healthy with zero errors.');
  memory.recordTurn('verify db', 'SQLite database integrity check: ok.');
  // Turn 10: ending video post (#123779)
  memory.recordTurn(
    "This is the ending video post https://t.me/c/2625930318/123779 ('147. This is hello not goodbye.mp4')",
    "Noted ending video post #123779 ('147. This is hello not goodbye.mp4')."
  );
}

test('12-turn SessionMemory recalls #123632 for typoed "start thumnail post link" without conflating #123779', async () => {
  const memory = new SessionMemory();
  populate12TurnCourseSession(memory);

  // Confirm #123632 fell out of the hot window, while hot window stays within budget
  const hotContext = memory.formatContextBlock();
  assert.equal(hotContext.includes('123632'), false, '#123632 must have aged out of hot window');
  assert.ok(hotContext.includes('123779'), '#123779 should still be in hot window');
  assert.ok(memory.estimatedTokens() <= MAX_SESSION_TOKENS);

  // Turn 11: normal operational prompt ("list channels") must NOT include cold archive
  let capturedStage1Prompt = '';
  const listRes = await runTwoStageAgentLoop({
    userRequest: 'show me details about my channel archive',
    config: makeFakeConfig(),
    sessionMemory: memory,
    dryRun: true,
    callAiStage1: async (msgs): Promise<AiChatResponse> => {
      capturedStage1Prompt = msgs.map((m) => m.content).join('\n');
      return {
        text: JSON.stringify({ domains: [], handoff: null, direct_reply: 'Checked.' }),
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        usedFallback: false,
      };
    },
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => 'cancel',
  });
  assert.equal(listRes.status, 'direct_reply');
  assert.equal(
    capturedStage1Prompt.includes('123632'),
    false,
    'Normal turns must NOT inject cold archive entries (0 extra archive tokens)'
  );
  assert.ok(
    estimateTokensFromText(memory.formatContextBlock()) <= MAX_SESSION_TOKENS,
    'Hot window budget must remain strictly bounded'
  );

  // Turn 12: recall with typo "thumnail" must invoke session.recall and return #123632, NOT #123779
  const recallQuery = 'does you also remember the start thumnail post link';
  assert.equal(isSessionRecallRequest(recallQuery), true);

  let llmCallsOnRecall = 0;
  const recallLoopRes = await runTwoStageAgentLoop({
    userRequest: recallQuery,
    config: makeFakeConfig(),
    sessionMemory: memory,
    dryRun: true,
    callAiStage1: async (): Promise<AiChatResponse> => {
      llmCallsOnRecall++;
      throw new Error('Should not need Stage 1 LLM call for direct session recall');
    },
    runReadTool: async () => {
      throw new Error('session.recall must never hit network/runReadTool');
    },
    askUser: async () => null,
    confirmPlan: async () => 'cancel',
  });

  assert.equal(llmCallsOnRecall, 0);
  assert.equal(recallLoopRes.status, 'local_tool');
  assert.equal(recallLoopRes.localToolName, 'session.recall');
  assert.equal(recallLoopRes.localFastPath, true);

  const recallOut = recallLoopRes.localToolResult as SessionRecallResult;
  assert.equal(recallOut.found, true);
  assert.ok(
    recallOut.matches.some((m) => m.value === 'https://t.me/c/2625930318/123632'),
    `Expected #123632 link in matches, got: ${JSON.stringify(recallOut.matches)}`
  );
  assert.equal(
    recallOut.matches.some((m) => m.value.includes('123779')),
    false,
    'Must NOT conflate/substitute ending link #123779 when asked for start thumbnail'
  );
  assert.ok(
    recallOut.turns.every((t) => !t.text.includes('123779')),
    'Must NOT return #123779 turn snippet for start thumbnail query'
  );
  assert.ok(
    estimateTokensFromText(JSON.stringify(recallOut)) <= MAX_RECALL_TARGETED_TOKENS,
    `Targeted recall exceeded token cap: ${estimateTokensFromText(JSON.stringify(recallOut))}`
  );

  // Unmentioned item must return empty hits (no conflation with #123779)
  const missing = memory.recall({ query: 'what was the coupon code I shared?' });
  assert.equal(missing.found, false);
  assert.equal(missing.matches.length, 0);
  assert.equal(missing.turns.length, 0);

  // Broad recap returns compact structured summary within budget
  const recap = memory.recall({ query: 'what do you remember of this conversation?' });
  assert.equal(recap.mode, 'recap');
  assert.equal(recap.found, true);
  assert.ok(recap.recap);
  assert.ok(recap.recap.links.some((l) => l.value.includes('123632')));
  assert.ok(recap.recap.links.some((l) => l.value.includes('123779')));
  assert.ok(
    estimateTokensFromText(JSON.stringify(recap)) <= MAX_RECALL_BROAD_TOKENS,
    `Broad recap exceeded token cap: ${estimateTokensFromText(JSON.stringify(recap))}`
  );
});

test('session.recall handles URLs, punctuation, and pure-TS fallback without syntax errors', async () => {
  const memory = new SessionMemory({ disableFts: true });
  assert.equal(memory.indexMode, 'memory');
  populate12TurnCourseSession(memory);

  const byUrl = memory.recall({ query: 'https://t.me/c/2625930318/123632' });
  assert.equal(byUrl.found, true);
  assert.ok(byUrl.matches.some((m) => m.value === 'https://t.me/c/2625930318/123632'));

  const byPunct = memory.recall({ query: "don't forget #123632 - \"STAGE\" (thumbnail)!" });
  assert.equal(byPunct.found, true);
  assert.ok(byPunct.matches.some((m) => m.value.includes('123632')));

  const actionDef = getActionByName('session.recall');
  assert.ok(actionDef, 'session.recall must be registered in ACTION_REGISTRY');
  assert.equal(actionDef.riskTier, 'read');
  const viaAction = (await actionDef.run(
    { query: 'start thumnail link' },
    {
      globalOpts: {
        json: true,
        color: false,
        noAnim: true,
        dryRun: true,
        yes: false,
        ignoreConfig: true,
        config: {
          configPath: null,
          ignoredConfig: true,
          dataDir: '.',
          dbPath: ':memory:',
          dbBackupDir: '.',
          pdfDir: '.',
          logPath: '.',
          rebrandConfigPath: '.',
          defaultThumbnailPath: '.',
          values: {},
        },
      },
      dryRun: true,
      pool: new Map(),
      sessionMemory: memory,
    }
  )) as SessionRecallResult;
  assert.equal(viaAction.found, true);
  assert.ok(viaAction.matches.some((m) => m.value.includes('123632')));
});

test('SessionMemory redacts secrets before archiving/indexing and /clear wipes all tiers', () => {
  const memory = new SessionMemory();
  const fakeAiKey = 'AIzaSyFakeKeyForUnitTesting1234567890';
  const fakeAqKey = 'AQ.FakeOpaqueTokenForUnitTest12345678';
  const fakeApiHash = 'abcdef0123456789abcdef0123456789';
  const fakeSession = `1${'A'.repeat(110)}=`;

  memory.recordTurn(
    `my key is ${fakeAiKey} and ${fakeAqKey} api_hash=${fakeApiHash} session_string=${fakeSession} https://t.me/c/111/222`,
    'Never paste secrets into chat.'
  );

  const dumped = JSON.stringify({
    archive: memory.archiveTurns,
    entities: memory.entities,
    recall: memory.recall({ query: 'what do you remember' }),
  });
  assert.equal(dumped.includes(fakeAiKey), false);
  assert.equal(dumped.includes(fakeAqKey), false);
  assert.equal(dumped.includes(fakeApiHash), false);
  assert.equal(dumped.includes(fakeSession), false);

  // /compact preserves cold archive & entity ledger
  memory.recordTurn('second turn', 'ok');
  memory.recordTurn('third turn', 'ok');
  memory.compactHotWindow();
  assert.equal(memory.turns.length, 2);
  assert.ok(memory.archiveTurns.length >= 6);
  assert.ok(memory.entities.some((e) => e.value.includes('111/222')));

  // /memory control is registered and matches directly at 0 tok
  assert.ok(getAppControlById('memory'));
  assert.equal(matchDirectAppControlIntent('show memory')?.id, 'memory');
  assert.match(memory.formatMemoryReport(), /Archived exchanges: 3/);

  // /clear wipes every single tier completely
  memory.clear();
  assert.equal(memory.turns.length, 0);
  assert.equal(memory.archiveTurns.length, 0);
  assert.equal(memory.entities.length, 0);
  assert.equal(memory.exchangeCount, 0);
  assert.equal(memory.recall({ query: '111' }).found, false);
});

test('update fast-path strips filler words ("update the mirrorgram") with 0 Gemini calls', async () => {
  for (const phrase of [
    'update the mirrorgram',
    'update my mirrorgram',
    'please update mirrorgram',
    'upgrade the cli',
  ]) {
    const match = detectLocalReadOnlyOneLiner(phrase);
    assert.ok(match, `Expected update fast-path match for "${phrase}"`);
    assert.equal(match.tool, 'update.check');
  }

  let fetchCalls = 0;
  let updateToolRan = false;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error('Must not call Gemini fetch on local update fast-path');
  }) as typeof fetch;

  try {
    const res = await runTwoStageAgentLoop({
      userRequest: 'update the mirrorgram',
      config: makeFakeConfig(),
      dryRun: true,
      runReadTool: async (tool) => {
        if (tool === 'update.check') {
          updateToolRan = true;
          return { update_available: false, current_version: '1.0.17', latest_version: '1.0.17' };
        }
        return {};
      },
      askUser: async () => null,
      confirmPlan: async () => 'cancel',
    });
    assert.equal(res.status, 'local_tool');
    assert.equal(res.localToolName, 'update.check');
    assert.equal(res.localFastPath, true);
    assert.equal(updateToolRan, true);
    assert.equal(fetchCalls, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('footer renders 151.6k tok with intact closing paren within cols - 1 across widths 48..120', () => {
  const theme = createChatTheme({ color: true, unicode: true, isTty: true });
  for (const cols of [48, 64, 80, 100, 120]) {
    const line = renderStatusStripLine(
      {
        executionMode: 'turbo',
        modelMode: 'auto',
        modelId: 'gemini-3.5-flash-lite',
        sessionTokens: 151_588,
        localSavedCount: 2,
      },
      cols,
      theme
    );
    const plain = stripAnsiText(line);
    assert.ok(
      visibleLength(plain) <= cols - 1,
      `Footer exceeded cols - 1 (${cols - 1}): got ${visibleLength(plain)} in "${plain}"`
    );
    assert.ok(plain.includes('~151.6k tok'), `Expected compact token count at cols=${cols}: "${plain}"`);
    if (cols >= 64) {
      assert.ok(
        plain.includes('~151.6k tok (2 local)'),
        `Expected intact "~151.6k tok (2 local)" at cols=${cols}: "${plain}"`
      );
    } else {
      assert.ok(plain.includes('(2L)'), `Expected intact compact "(2L)" at cols=${cols}: "${plain}"`);
      assert.equal(plain.includes('local'), false);
    }
  }
});

test('Spotlight Sweep delta patch completion clears full row with ESC[2K\\r before printing lines', () => {
  const chunks: string[] = [];
  const mockStream = {
    isTTY: true,
    columns: 80,
    write: (s: string) => {
      chunks.push(s);
    },
  };
  let clock = 0;
  const bar = createByteProgress('Patching mirrorgram-windows-x64.exe', 1024 * 1024, {
    stream: mockStream,
    color: true,
    unicode: true,
    osc: false,
    columns: 80,
    spotlight: true,
    headerLine: '[2/3] Applying delta patch for mirrorgram-windows-x64.exe',
    env: { WT_SESSION: '1', COLORTERM: 'truecolor' },
    now: () => (clock += 200),
  });
  bar.update(512 * 1024);
  const prevLen = chunks.length;
  bar.finish('[2/3] Applied delta patch for mirrorgram-windows-x64.exe');
  const finishOutput = chunks.slice(prevLen).join('');
  assert.match(finishOutput, /\x1b\[1A\x1b\[2K\r/);
  assert.match(finishOutput, /\x1b\[K\n\x1b\[2K\r/);
});
