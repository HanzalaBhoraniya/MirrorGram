import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getActionByName } from '../src/core/action_registry.ts';
import { runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import {
  parseStage1RouteOutput,
  resolveHandoffTarget,
  validateStage2Decision,
} from '../src/core/agent_router.ts';
import { isTextGenerationModel, type ResolvedAiConfig } from '../src/core/ai_client.ts';
import { execTsxSync, spawnTsxSync } from './helpers/tsx.ts';

const REPO_ROOT = process.cwd();

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runIsolated(tmpDir: string, code: string): string {
  return execTsxSync(['--input-type=module', '-e', code], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      TELEGRAM_STUDIO_DATA_DIR: tmpDir,
      MIRRORGRAM_MASTER_KEY: '',
      GEMINI_API_KEY: '',
      MIRRORGRAM_AI_KEY: '',
      NO_COLOR: '1',
    },
    encoding: 'utf8',
    timeout: 30_000,
  }).trim();
}

const FAKE_AI_CONFIG: ResolvedAiConfig = {
  configured: true,
  sttConfigured: true,
  fallback: null,
  modelMode: 'auto',
  sources: { provider: 'default', apiKey: 'db', model: 'auto' },
  chat: {
    provider: 'gemini',
    apiKey: 'AIzaSyLiveBugRegressionTestKey00000000',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
  stt: {
    provider: 'gemini',
    apiKey: 'AIzaSyLiveBugRegressionTestKey00000000',
    model: 'gemini-3.5-flash-lite',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
};

test('rebrand.toggle and rebrand.config are registered and route "enable rebrand engine" without fake handoffs', async () => {
  const toggleAction = getActionByName('rebrand.toggle');
  assert.ok(toggleAction, 'rebrand.toggle must be registered');
  assert.equal(toggleAction.domain, 'rebrand');
  assert.equal(toggleAction.riskTier, 'confirm');
  const toggleValidated = toggleAction.validate({ enabled: true, cover_mode: 1 });
  assert.equal(toggleValidated.ok, true);
  if (toggleValidated.ok) {
    assert.equal(
      toggleAction.buildCommand(toggleValidated.params),
      'mirrorgram rebrand toggle --enable --cover-mode 1'
    );
  }
  const disableValidated = toggleAction.validate({ enabled: false });
  assert.equal(disableValidated.ok, true);
  if (disableValidated.ok) {
    assert.equal(
      toggleAction.buildCommand(disableValidated.params),
      'mirrorgram rebrand toggle --disable'
    );
  }

  const configAction = getActionByName('rebrand.config');
  assert.ok(configAction, 'rebrand.config must be registered');
  assert.equal(configAction.domain, 'rebrand');
  assert.equal(configAction.validate({}).ok, false, 'rebrand.config requires at least one change');
  assert.equal(
    configAction.validate({ swap: ['invalid_without_equals'] }).ok,
    false,
    'rebrand.config validates old=new swap syntax'
  );
  const cfgValidated = configAction.validate({
    swap: ['@old=@new'],
    strip_unlisted: true,
    cover_mode: 2,
  });
  assert.equal(cfgValidated.ok, true);
  if (cfgValidated.ok) {
    const cmd = configAction.buildCommand(cfgValidated.params);
    assert.match(cmd, /mirrorgram rebrand config/);
    assert.match(cmd, /--swap @old=@new/);
    assert.match(cmd, /--strip-unlisted on/);
    assert.match(cmd, /--cover-mode 2/);
  }

  // End-to-end routing: "enable rebrand engine" routes to confirm_plan(rebrand.toggle), never handoff
  const res = await runTwoStageAgentLoop({
    userRequest: 'enable rebrand engine',
    config: FAKE_AI_CONFIG,
    checkPrerequisites: () => null,
    runReadTool: async () => ({}),
    askUser: async () => null,
    confirmPlan: async () => 'run',
    callAiStage1: async () => ({
      text: JSON.stringify({ domains: ['rebrand'], handoff: 'rebrand.toggle', direct_reply: null }),
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      usedFallback: false,
    }),
    callAiStage2: async () => ({
      text: JSON.stringify({
        type: 'confirm_plan',
        summary: 'Enable rebrand engine',
        steps: [{ tool: 'rebrand.toggle', args: { enabled: true }, warnings: [] }],
        notes: [],
      }),
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      usedFallback: false,
    }),
  });
  assert.equal(res.status, 'confirmed');
  assert.equal(res.plan?.steps[0]?.tool, 'rebrand.toggle');
  assert.equal(res.plan?.steps[0]?.equivalent_command, 'mirrorgram rebrand toggle --enable');
});

test('Stage-1 and Stage-2 handoff validation strictly rejects unknown handoff topics and commands', () => {
  const parsedUnknown = parseStage1RouteOutput(
    JSON.stringify({ domains: ['rebrand'], handoff: 'enable rebrand engine', direct_reply: null })
  );
  assert.equal(parsedUnknown.handoff, null, 'unknown Stage-1 handoff must be cleared');
  assert.deepEqual(parsedUnknown.domains, ['rebrand']);

  const parsedValid = parseStage1RouteOutput(
    JSON.stringify({ domains: [], handoff: 'auth.login', direct_reply: null })
  );
  assert.equal(parsedValid.handoff, 'auth.login');

  assert.equal(resolveHandoffTarget('rebrand'), null);
  assert.equal(resolveHandoffTarget('unknown_topic'), null);
  assert.equal(resolveHandoffTarget('random_gemini_key_guess'), null);
  assert.equal(resolveHandoffTarget('auth.login')?.command, 'mirrorgram auth login');
  assert.equal(resolveHandoffTarget('ai.setup')?.command, 'mirrorgram ai setup');

  assert.throws(
    () =>
      validateStage2Decision({
        type: 'handoff',
        command: 'mirrorgram rebrand toggle --enable',
        reason: 'bogus handoff',
      }),
    /Disallowed handoff command/
  );
  const validHandoff = validateStage2Decision({
    type: 'handoff',
    command: 'mirrorgram ai model',
    reason: 'Pick Gemini model locally',
  });
  assert.equal(validHandoff.type, 'handoff');
  if (validHandoff.type === 'handoff') {
    assert.equal(validHandoff.command, 'mirrorgram ai model');
  }
});

test('isTextGenerationModel excludes transcribe models from text-model pool', () => {
  assert.equal(
    isTextGenerationModel({
      id: 'gemini-3.5-transcribe',
      displayName: 'Gemini 3.5 Transcribe',
      supportedGenerationMethods: ['generateContent'],
    }),
    false
  );
  assert.equal(
    isTextGenerationModel({
      id: 'gemini-transcribe-1',
      displayName: 'Gemini Transcribe 1',
      supportedGenerationMethods: ['generateContent'],
    }),
    false
  );
  assert.equal(
    isTextGenerationModel({
      id: 'gemini-3.5-flash-lite',
      displayName: 'Gemini 3.5 Flash Lite',
      supportedGenerationMethods: ['generateContent'],
    }),
    true
  );
});

test('scripted ai setup auto-probes past a 404 model and rejects/does not save 401 keys', () => {
  const tmpDir = createTempDir('mg-setup-probe-');
  try {
    const out = runIsolated(
      tmpDir,
      `
      import assert from 'node:assert/strict';
      import { runScriptedAiSetup } from './src/commands/ai/setup.ts';
      import { db, initializeCoreStorage } from './src/core/db.ts';
      import { createColorizer } from './src/core/output.ts';

      await initializeCoreStorage();
      const c = createColorizer(false);
      const globalOpts = {
        dryRun: false,
        json: true,
        yes: true,
        color: false,
        noAnim: true,
        ignoreConfig: true,
        config: { values: {}, dataDir: ${JSON.stringify(tmpDir)}, configPath: null },
      };

      const captured = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk) => {
        captured.push(String(chunk));
        return true;
      });

      // 1) Invalid 401 key must NOT be saved and must emit ok:false + throw exitCode=1
      const badFetch = async () =>
        new Response(JSON.stringify({ error: { message: 'API key not valid' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      let threw401 = false;
      try {
        await runScriptedAiSetup({
          apiKey: 'AIzaSyInvalidKey12345678901234567890',
          globalOpts,
          c,
          fetchImpl: badFetch,
        });
      } catch (err) {
        threw401 = true;
        assert.equal(err.exitCode, 1);
        assert.equal(err.alreadyEmittedJson, true);
      }
      assert.equal(threw401, true);
      assert.equal(db.getAiSettingRaw('ai.api_key'), null, '401 key must never be saved');
      const errJson = JSON.parse(captured.join(''));
      assert.equal(errJson.ok, false);
      assert.equal(errJson.saved, false);

      // 2) Valid key where default gemini-2.5-flash & top candidate return 404 probes next live model
      captured.length = 0;
      const probed = [];
      const goodFetch = async (url) => {
        const u = String(url);
        if (u.includes('/models?')) {
          return new Response(
            JSON.stringify({
              models: [
                { name: 'models/gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash Lite', supportedGenerationMethods: ['generateContent'] },
                { name: 'models/gemini-3.5-flash', displayName: 'Gemini 3.5 Flash', supportedGenerationMethods: ['generateContent'] },
                { name: 'models/gemini-3.5-transcribe', displayName: 'Gemini 3.5 Transcribe', supportedGenerationMethods: ['generateContent'] },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        probed.push(u);
        if (u.includes('gemini-3.5-flash-lite')) {
          return new Response(JSON.stringify({ error: { message: 'Model not found' } }), {
            status: 404,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      };

      await runScriptedAiSetup({
        apiKey: 'AIzaSyValidKey1234567890123456789012',
        globalOpts,
        c,
        fetchImpl: goodFetch,
      });
      const okJson = JSON.parse(captured.join(''));
      assert.equal(okJson.ok, true);
      assert.equal(okJson.saved, true);
      assert.equal(okJson.mode, 'auto');
      assert.equal(okJson.model, 'gemini-3.5-flash');
      assert.equal(okJson.available_model_count, 2, 'transcribe model excluded from pool');
      assert.equal(db.getAiSetting('ai.model_mode'), 'auto');
      assert.equal(db.getAiSetting('ai.active_auto_model'), 'gemini-3.5-flash');
      assert.equal(db.getAiSetting('ai.model'), 'gemini-3.5-flash');
      assert.equal(probed.length, 2, 'should probe past 404 candidate to winner');

      process.stdout.write = origWrite;
      console.log('SETUP_PROBE_OK');
      `
    );
    assert.equal(out.split(/\r?\n/).pop(), 'SETUP_PROBE_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('model cache invalidates on API key fingerprint change, ai model --list --json emits single JSON on error, and doctor warns on Gemini error state', () => {
  const tmpDir = createTempDir('mg-cache-doctor-');
  try {
    // 1) Cache fingerprint invalidation + doctor warn + ai status non-zero exit
    const out = runIsolated(
      tmpDir,
      `
      import assert from 'node:assert/strict';
      import { runDoctorChecks } from './src/commands/doctor.ts';
      import { runGeminiStatusCheck } from './src/commands/ai/status.ts';
      import {
        cacheTextModels,
        getCachedOrFetchTextModels,
        readCachedTextModels,
        saveGeminiVerificationStatus,
      } from './src/core/ai_client.ts';
      import { db, initializeCoreStorage } from './src/core/db.ts';
      import { createColorizer } from './src/core/output.ts';

      await initializeCoreStorage();
      const nowIso = new Date().toISOString();
      cacheTextModels(
        [{ id: 'gemini-3.5-flash-lite', displayName: 'Lite', description: '', inputTokenLimit: 1000, outputTokenLimit: 500, supportedGenerationMethods: ['generateContent'] }],
        nowIso,
        'AIzaSyKeyAAA000000000000000000000000'
      );

      // Same key hits cache
      assert.equal(readCachedTextModels({ apiKey: 'AIzaSyKeyAAA000000000000000000000000' }).expired, false);
      // Different key invalidates cache
      assert.equal(readCachedTextModels({ apiKey: 'AIzaSyKeyBBB000000000000000000000000' }).expired, true);

      let fetchCalls = 0;
      const refreshed = await getCachedOrFetchTextModels('AIzaSyKeyBBB000000000000000000000000', {
        fetchImpl: async () => {
          fetchCalls++;
          return new Response(
            JSON.stringify({
              models: [
                { name: 'models/gemini-3.5-flash', displayName: 'Gemini 3.5 Flash', supportedGenerationMethods: ['generateContent'] },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        },
      });
      assert.equal(fetchCalls, 1, 'must refetch when GEMINI_API_KEY fingerprint changes');
      assert.equal(refreshed[0].id, 'gemini-3.5-flash');

      // Doctor warns on gemini.state === 'error' and separates unavailable from cooling down
      db.setAiSetting('ai.provider', 'gemini');
      db.setAiSetting('ai.api_key', 'AIzaSyKeyBBB000000000000000000000000');
      db.setAiSetting('ai.model', 'gemini-2.5-flash');
      saveGeminiVerificationStatus({
        connected: false,
        provider: 'gemini',
        modelId: 'gemini-2.5-flash',
        latencyMs: 120,
        checkedAt: nowIso,
        errorCode: 404,
        errorMessage: 'HTTP 404 model not found',
      });
      db.upsertAiModelHealth({
        model_id: 'gemini-3.5-flash',
        status: 'unavailable',
        cooldown_until: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        last_error_code: '404',
        last_error: 'not found',
      });

      const report = await runDoctorChecks({ globalOpts: { json: true, color: false } });
      const gemCheck = report.checks.find((ch) => ch.id === 'gemini');
      assert.ok(gemCheck);
      assert.equal(gemCheck.status, 'warn', 'doctor must warn when Gemini state is error');
      assert.match(gemCheck.detail, /1 unavailable/);
      assert.match(gemCheck.detail, /404/);

      // ai status --json throws exitCode 1 with alreadyEmittedJson when failing
      const captured = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = ((chunk) => {
        captured.push(String(chunk));
        return true;
      });
      let statusThrew = false;
      try {
        await runGeminiStatusCheck({
          cached: false,
          interactive: false,
          c: createColorizer(false),
          fetchImpl: async () =>
            new Response(JSON.stringify({ error: { message: 'API key invalid' } }), {
              status: 401,
              headers: { 'content-type': 'application/json' },
            }),
          globalOpts: {
            dryRun: false,
            json: true,
            yes: true,
            color: false,
            noAnim: true,
            ignoreConfig: true,
            config: { values: {}, dataDir: ${JSON.stringify(tmpDir)}, configPath: null },
          },
        });
      } catch (err) {
        statusThrew = true;
        assert.equal(err.exitCode, 1);
        assert.equal(err.alreadyEmittedJson, true);
      }
      process.stdout.write = origWrite;
      assert.equal(statusThrew, true);
      const statusPayload = JSON.parse(captured.join(''));
      assert.equal(statusPayload.ok, false);
      assert.equal(statusPayload.connected, false);

      console.log('CACHE_DOCTOR_STATUS_OK');
      `
    );
    assert.equal(out.split(/\r?\n/).pop(), 'CACHE_DOCTOR_STATUS_OK');

    // 2) Real CLI subprocess check: ai model --list --json emits strictly ONE valid JSON object on failure
    const cliRes = spawnTsxSync(
      [path.join(REPO_ROOT, 'src', 'cli.ts'), 'ai', 'model', '--list', '--refresh', '--json', '--ignore-config'],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          TELEGRAM_STUDIO_DATA_DIR: tmpDir,
          GEMINI_API_KEY: 'AIzaSyDefinitelyInvalidKeyForJsonTest000',
          NO_COLOR: '1',
        },
        encoding: 'utf8',
        timeout: 25_000,
      }
    );
    assert.equal(cliRes.status, 1, `expected exit code 1, got ${cliRes.status} stderr=${cliRes.stderr}`);
    const parsed = JSON.parse(cliRes.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.connected, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
