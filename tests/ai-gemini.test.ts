import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = process.cwd();
const TSX_BIN = path.join(
  REPO_ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
);

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCliSubprocess(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(TSX_BIN, [path.join(REPO_ROOT, 'src', 'cli.ts'), ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: {
      ...process.env,
      ...options.env,
    },
    encoding: 'utf8',
    timeout: 25_000,
  });
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

function runIsolatedScript(
  dataDir: string,
  code: string,
  extraEnv: NodeJS.ProcessEnv = {}
): string {
  const res = execFileSync(TSX_BIN, ['--input-type=module', '-e', code], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      GEMINI_API_KEY: '',
      MIRRORGRAM_AI_KEY: '',
      TELEGRAM_STUDIO_DATA_DIR: dataDir,
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 25_000,
  });
  return res.trim();
}

test('listGeminiModels sends x-goog-api-key header, follows nextPageToken pagination, filters generateContent only, and sorts sensibly', () => {
  const tmpDir = createTempDir('mirrorgram-gemini-models-');
  try {
    const out = runIsolatedScript(tmpDir, `
      import assert from 'node:assert/strict';
      import { listGeminiModels, formatTokenLimit } from './src/core/ai_client.ts';

      const fakeKey = 'AIzaSyLiveModelsSecretKey1234567890';
      const seenUrls = [];

      const mockFetch = async (url, init) => {
        const u = String(url);
        seenUrls.push(u);
        assert.equal(u.includes(fakeKey), false, 'API key must never appear in query string');
        assert.equal(init.headers['x-goog-api-key'], fakeKey);

        if (!u.includes('pageToken=')) {
          return new Response(JSON.stringify({
            models: [
              {
                name: 'models/text-embedding-004',
                displayName: 'Text Embedding 004',
                supportedGenerationMethods: ['embedContent'],
                inputTokenLimit: 2048,
              },
              {
                name: 'models/gemini-2.5-pro',
                displayName: 'Gemini 2.5 Pro',
                description: 'Reasoning model',
                inputTokenLimit: 1048576,
                outputTokenLimit: 65536,
                supportedGenerationMethods: ['generateContent', 'countTokens'],
              },
              {
                name: 'models/gemma-3-27b-it',
                displayName: 'Gemma 3 27B',
                inputTokenLimit: 131072,
                outputTokenLimit: 8192,
                supportedGenerationMethods: ['generateContent'],
              },
            ],
            nextPageToken: 'page-2-token',
          }), { status: 200 });
        }

        assert.match(u, /pageToken=page-2-token/);
        return new Response(JSON.stringify({
          models: [
            {
              name: 'models/gemini-2.5-flash',
              displayName: 'Gemini 2.5 Flash',
              description: 'Fast multimodal model',
              inputTokenLimit: 1048576,
              outputTokenLimit: 65536,
              supportedGenerationMethods: ['generateContent', 'countTokens'],
            },
            {
              name: 'models/gemini-2.0-flash',
              displayName: 'Gemini 2.0 Flash',
              inputTokenLimit: 1048576,
              outputTokenLimit: 8192,
              supportedGenerationMethods: ['generateContent'],
            },
            {
              name: 'models/gemini-embedding-001',
              displayName: 'Gemini Embedding',
              supportedGenerationMethods: ['embedContent'],
            },
            {
              name: 'models/gemini-2.5-flash-tts',
              displayName: 'Gemini Flash TTS',
              supportedGenerationMethods: ['generateContent'],
            },
          ],
        }), { status: 200 });
      };

      const models = await listGeminiModels(fakeKey, { fetchImpl: mockFetch });
      assert.equal(seenUrls.length, 2, 'Should follow nextPageToken pagination');

      const ids = models.map((m) => m.id);
      assert.equal(ids.some((id) => id.startsWith('models/')), false, 'models/ prefix must be stripped');
      assert.equal(ids.includes('text-embedding-004'), false, 'Embedding-only models must be excluded');
      assert.equal(ids.includes('gemini-embedding-001'), false, 'Embedding-only models must be excluded');
      assert.deepEqual(ids, [
        'gemini-2.0-flash',
        'gemini-2.5-flash',
        'gemini-2.5-pro',
        'gemini-2.5-flash-tts',
        'gemma-3-27b-it',
      ]);
      assert.equal(formatTokenLimit(1048576), '1M tokens');
      assert.equal(formatTokenLimit(131072), '131K tokens');

      console.log('MODELS_LIST_OK');
    `);
    assert.equal(out, 'MODELS_LIST_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('verifyGeminiConnection measures latency and translates 400, 403, 404, 429 cleanly without leaking keys', () => {
  const tmpDir = createTempDir('mirrorgram-gemini-verify-');
  try {
    const out = runIsolatedScript(tmpDir, `
      import assert from 'node:assert/strict';
      import { verifyGeminiConnection } from './src/core/ai_client.ts';

      const secret = 'AIzaSyVerifyConnSecretKey1234567890';

      // Success case
      const okRes = await verifyGeminiConnection(secret, 'gemini-2.5-flash', {
        fetchImpl: async (url, init) => {
          const u = String(url);
          assert.equal(u.includes(secret), false);
          assert.equal(init.headers['x-goog-api-key'], secret);
          return new Response(JSON.stringify({
            candidates: [{ content: { parts: [{ text: 'OK' }] } }],
          }), { status: 200 });
        },
      });
      assert.equal(okRes.connected, true);
      assert.equal(okRes.modelId, 'gemini-2.5-flash');
      assert.equal(typeof okRes.latencyMs, 'number');
      assert.ok(okRes.latencyMs >= 0);

      // Error mappings: 400, 403, 404, 429
      for (const [status, msg, pattern] of [
        [400, 'API key not valid. Please pass a valid API key: ' + secret, /invalid gemini api key/i],
        [403, 'Permission denied for ' + secret, /permission|rejected|403/i],
        [404, 'Model not found for ' + secret, /unavailable|ai model|404/i],
        [429, 'Quota exceeded for ' + secret, /rate limit|quota|429/i],
      ]) {
        const errRes = await verifyGeminiConnection(secret, 'gemini-2.5-flash', {
          fetchImpl: async () => new Response(JSON.stringify({
            error: { message: msg },
          }), { status }),
        });
        assert.equal(errRes.connected, false);
        assert.equal(errRes.errorCode, status);
        assert.match(errRes.errorMessage || '', pattern);
        assert.equal((errRes.errorMessage || '').includes(secret), false, 'Secret must be redacted');
      }

      console.log('VERIFY_STATUS_OK');
    `);
    assert.equal(out, 'VERIFY_STATUS_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Changing Gemini model reuses saved encrypted/vaulted key, verifies new model, updates ai_settings, and masks key in JSON/logs', () => {
  const tmpDir = createTempDir('mirrorgram-gemini-switch-');
  try {
    const out = runIsolatedScript(tmpDir, `
      import assert from 'node:assert/strict';
      import { db, initializeCoreStorage } from './src/core/db.ts';
      import {
        getCachedGeminiStatus,
        saveGeminiVerificationStatus,
      } from './src/core/ai_client.ts';
      import { runChangeGeminiModel } from './src/commands/ai/model.ts';
      import { formatGeminiHeaderBadge, runGeminiStatusCheck } from './src/commands/ai/status.ts';
      import { createColorizer } from './src/core/output.ts';
      import { isVaultEncrypted } from './src/core/vault.ts';

      await initializeCoreStorage();

      const secret = 'AIzaSySwitchModelSecretKey123456abcd';
      db.setAiSetting('ai.provider', 'gemini');
      db.setAiSetting('ai.api_key', secret, { secret: true });
      db.setAiSetting('ai.model', 'gemini-2.0-flash');

      // Encrypt with vault and verify ai model reuses unlocked vault key cleanly
      db.encryptAccountsWithVault('VaultPass#2026');
      assert.equal(isVaultEncrypted(db.getAiSettingRaw('ai.api_key')), true);
      process.env.MIRRORGRAM_MASTER_KEY = 'VaultPass#2026';

      const capturedStdout = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk) => {
        capturedStdout.push(String(chunk));
        return true;
      };

      const mockFetch = async (url, init) => {
        const u = String(url);
        assert.equal(init.headers['x-goog-api-key'], secret);
        assert.equal(u.includes(secret), false);
        if (u.includes('/models?')) {
          return new Response(JSON.stringify({
            models: [
              {
                name: 'models/gemini-2.0-flash',
                displayName: 'Gemini 2.0 Flash',
                inputTokenLimit: 1048576,
                supportedGenerationMethods: ['generateContent'],
              },
              {
                name: 'models/gemini-2.5-flash',
                displayName: 'Gemini 2.5 Flash',
                inputTokenLimit: 1048576,
                supportedGenerationMethods: ['generateContent'],
              },
            ],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ text: 'OK' }] } }],
        }), { status: 200 });
      };

      const c = createColorizer(false);
      await runChangeGeminiModel({
        set: 'gemini-2.5-flash',
        interactive: false,
        c,
        fetchImpl: mockFetch,
        globalOpts: {
          dryRun: false,
          json: true,
          yes: true,
          color: false,
          ignoreConfig: true,
          config: { values: {}, dataDir: ${JSON.stringify(tmpDir)}, configPath: null },
        },
      });

      const modelJson = JSON.parse(capturedStdout.join(''));
      assert.equal(modelJson.ok, true);
      assert.equal(modelJson.connected, true);
      assert.equal(modelJson.previous_model, 'gemini-2.0-flash');
      assert.equal(modelJson.model, 'gemini-2.5-flash');
      assert.equal(modelJson.api_key_masked, 'AIza...abcd');
      assert.equal(capturedStdout.join('').includes(secret), false);

      // Verify saved metadata persisted in ai_settings & cached badge updates
      assert.equal(db.getAiSetting('ai.model'), 'gemini-2.5-flash');
      assert.equal(db.getAiSetting('ai.last_status'), 'connected');
      assert.ok(db.getAiSetting('ai.last_connected_at'));
      assert.equal(isVaultEncrypted(db.getAiSettingRaw('ai.api_key')), true, 'Key must stay vault-encrypted');

      const cached = getCachedGeminiStatus({ ignoreConfig: true });
      assert.equal(cached.state, 'connected');
      assert.equal(cached.modelId, 'gemini-2.5-flash');
      assert.equal(cached.maskedKey, 'AIza...abcd');
      assert.match(formatGeminiHeaderBadge(cached, c), /Gemini Live · gemini-2\\.5-flash/);

      // Run ai status --json and confirm secret is never leaked
      capturedStdout.length = 0;
      await runGeminiStatusCheck({
        cached: false,
        interactive: false,
        c,
        fetchImpl: mockFetch,
        globalOpts: {
          dryRun: false,
          json: true,
          yes: true,
          color: false,
          ignoreConfig: true,
          config: { values: {}, dataDir: ${JSON.stringify(tmpDir)}, configPath: null },
        },
      });
      const statusOut = capturedStdout.join('');
      const statusJson = JSON.parse(statusOut);
      assert.equal(statusJson.ok, true);
      assert.equal(statusJson.connected, true);
      assert.equal(statusJson.api_key_masked, 'AIza...abcd');
      assert.equal(statusOut.includes(secret), false);

      process.stdout.write = origWrite;
      console.log('MODEL_SWITCH_AND_STATUS_OK');
    `);
    assert.equal(out, 'MODEL_SWITCH_AND_STATUS_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Unconfigured Gemini leaves non-AI commands unaffected and reports ○ Gemini Not Connected', () => {
  const tmpDir = createTempDir('mirrorgram-gemini-optional-');
  try {
    const cleanEnv: NodeJS.ProcessEnv = {
      TELEGRAM_STUDIO_DATA_DIR: tmpDir,
      GEMINI_API_KEY: '',
      MIRRORGRAM_AI_KEY: '',
    };

    const audit = runCliSubprocess(['audit', 'db', '--verify', '--json', '--ignore-config'], {
      env: cleanEnv,
    });
    assert.equal(audit.status, 0, audit.stderr);
    assert.equal(JSON.parse(audit.stdout).ok, true);

    const statusCached = runCliSubprocess(['ai', 'status', '--cached', '--json', '--ignore-config'], {
      env: cleanEnv,
    });
    assert.equal(statusCached.status, 0, statusCached.stderr);
    const json = JSON.parse(statusCached.stdout);
    assert.equal(json.configured, false);
    assert.equal(json.state, 'not_configured');
    assert.equal(json.api_key_masked, '(not set)');

    const aiHelp = runCliSubprocess(['ai', '--help'], { env: cleanEnv });
    assert.equal(aiHelp.status, 0, aiHelp.stderr);
    assert.match(aiHelp.stdout, /\bsetup\b/);
    assert.match(aiHelp.stdout, /\bmodel\b/);
    assert.match(aiHelp.stdout, /\bstatus\b/);
    assert.equal(/groq|openrouter|ollama|whisper/i.test(aiHelp.stdout), false);

    const badgeOut = runIsolatedScript(tmpDir, `
      import { getCachedGeminiStatus } from './src/core/ai_client.ts';
      import { formatGeminiHeaderBadge } from './src/commands/ai/status.ts';
      import { createColorizer } from './src/core/output.ts';
      console.log(formatGeminiHeaderBadge(getCachedGeminiStatus({ ignoreConfig: true, env: {} }), createColorizer(false)));
    `);
    assert.match(badgeOut, /○ Gemini Not Connected \(optional\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
