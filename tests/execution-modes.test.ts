import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { executeValidatedPlanSteps } from '../src/commands/agent/do.ts';
import { HANDOFF_TOPICS, getActionByName } from '../src/core/action_registry.ts';
import { runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import type { ResolvedAiConfig } from '../src/core/ai_client.ts';
import {
  ComposerController,
  buildShortcutsCardLines,
  createChatTheme,
  renderStatusStripLine,
  filterSlashCommands,
} from '../src/core/chat_ui.ts';
import {
  TURBO_MODE_NOTICE,
  cycleExecutionMode,
  formatExecutionModeLabel,
  shouldConfirmHandoff,
  shouldConfirmPlan,
} from '../src/core/execution_mode.ts';
import { createColorizer, type GlobalCliOptions } from '../src/core/output.ts';
import { createByteProgress, stripAnsiText, visibleLength } from '../src/core/progress.ts';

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
    model: 'gemini-3.1-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
  stt: {
    provider: 'gemini',
    apiKey: 'AIzaTestKeyForUnitTestsOnly0000000000',
    model: 'gemini-3.1-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
};

function makeFakeResp(text: string) {
  return {
    text,
    provider: 'gemini' as const,
    model: 'gemini-3.1-flash-lite',
    usedFallback: false,
    usage: { inputTokens: 50, outputTokens: 25, thoughtTokens: 0, totalTokens: 75 },
  };
}

function makeGlobalOpts(overrides: Partial<GlobalCliOptions> = {}): GlobalCliOptions {
  return {
    json: false,
    color: false,
    noAnim: true,
    yes: false,
    dryRun: false,
    ignoreConfig: true,
    config: {} as GlobalCliOptions['config'],
    ...overrides,
  };
}

describe('execution permission modes (ask | smart | turbo)', () => {
  it('defaults fresh DB to ask, persists /mode changes, and overrides per run via --mode / --turbo', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-exec-mode-'));
    const repoRoot = process.cwd();
    const tsxBin = path.join(
      repoRoot,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
    );
    try {
      const code = `
        import assert from 'node:assert/strict';
        import { resolveInitialExecutionMode } from './src/commands/agent/do.ts';
        import { db, initializeCoreStorage } from './src/core/db.ts';
        import {
          UI_EXECUTION_MODE_SETTING_KEY,
          normalizeExecutionMode,
        } from './src/core/execution_mode.ts';

        await initializeCoreStorage();
        assert.equal(normalizeExecutionMode(undefined), 'ask');
        assert.equal(normalizeExecutionMode('auto'), 'ask', 'Never allow "auto" collision');
        assert.equal(resolveInitialExecutionMode({}).mode, 'ask');

        // Persist turbo
        db.setAiSetting(UI_EXECUTION_MODE_SETTING_KEY, 'turbo');
        assert.equal(resolveInitialExecutionMode({}).mode, 'turbo');

        // CLI overrides do not overwrite persisted DB value
        const smartOverride = resolveInitialExecutionMode({ mode: 'smart' });
        assert.equal(smartOverride.mode, 'smart');
        assert.equal(smartOverride.overridden, true);
        assert.equal(db.getAiSetting(UI_EXECUTION_MODE_SETTING_KEY), 'turbo');

        const turboOverride = resolveInitialExecutionMode({ turbo: true });
        assert.equal(turboOverride.mode, 'turbo');
        assert.equal(turboOverride.overridden, true);

        assert.throws(() => resolveInitialExecutionMode({ mode: 'yolo' }), /--mode must be one of/);
        console.log('EXEC_MODE_DB_OK');
      `;
      const out = execFileSync(tsxBin, ['--input-type=module', '-e', code], {
        cwd: repoRoot,
        env: {
          ...process.env,
          TELEGRAM_STUDIO_DATA_DIR: tmpDir,
          NO_COLOR: '1',
        },
        encoding: 'utf8',
        timeout: 25_000,
      }).trim();
      assert.equal(out.split(/\r?\n/).pop(), 'EXEC_MODE_DB_OK');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('ask prompts on auth.login, Tier 2, and Tier 3 (ignoring -y on Tier 3)', async () => {
    assert.equal(shouldConfirmHandoff('ask'), true);
    assert.equal(
      shouldConfirmPlan(
        {
          type: 'confirm_plan',
          summary: 'Download videos',
          steps: [
            {
              tool: 'download.range',
              domain: 'download',
              riskTier: 'confirm',
              status: 'core',
              params: { channel: '@demo', from: '1', to: '2' },
              equivalent_command: 'mirrorgram download run @demo --from 1 --to 2',
              warnings: [],
            },
          ],
          notes: [],
        },
        'ask'
      ),
      true
    );

    let prompted = false;
    const res = await runTwoStageAgentLoop({
      userRequest: 'download #1 to #2 from @demo',
      config: FAKE_AI_CONFIG,
      executionMode: 'ask',
      checkPrerequisites: () => null,
      runReadTool: async () => ({}),
      askUser: async () => null,
      confirmPlan: async () => {
        prompted = true;
        return 'cancel';
      },
      callAiStage1: async () => makeFakeResp('{"domains":["download"],"handoff":null,"direct_reply":null}'),
      callAiStage2: async () =>
        makeFakeResp(
          '{"type":"confirm_plan","summary":"Download #1-#2","steps":[{"tool":"download.range","args":{"channel":"@demo","from":"1","to":"2"},"warnings":[]}],"notes":[]}'
        ),
    });
    assert.equal(prompted, true);
    assert.equal(res.status, 'cancelled');

    // Tier 3 ignores -y in non-interactive ask mode
    const msgDelete = getActionByName('msg.delete')!;
    const origRun = msgDelete.run;
    let ranDry = false;
    let ranLive = false;
    msgDelete.run = async (_p, ctx) => {
      if (ctx.dryRun) ranDry = true;
      else ranLive = true;
      return { ok: true };
    };
    try {
      const exec = await executeValidatedPlanSteps({
        plan: {
          type: 'confirm_plan',
          summary: 'Delete message 5',
          steps: [
            {
              tool: 'msg.delete',
              domain: 'msg',
              riskTier: 'destructive',
              status: 'core',
              params: { peer: '@demo', ids: [5] },
              equivalent_command: 'mirrorgram msg delete @demo 5',
              warnings: [],
            },
          ],
          notes: [],
        },
        globalOpts: makeGlobalOpts({ yes: true }),
        interactive: false,
        executionMode: 'ask',
        aiConfig: FAKE_AI_CONFIG,
        pool: new Map(),
        onPreflightCaptured: () => {},
        c: createColorizer(false),
      });
      assert.equal(ranDry, true);
      assert.equal(ranLive, false);
      assert.equal(exec.ok, false);
      assert.match(exec.blocked || '', /ignores --yes/i);
    } finally {
      msgDelete.run = origRun;
    }
  });

  it('smart auto-launches auth.login and runs download.range without prompting, but confirms msg.send & msg.delete', async () => {
    assert.equal(shouldConfirmHandoff('smart'), false);

    // Local/reversible Tier 2 (download.range) runs with zero prompt
    let dlPrompted = false;
    const dlRes = await runTwoStageAgentLoop({
      userRequest: 'download #1 to #2 from @demo',
      config: FAKE_AI_CONFIG,
      executionMode: 'smart',
      checkPrerequisites: () => null,
      runReadTool: async () => ({}),
      askUser: async () => null,
      confirmPlan: async () => {
        dlPrompted = true;
        return 'cancel';
      },
      callAiStage1: async () => makeFakeResp('{"domains":["download"],"handoff":null,"direct_reply":null}'),
      callAiStage2: async () =>
        makeFakeResp(
          '{"type":"confirm_plan","summary":"Download #1-#2","steps":[{"tool":"download.range","args":{"channel":"@demo","from":"1","to":"2"},"warnings":[]}],"notes":[]}'
        ),
    });
    assert.equal(dlPrompted, false);
    assert.equal(dlRes.status, 'confirmed');

    // Outward msg.send still prompts in smart mode
    let sendPrompted = false;
    const sendRes = await runTwoStageAgentLoop({
      userRequest: 'send hello to @demo',
      config: FAKE_AI_CONFIG,
      executionMode: 'smart',
      checkPrerequisites: () => null,
      runReadTool: async () => ({}),
      askUser: async () => null,
      confirmPlan: async () => {
        sendPrompted = true;
        return 'cancel';
      },
      callAiStage1: async () => makeFakeResp('{"domains":["msg"],"handoff":null,"direct_reply":null}'),
      callAiStage2: async () =>
        makeFakeResp(
          '{"type":"confirm_plan","summary":"Send hello","steps":[{"tool":"msg.send","args":{"to":"@demo","text":"hello"},"warnings":[]}],"notes":[]}'
        ),
    });
    assert.equal(sendPrompted, true);
    assert.equal(sendRes.status, 'cancelled');

    // Tier 3 msg.delete still prompts in smart mode
    assert.equal(
      shouldConfirmPlan(
        {
          type: 'confirm_plan',
          summary: 'Delete message',
          steps: [
            {
              tool: 'msg.delete',
              domain: 'msg',
              riskTier: 'destructive',
              status: 'core',
              params: { peer: '@demo', ids: [5] },
              equivalent_command: 'mirrorgram msg delete @demo 5',
              warnings: [],
            },
          ],
          notes: [],
        },
        'smart'
      ),
      true
    );

    // Logs 1-line `$ mirrorgram ...` for smart auto-run Tier 2
    const dlAction = getActionByName('download.range')!;
    const origDl = dlAction.run;
    const logs: string[] = [];
    dlAction.run = async () => ({ ok: true });
    try {
      const exec = await executeValidatedPlanSteps({
        plan: {
          type: 'confirm_plan',
          summary: 'Download #1-#2',
          steps: [
            {
              tool: 'download.range',
              domain: 'download',
              riskTier: 'confirm',
              status: 'core',
              params: { channel: '@demo', from: '1', to: '2' },
              equivalent_command: 'mirrorgram download run @demo --from 1 --to 2',
              warnings: [],
            },
          ],
          notes: [],
        },
        globalOpts: makeGlobalOpts(),
        interactive: false,
        executionMode: 'smart',
        aiConfig: FAKE_AI_CONFIG,
        pool: new Map(),
        onPreflightCaptured: () => {},
        onStepLog: (m) => logs.push(m),
        c: createColorizer(false),
      });
      assert.equal(exec.ok, true);
      assert.ok(logs.some((l) => l.includes('$ mirrorgram download run @demo --from 1 --to 2')));
    } finally {
      dlAction.run = origDl;
    }
  });

  it('turbo executes all tiers immediately with ⚡ Running:, while --dry-run, validate(), and local-only auth stay enforced', async () => {
    assert.equal(shouldConfirmHandoff('turbo'), false);
    assert.equal(shouldConfirmHandoff('turbo', true), false);

    // --dry-run still blocks execution in turbo
    const dryRes = await runTwoStageAgentLoop({
      userRequest: 'delete msg 5 from @demo',
      config: FAKE_AI_CONFIG,
      executionMode: 'turbo',
      dryRun: true,
      checkPrerequisites: () => null,
      runReadTool: async () => ({}),
      askUser: async () => null,
      confirmPlan: async () => {
        throw new Error('Should not prompt in turbo dry-run');
      },
      callAiStage1: async () => makeFakeResp('{"domains":["msg"],"handoff":null,"direct_reply":null}'),
      callAiStage2: async () =>
        makeFakeResp(
          '{"type":"confirm_plan","summary":"Delete msg 5","steps":[{"tool":"msg.delete","args":{"peer":"@demo","ids":[5]},"warnings":[]}],"notes":[]}'
        ),
    });
    assert.equal(dryRes.status, 'dry_run_plan');

    // validate() still rejects empty strings
    const sendAction = getActionByName('msg.send')!;
    assert.equal(sendAction.validate({ to: '', text: 'hi' }).ok, false);

    // Credentials stay strictly local (0 Gemini calls) even in turbo
    let aiCalled = false;
    const handoffRes = await runTwoStageAgentLoop({
      userRequest: 'add a new telegram account',
      config: FAKE_AI_CONFIG,
      executionMode: 'turbo',
      runReadTool: async () => ({}),
      askUser: async () => null,
      confirmPlan: async () => 'cancel',
      callAiStage1: async () => {
        aiCalled = true;
        return makeFakeResp('{}');
      },
    });
    assert.equal(aiCalled, false);
    assert.equal(handoffRes.status, 'handoff');
    assert.equal(handoffRes.handoff?.command, 'mirrorgram auth login');

    // Executes Tier 3 immediately with ⚡ Running: log in turbo
    const msgDelete = getActionByName('msg.delete')!;
    const origRun = msgDelete.run;
    const logs: string[] = [];
    let ranLive = false;
    msgDelete.run = async (_p, ctx) => {
      assert.equal(ctx.dryRun, false);
      ranLive = true;
      return { ok: true };
    };
    try {
      const exec = await executeValidatedPlanSteps({
        plan: {
          type: 'confirm_plan',
          summary: 'Delete msg 5',
          steps: [
            {
              tool: 'msg.delete',
              domain: 'msg',
              riskTier: 'destructive',
              status: 'core',
              params: { peer: '@demo', ids: [5] },
              equivalent_command: 'mirrorgram msg delete @demo 5',
              warnings: [],
            },
          ],
          notes: [],
        },
        globalOpts: makeGlobalOpts(),
        interactive: false,
        executionMode: 'turbo',
        aiConfig: FAKE_AI_CONFIG,
        pool: new Map(),
        onPreflightCaptured: () => {},
        onStepLog: (m) => logs.push(m),
        c: createColorizer(false),
      });
      assert.equal(exec.ok, true);
      assert.equal(ranLive, true);
      assert.ok(logs.some((l) => l.includes('⚡ Running: $ mirrorgram msg delete @demo 5')));
    } finally {
      msgDelete.run = origRun;
    }

    assert.match(TURBO_MODE_NOTICE, /Turbo mode ON.*Shift\+Tab or \/mode ask/i);
  });

  it('Shift+Tab cycles ask -> smart -> turbo -> ask, /mode appears in slash/shortcuts, and status strip fits columns - 1', () => {
    assert.equal(cycleExecutionMode('ask'), 'smart');
    assert.equal(cycleExecutionMode('smart'), 'turbo');
    assert.equal(cycleExecutionMode('turbo'), 'ask');

    const composer = new ComposerController();
    assert.deepEqual(composer.handleKey(undefined, { name: 'tab', shift: true }), { kind: 'cycle_mode' });
    assert.deepEqual(composer.handleKey('\x1b[Z', { sequence: '\x1b[Z' }), { kind: 'cycle_mode' });

    assert.ok(filterSlashCommands('/mode').some((c) => c.command === '/mode'));
    const theme = createChatTheme({ color: true, unicode: true, isTty: true });
    const shortcuts = buildShortcutsCardLines(100, theme).map(stripAnsiText).join('\n');
    assert.match(shortcuts, /\/mode/);
    assert.match(shortcuts, /Shift\+Tab/);

    assert.equal(formatExecutionModeLabel('turbo', false), '! Turbo');
    assert.equal(formatExecutionModeLabel('turbo', true), '⚡ Turbo');

    const asciiTheme = createChatTheme({ color: false, unicode: false, isTty: true });
    const asciiTurbo = renderStatusStripLine(
      { executionMode: 'turbo', modelMode: 'auto', modelId: 'gemini-3.1-flash-lite', sessionTokens: 4142, localSavedCount: 0 },
      100,
      asciiTheme
    );
    assert.match(asciiTurbo, /! Turbo - Auto - gemini-3\.1-flash-lite/);

    for (const mode of ['ask', 'smart', 'turbo'] as const) {
      for (const cols of [48, 64, 80, 120]) {
        const line = renderStatusStripLine(
          { executionMode: mode, modelMode: 'auto', modelId: 'gemini-3.1-flash-lite', sessionTokens: 4142, localSavedCount: 0 },
          cols,
          theme
        );
        const plain = stripAnsiText(line);
        assert.ok(
          visibleLength(line) <= cols - 1,
          `mode=${mode} cols=${cols} overflowed: ${visibleLength(line)} "${plain}"`
        );
        assert.ok(plain.includes('~4142 tok'), `mode=${mode} cols=${cols} clipped token counter: "${plain}"`);
      }
    }
  });

  it('deduplicates auth.login privacy note and clears Spotlight Sweep lines with ESC[2K\\r on finish', () => {
    const reason = HANDOFF_TOPICS['auth.login'].reason;
    assert.match(reason, /never sent to Gemini/i);
    const doSrc = fs.readFileSync(path.join(process.cwd(), 'src/commands/agent/do.ts'), 'utf8');
    assert.equal(doSrc.includes('stay strictly local on your device and are never sent to Gemini'), false);

    const chunks: string[] = [];
    const bar = createByteProgress('Downloading patch', 100, {
      spotlight: true,
      stream: {
        isTTY: true,
        columns: 80,
        write: (s: string) => {
          chunks.push(s);
          return true;
        },
      },
      color: true,
      unicode: true,
      noAnim: false,
    });
    bar.update(50);
    chunks.length = 0;
    bar.finish('Updated v1.0.13 -> v1.0.14');
    const finishRaw = chunks.join('');
    assert.ok(finishRaw.includes('\x1b[2K\r'), 'Spotlight finish must write \\x1b[2K\\r before completed lines');
    assert.equal(
      (finishRaw.match(/\x1b\[2K\r/g) || []).length >= 2,
      true,
      'Must clear both completed Line 1 and Line 2'
    );
  });
});
