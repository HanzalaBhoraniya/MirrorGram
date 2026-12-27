import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import packageJson from '../package.json' with { type: 'json' };
import { applyRebrandCaption, normalizeRebrandRulesInput } from '../server/rebrand.ts';
import { runGeminiStatusCheck } from '../src/commands/ai/status.ts';
import { buildMcpToolsList, createMcpServerHandler } from '../src/commands/mcp/serve.ts';
import { getActionByName } from '../src/core/action_registry.ts';
import { runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import {
  detectDeterministicHandoff,
  detectLocalReadOnlyOneLiner,
} from '../src/core/agent_router.ts';
import {
  cacheTextModels,
  callAiChat,
  getCachedGeminiStatus,
  saveGeminiVerificationStatus,
  setActiveAutoModel,
  setAiModelMode,
  type ResolvedAiConfig,
} from '../src/core/ai_client.ts';
import { closeCoreStorage, db, initializeCoreStorage } from '../src/core/db.ts';
import { loadMirrorGramConfig } from '../src/core/config.ts';
import { CliExitError, createColorizer, type GlobalCliOptions } from '../src/core/output.ts';
import { parseStrictMessageIds } from '../src/core/tg_primitives.ts';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(
  args: string[],
  envExtra: Record<string, string> = {}
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(
    process.execPath,
    ['--import', 'tsx', path.resolve('src/cli.ts'), ...args],
    {
      cwd: process.cwd(),
      encoding: 'utf8',
      env: {
        ...process.env,
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        ...envExtra,
      },
      timeout: 30_000,
    }
  );
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

function makeFakeAiConfig(model = 'gemini-3.5-flash-lite', mode: 'auto' | 'manual' = 'auto'): ResolvedAiConfig {
  return {
    configured: true,
    sttConfigured: true,
    modelMode: mode,
    chat: {
      provider: 'gemini',
      apiKey: 'AIzaSyFakeTestKey1234567890123456789',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model,
    },
    fallback: null,
    stt: {
      provider: 'gemini',
      apiKey: 'AIzaSyFakeTestKey1234567890123456789',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model,
    },
    sources: {
      provider: 'gemini',
      apiKey: 'db',
      model: mode === 'auto' ? 'auto' : 'db',
    },
  };
}

test('Bug 1: in-process CLI read tool captures stdout in --json mode and loop deduplicates identical calls', async () => {
  const dataDir = createTempDir('mg-qa-bug1-');
  const prevDataDir = process.env.TELEGRAM_STUDIO_DATA_DIR;
  process.env.TELEGRAM_STUDIO_DATA_DIR = dataDir;
  try {
    closeCoreStorage();
    await initializeCoreStorage();

    // Capture stdout when action runs `channel.permissions` (uses runCliSubcommandInProcess)
    const action = getActionByName('channel.permissions');
    assert.ok(action, 'channel.permissions must exist');

    const leakedChunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      leakedChunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;

    let toolResult: Record<string, unknown>;
    try {
      toolResult = (await action.run(
        { offline: true },
        {
          dryRun: true,
          pool: new Map(),
          globalOpts: {
            dryRun: true,
            json: true,
            yes: true,
            color: false,
            noAnim: true,
            ignoreConfig: true,
            config: loadMirrorGramConfig({ ignoreConfig: true }),
          },
        }
      )) as Record<string, unknown>;
    } finally {
      process.stdout.write = origWrite;
    }

    assert.equal(leakedChunks.join(''), '', 'child CLI stdout must not leak during --json tool run');
    assert.equal(toolResult.ok, true);
    assert.ok(typeof toolResult.command === 'string');

    // Duplicate read-tool call inside a single turn is deduplicated instead of looping to max_turns
    let readExecCount = 0;
    let stage2Calls = 0;
    const loopRes = await runTwoStageAgentLoop({
      userRequest: 'check unread messages for Account 4',
      config: makeFakeAiConfig(),
      nonInteractive: true,
      checkPrerequisites: () => null,
      runReadTool: async () => {
        readExecCount++;
        return { ok: true, count: 1, dialogs: [{ id: 1, title: 'Alice' }] };
      },
      askUser: async () => null,
      confirmPlan: async () => false,
      callAiStage1: async () => ({
        text: JSON.stringify({ domains: ['inbox'], handoff: null, direct_reply: null }),
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        usedFallback: false,
      }),
      callAiStage2: async () => {
        stage2Calls++;
        if (stage2Calls <= 2) {
          return {
            text: JSON.stringify({
              type: 'call_tool',
              tool: 'inbox.unread',
              args: { account: 'Account 4' },
              thought_summary: 'Checking unread',
            }),
            provider: 'gemini',
            model: 'gemini-3.5-flash-lite',
            usedFallback: false,
          };
        }
        return {
          text: JSON.stringify({
            type: 'direct_reply',
            message: 'You have 1 unread dialog from Alice.',
          }),
          provider: 'gemini',
          model: 'gemini-3.5-flash-lite',
          usedFallback: false,
        };
      },
    });

    assert.equal(readExecCount, 1, 'identical read-tool call should only execute once per turn');
    assert.equal(loopRes.status, 'direct_reply');
    assert.match(loopRes.directReply || '', /Alice/);
  } finally {
    closeCoreStorage();
    if (prevDataDir === undefined) delete process.env.TELEGRAM_STUDIO_DATA_DIR;
    else process.env.TELEGRAM_STUDIO_DATA_DIR = prevDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Bug 1 & Bug 6: mirrorgram do --json exits non-zero on ok:false and includes dry_run:true consistently', () => {
  const dataDir = createTempDir('mg-qa-do-');
  try {
    // Provide a dummy key so CI runners (which have no GEMINI_API_KEY) exercise the
    // configured local fast-path and missing_prerequisite flows instead of returning the
    // graceful ai_configured:false fallback (which intentionally exits 0).
    const env = {
      TELEGRAM_STUDIO_DATA_DIR: dataDir,
      GEMINI_API_KEY: 'AIzaTestDummyKeyForLocalFastPath0000000',
      MIRRORGRAM_AI_KEY: '',
    };

    // Missing prerequisite (`check unread` with 0 accounts) exits non-zero with single JSON object
    const noAcctRes = runCli(['do', 'check unread', '--json', '--ignore-config'], env);
    assert.notEqual(noAcctRes.status, 0, 'ok:false response must exit non-zero');
    const noAcctJson = JSON.parse(noAcctRes.stdout) as Record<string, unknown>;
    assert.equal(noAcctJson.ok, false);

    // --dry-run propagates dry_run: true on direct_reply and local_tool
    const dryGreet = runCli(['do', 'hi', '--dry-run', '--json', '--ignore-config'], env);
    assert.equal(dryGreet.status, 0, dryGreet.stderr);
    const greetJson = JSON.parse(dryGreet.stdout) as Record<string, unknown>;
    assert.equal(greetJson.ok, true);
    assert.equal(greetJson.dry_run, true);

    const dryAccts = runCli(
      ['do', 'list my telegram accounts', '--dry-run', '--json', '--ignore-config'],
      env
    );
    assert.equal(dryAccts.status, 0, dryAccts.stderr);
    const acctsJson = JSON.parse(dryAccts.stdout) as Record<string, unknown>;
    assert.equal(acctsJson.ok, true);
    assert.equal(acctsJson.dry_run, true);
    assert.equal(acctsJson.tool, 'account.list');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Bug 2: MCP tools expose optional account parameter, --account default works, and version matches CLI', async () => {
  const tools = buildMcpToolsList(true);
  for (const name of ['list_unread', 'get_recent_messages', 'send_message']) {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool, `${name} should exist`);
    assert.ok(
      tool.inputSchema.properties && 'account' in tool.inputSchema.properties,
      `${name} schema must include optional account property`
    );
  }

  const handler = createMcpServerHandler({ allowSend: true });
  const initRes = await handler({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  const serverInfo = (initRes?.result as { serverInfo?: { version?: string } })?.serverInfo;
  assert.equal(serverInfo?.version, packageJson.version);

  const dataDir = createTempDir('mg-qa-mcp-');
  try {
    const dryRes = runCli(
      ['mcp', 'serve', '--dry-run', '--account', 'Account 4', '--ignore-config'],
      { TELEGRAM_STUDIO_DATA_DIR: dataDir }
    );
    assert.equal(dryRes.status, 0, dryRes.stderr);
    const parsed = JSON.parse(dryRes.stdout) as { ok: boolean; default_account: string };
    assert.equal(parsed.ok, true);
    assert.equal(parsed.default_account, 'Account 4');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Bug 3: read-only account listing routes to account.list, not auth vault handoff', () => {
  for (const prompt of [
    'list my telegram accounts',
    'show connected telegram accounts',
    'show my accounts',
    'connected accounts',
    'which telegram accounts are connected?',
  ]) {
    assert.equal(detectDeterministicHandoff(prompt), null, `should not handoff "${prompt}"`);
    const local = detectLocalReadOnlyOneLiner(prompt);
    assert.equal(local?.tool, 'account.list', `expected account.list for "${prompt}"`);
  }

  for (const vaultPrompt of [
    'auth vault',
    'encrypt my session',
    'decrypt my accounts',
    'change my vault password',
    'export my session',
    'reset master key',
  ]) {
    assert.equal(
      detectDeterministicHandoff(vaultPrompt)?.command,
      'mirrorgram auth vault --status',
      `expected auth vault handoff for "${vaultPrompt}"`
    );
  }
});

test('Bug 4: ai status Auto failover, stale error clearing on callAiChat success, and dynamic display_name', async () => {
  const dataDir = createTempDir('mg-qa-ai-');
  const prevDataDir = process.env.TELEGRAM_STUDIO_DATA_DIR;
  const prevGeminiKey = process.env.GEMINI_API_KEY;
  const prevGoogleKey = process.env.GOOGLE_API_KEY;
  process.env.TELEGRAM_STUDIO_DATA_DIR = dataDir;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;
  try {
    closeCoreStorage();
    await initializeCoreStorage();

    db.setAiSetting('ai.api_key', 'AIzaSyFakeTestKey1234567890123456789');
    cacheTextModels(
      [
        {
          id: 'gemini-3.1-flash-lite-preview',
          displayName: 'Gemini 4 Helium',
          description: 'Preview model',
          inputTokenLimit: 1000000,
          outputTokenLimit: 8192,
        },
        {
          id: 'gemini-3.5-flash-lite',
          displayName: 'Gemini 3.5 Flash-Lite',
          description: 'Fast model',
          inputTokenLimit: 1000000,
          outputTokenLimit: 8192,
        },
      ],
      new Date().toISOString(),
      'AIzaSyFakeTestKey1234567890123456789'
    );
    setAiModelMode('auto');
    setActiveAutoModel('gemini-3.5-flash-lite');

    // Simulate stale error and stale display name from an earlier failed model
    saveGeminiVerificationStatus(
      {
        connected: false,
        modelId: 'gemini-3.1-flash-lite-preview',
        displayName: 'Gemini 4 Helium',
        latencyMs: 12008,
        checkedAt: new Date().toISOString(),
        errorCode: 'TIMEOUT',
        errorMessage: 'Request timed out after 12008ms',
      },
      { displayName: 'Gemini 4 Helium', availableModelCount: 2 }
    );

    // 1. display_name must match active model, not stale Helium name
    const cachedBefore = getCachedGeminiStatus({ ignoreConfig: true });
    assert.equal(cachedBefore.modelId, 'gemini-3.5-flash-lite');
    assert.equal(cachedBefore.displayName, 'Gemini 3.5 Flash-Lite');

    // 2. Successful callAiChat clears stale error state
    const chatRes = await callAiChat({
      config: makeFakeAiConfig('gemini-3.5-flash-lite', 'auto'),
      messages: [{ role: 'user', content: 'hi' }],
      fetchImpl: (async (url) => {
        if (String(url).includes('/models?')) {
          return new Response(JSON.stringify({ models: [] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'hello' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
          }),
          { status: 200 }
        );
      }) as typeof fetch,
    });
    assert.equal(chatRes.text, 'hello');

    const cachedAfter = getCachedGeminiStatus({ ignoreConfig: true });
    assert.equal(cachedAfter.state, 'connected');
    assert.equal(cachedAfter.lastError, null);

    // 3. Auto-mode ai status fails over when primary model times out/errors
    setActiveAutoModel('gemini-3.1-flash-lite-preview');
    const capturedStdout: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      capturedStdout.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const globalOpts: GlobalCliOptions = {
        dryRun: false,
        json: true,
        yes: true,
        color: false,
        noAnim: true,
        ignoreConfig: true,
        config: loadMirrorGramConfig({ ignoreConfig: true }),
      };
      await runGeminiStatusCheck({
        cached: false,
        globalOpts,
        interactive: false,
        c: createColorizer(false),
        fetchImpl: (async (url) => {
          const s = String(url);
          if (s.includes('gemini-3.1-flash-lite-preview')) {
            return new Response(
              JSON.stringify({ error: { message: 'Deadline exceeded' } }),
              { status: 504 }
            );
          }
          if (s.includes('gemini-3.5-flash-lite')) {
            return new Response(
              JSON.stringify({
                candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }],
              }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify({ models: [] }), { status: 200 });
        }) as typeof fetch,
      });
    } finally {
      process.stdout.write = origWrite;
    }
    const statusPayload = JSON.parse(capturedStdout.join('')) as Record<string, unknown>;
    assert.equal(statusPayload.ok, true);
    assert.equal(statusPayload.connected, true);
    assert.equal(statusPayload.model, 'gemini-3.5-flash-lite');
    assert.equal(statusPayload.display_name, 'Gemini 3.5 Flash-Lite');
    assert.deepEqual(statusPayload.failover_from, ['gemini-3.1-flash-lite-preview']);
  } finally {
    closeCoreStorage();
    if (prevDataDir === undefined) delete process.env.TELEGRAM_STUDIO_DATA_DIR;
    else process.env.TELEGRAM_STUDIO_DATA_DIR = prevDataDir;
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevGoogleKey === undefined) delete process.env.GOOGLE_API_KEY;
    else process.env.GOOGLE_API_KEY = prevGoogleKey;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Bug 5: parseStrictMessageIds rejects invalid/empty/oversized IDs with exit code 2', () => {
  assert.deepEqual(parseStrictMessageIds('123'), [123]);
  assert.deepEqual(parseStrictMessageIds('#12, 34, 12'), [12, 34]);
  for (const bad of ['abc', '', '0', '-5', '1,abc', '1.5', Array.from({ length: 26 }, (_, i) => i + 1).join(',')]) {
    assert.throws(
      () => parseStrictMessageIds(bad),
      (err: unknown) => err instanceof CliExitError && err.exitCode === 2,
      `expected exitCode=2 for "${bad}"`
    );
  }
});

test('Bug 6: non-interactive runTwoStageAgentLoop returns needs_input instead of cancelled', async () => {
  const res = await runTwoStageAgentLoop({
    userRequest: 'download videos from #1 to #5',
    config: makeFakeAiConfig(),
    nonInteractive: true,
    checkPrerequisites: () => null,
    runReadTool: async () => ({}),
    askUser: async () => {
      throw new Error('askUser should not be called in nonInteractive mode');
    },
    confirmPlan: async () => false,
    callAiStage1: async () => ({
      text: JSON.stringify({ domains: ['download'], handoff: null, direct_reply: null }),
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      usedFallback: false,
    }),
    callAiStage2: async () => ({
      text: JSON.stringify({
        type: 'ask_user',
        question: 'Which channel should I download from?',
        options: ['Course Vault', 'Backup Feed'],
        allow_custom: true,
      }),
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      usedFallback: false,
    }),
  });

  assert.equal(res.status, 'needs_input');
  assert.equal(res.needsInput?.question, 'Which channel should I download from?');
  assert.deepEqual(res.needsInput?.options, ['Course Vault', 'Backup Feed']);
});

test('Bug 7: Commander errors emit structured JSON on stdout with exit code 2', () => {
  const dataDir = createTempDir('mg-qa-cmd-');
  try {
    const env = { TELEGRAM_STUDIO_DATA_DIR: dataDir };

    const missingOpt = runCli(['chat', 'resolve', 'me', '--json', '--ignore-config'], env);
    assert.equal(missingOpt.status, 2);
    assert.equal(missingOpt.stderr.trim(), '');
    const missingJson = JSON.parse(missingOpt.stdout) as { ok: boolean; exit_code: number; error: string };
    assert.equal(missingJson.ok, false);
    assert.equal(missingJson.exit_code, 2);
    assert.match(missingJson.error, /-q|--query/i);

    const unknownCmd = runCli(['unknown-subcmd', '--json', '--ignore-config'], env);
    assert.equal(unknownCmd.status, 2);
    assert.equal(unknownCmd.stderr.trim(), '');
    const unknownJson = JSON.parse(unknownCmd.stdout) as { ok: boolean; exit_code: number; error: string };
    assert.equal(unknownJson.ok, false);
    assert.equal(unknownJson.exit_code, 2);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Bug 8: broadcast rejects min-delay > max-delay and rebrand collapses double spaces', () => {
  const dataDir = createTempDir('mg-qa-b8-');
  try {
    const delayRes = runCli(
      ['broadcast', 'run', '--min-delay', '100', '--max-delay', '10', '--dry-run', '--json', '--ignore-config'],
      { TELEGRAM_STUDIO_DATA_DIR: dataDir }
    );
    assert.equal(delayRes.status, 2);
    const delayJson = JSON.parse(delayRes.stdout) as { ok: boolean; error: string; exit_code: number };
    assert.equal(delayJson.ok, false);
    assert.equal(delayJson.exit_code, 2);
    assert.match(delayJson.error, /--min-delay.*--max-delay/i);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }

  const rules = normalizeRebrandRulesInput({
    enabled: true,
    username_replacements: { '@oldshop': '@myshop' },
    strip_all_unlisted_links: true,
    clean_orphan_labels: false,
  });
  const out = applyRebrandCaption('<b>Deal at @oldshop</b> https://spam.example/x 🔥🔥🔥', rules);
  assert.equal(out, '<b>Deal at @myshop</b> 🔥🔥🔥');
});
