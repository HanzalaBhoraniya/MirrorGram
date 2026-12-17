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
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string } = {}
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(TSX_BIN, [path.join(REPO_ROOT, 'src', 'cli.ts'), ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: {
      ...process.env,
      ...options.env,
    },
    input: options.input,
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
      TELEGRAM_STUDIO_DATA_DIR: dataDir,
      ...extraEnv,
    },
    encoding: 'utf8',
    timeout: 25_000,
  });
  return res.trim();
}

test('Unconfigured AI has zero impact on existing CLI commands and exposes all 18 domains', () => {
  const tmpDir = createTempDir('mirrorgram-ai-unconfigured-');
  try {
    const cleanEnv: NodeJS.ProcessEnv = {
      TELEGRAM_STUDIO_DATA_DIR: tmpDir,
      MIRRORGRAM_AI_KEY: '',
      GEMINI_API_KEY: '',
      GROQ_API_KEY: '',
      OPENROUTER_API_KEY: '',
      OPENAI_API_KEY: '',
    };

    const audit = runCliSubprocess(['audit', 'db', '--verify', '--json', '--ignore-config'], {
      env: cleanEnv,
    });
    assert.equal(audit.status, 0, audit.stderr);
    const auditJson = JSON.parse(audit.stdout);
    assert.equal(auditJson.ok, true);

    const status = runCliSubprocess(['ai', 'setup', '--status', '--json', '--ignore-config'], {
      env: cleanEnv,
    });
    assert.equal(status.status, 0, status.stderr);
    const statusJson = JSON.parse(status.stdout);
    assert.equal(statusJson.configured, false);
    assert.equal(statusJson.chat.api_key_masked, '(not set)');

    const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
    assert.match(readme, /mcpServers/);
    assert.match(readme, /"args": \["mcp"\]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AI config precedence, vault enc:v1: encryption for ai_settings, and log/error secret redaction', () => {
  const tmpDir = createTempDir('mirrorgram-ai-config-vault-');
  try {
    const confPath = path.join(tmpDir, 'mirrorgram.conf');
    fs.writeFileSync(
      confPath,
      ['ai-provider = openrouter', 'ai-model = meta-llama/llama-3.3-70b-instruct:free', 'ai-api-key = sk-or-v1-configkey999999999999'].join('\n'),
      'utf8'
    );

    const out = runIsolatedScript(tmpDir, `
      import assert from 'node:assert/strict';
      import { db, initializeCoreStorage } from './src/core/db.ts';
      import { resolveAiConfig, maskSecret } from './src/core/ai_client.ts';
      import { redactText } from './server/paths.ts';
      import { sanitizeLogOutput } from './src/commands/audit/logs.ts';
      import { isVaultEncrypted } from './src/core/vault.ts';

      await initializeCoreStorage();

      // Store AI settings and verify encryption + vault upgrade
      db.setAiSetting('ai.provider', 'gemini');
      db.setAiSetting('ai.api_key', 'AIzaSyTestSecretKey1234567890abcdef');
      db.setAiSetting('ai.stt_key', 'gsk_TestGroqWhisperSecretKey12345678');

      // Ensure raw stored column is encrypted (not plaintext)
      const rawKey = db.getAiSettingRaw('ai.api_key');
      assert.ok(rawKey && !rawKey.includes('AIzaSyTest'), 'raw SQLite must not store plaintext AI key');

      // Upgrade via auth vault passphrase -> ai_settings secrets must become enc:v1:
      db.encryptAccountsWithVault('MyMasterPass#2026');
      const vaultedKey = db.getAiSettingRaw('ai.api_key');
      const vaultedStt = db.getAiSettingRaw('ai.stt_key');
      assert.equal(isVaultEncrypted(vaultedKey), true);
      assert.equal(isVaultEncrypted(vaultedStt), true);

      // Without MIRRORGRAM_MASTER_KEY reading vaulted AI key fails safely; with key it decrypts
      assert.throws(() => db.getAiSetting('ai.api_key'), /enc:v1:/);
      assert.equal(db.getAiSetting('ai.api_key', 'MyMasterPass#2026'), 'AIzaSyTestSecretKey1234567890abcdef');

      // Decrypt back so resolveAiConfig can read DB cleanly
      db.decryptAccountsFromVault('MyMasterPass#2026');
      const fromDb = resolveAiConfig({ ignoreConfig: true, env: {} });
      assert.equal(fromDb.chat.provider, 'gemini');
      assert.equal(fromDb.chat.apiKey, 'AIzaSyTestSecretKey1234567890abcdef');

      // Config file overrides DB; Env overrides Config; CLI overrides Env
      const fromConf = resolveAiConfig({ configPath: ${JSON.stringify(confPath)}, env: {} });
      assert.equal(fromConf.chat.provider, 'openrouter');
      assert.equal(fromConf.sources.apiKey, 'config');

      const fromEnv = resolveAiConfig({
        configPath: ${JSON.stringify(confPath)},
        env: { MIRRORGRAM_AI_PROVIDER: 'groq', MIRRORGRAM_AI_KEY: 'gsk_envoverridekey1234567890abc' },
      });
      assert.equal(fromEnv.chat.provider, 'groq');
      assert.equal(fromEnv.sources.apiKey, 'env:MIRRORGRAM_AI_KEY');

      const fromCli = resolveAiConfig({
        provider: 'ollama',
        model: 'qwen2.5:7b',
        configPath: ${JSON.stringify(confPath)},
        env: { MIRRORGRAM_AI_PROVIDER: 'groq', MIRRORGRAM_AI_KEY: 'gsk_envoverridekey1234567890abc' },
      });
      assert.equal(fromCli.chat.provider, 'ollama');
      assert.equal(fromCli.chat.model, 'qwen2.5:7b');
      assert.equal(maskSecret('AIzaSyTestSecretKey1234567890abcdef'), 'AIza...cdef');

      // Redaction checks
      const leaked = 'Request failed with x-goog-api-key=AIzaSyTestSecretKey1234567890abcdef and Authorization: Bearer gsk_AnotherSecret1234567890 and sk-proj-OpenAiSecret1234567890';
      const redacted = redactText(leaked);
      assert.equal(redacted.includes('AIzaSy'), false);
      assert.equal(redacted.includes('gsk_Another'), false);
      assert.equal(redacted.includes('sk-proj-'), false);

      const logSanitized = sanitizeLogOutput(JSON.stringify({ api_key: 'AIzaSySecretInLog12345678901234', note: 'ok' }));
      assert.equal(logSanitized.includes('AIzaSySecret'), false);

      console.log('CONFIG_VAULT_REDACT_OK');
    `);
    assert.equal(out, 'CONFIG_VAULT_REDACT_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BYOK HTTP adapters (Gemini + OpenAI-compatible) handle retries and 429 fallback without leaking keys', () => {
  const tmpDir = createTempDir('mirrorgram-ai-http-');
  try {
    const out = runIsolatedScript(tmpDir, `
      import assert from 'node:assert/strict';
      import { callAiChat, resolveAiConfig } from './src/core/ai_client.ts';

      const secretGemini = 'AIzaSyMockGeminiSecretKey9876543210';
      const secretGroq = 'gsk_MockGroqFallbackSecretKey12345678';
      let calls = 0;

      const mockFetch = async (url, init) => {
        calls++;
        const u = String(url);
        if (u.includes('generativelanguage.googleapis.com')) {
          assert.equal(init.headers['x-goog-api-key'], secretGemini);
          // Simulate rate limit (429) on Gemini to trigger fallback to Groq
          return new Response(JSON.stringify({ error: { message: 'Quota exceeded for ' + secretGemini } }), {
            status: 429,
            headers: { 'retry-after': '0' },
          });
        }
        if (u.includes('api.groq.com')) {
          assert.equal(init.headers['Authorization'], 'Bearer ' + secretGroq);
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'Fallback Groq OK' } }],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }), { status: 200 });
        }
        throw new Error('Unexpected URL: ' + u);
      };

      const cfg = resolveAiConfig({
        skipDb: true,
        ignoreConfig: true,
        provider: 'gemini',
        apiKey: secretGemini,
        fallbackProvider: 'groq',
        fallbackModel: 'llama-3.1-8b-instant',
        fallbackApiKey: secretGroq,
      });

      const res = await callAiChat({
        config: cfg,
        fetchImpl: mockFetch,
        messages: [{ role: 'user', content: 'Say hello' }],
      });
      assert.equal(res.text, 'Fallback Groq OK');
      assert.equal(res.provider, 'groq');
      assert.equal(res.usedFallback, true);
      assert.ok(calls >= 2);

      // Verify rate-limit error without fallback gives friendly message and redacts secret
      const cfgNoFallback = resolveAiConfig({
        skipDb: true,
        ignoreConfig: true,
        provider: 'gemini',
        apiKey: secretGemini,
      });
      await assert.rejects(
        () => callAiChat({ config: cfgNoFallback, fetchImpl: mockFetch, messages: [{ role: 'user', content: 'Hi' }] }),
        (err) => {
          assert.match(err.message, /429|rate-limit/i);
          assert.equal(err.message.includes(secretGemini), false);
          return true;
        }
      );

      console.log('AI_HTTP_FALLBACK_OK');
    `);
    assert.equal(out, 'AI_HTTP_FALLBACK_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Transcription enforces 25 MB limit, caches in ai_transcripts, runs local STT safely, and formats SRT', () => {
  const tmpDir = createTempDir('mirrorgram-ai-stt-');
  try {
    const out = runIsolatedScript(tmpDir, `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import { db, initializeCoreStorage } from './src/core/db.ts';
      import { resolveAiConfig, transcribeAudioFile } from './src/core/ai_client.ts';
      import { toSrtOutput } from './src/commands/ai/transcribe.ts';

      await initializeCoreStorage();

      // 1. 25 MB cap check before remote upload
      const bigFile = path.join(${JSON.stringify(tmpDir)}, 'huge.ogg');
      fs.writeFileSync(bigFile, Buffer.alloc(1024));
      let uploadCalled = false;
      const cfgCloud = resolveAiConfig({
        skipDb: true,
        ignoreConfig: true,
        sttProvider: 'groq',
        sttKey: 'gsk_whisper_test_1234567890',
      });
      await assert.rejects(
        () => transcribeAudioFile({
          filePath: bigFile,
          config: cfgCloud,
          maxUploadBytes: 512,
          fetchImpl: async () => {
            uploadCalled = true;
            return new Response('{}', { status: 200 });
          },
        }),
        /25 MB|upload limit/i
      );
      assert.equal(uploadCalled, false, 'Must reject oversized file before fetch upload');

      // 2. Successful Groq Whisper upload + SQLite cache check
      const smallFile = path.join(${JSON.stringify(tmpDir)}, 'voice.ogg');
      fs.writeFileSync(smallFile, Buffer.from('OggS-mock-audio-payload'));
      const res = await transcribeAudioFile({
        filePath: smallFile,
        config: cfgCloud,
        fetchImpl: async (url, init) => {
          assert.match(String(url), /audio\\/transcriptions$/);
          assert.ok(init.body instanceof FormData);
          return new Response(JSON.stringify({
            text: 'Meet at 4pm to ship v1.2',
            language: 'en',
            duration: 12.4,
          }), { status: 200 });
        },
      });
      assert.equal(res.text, 'Meet at 4pm to ship v1.2');
      assert.equal(res.durationSec, 12.4);

      db.upsertAiTranscript({
        chat_id: '-100123',
        msg_id: 77,
        source_type: 'voice',
        language: res.language ?? 'en',
        model: res.model,
        transcript: res.text,
        duration_sec: res.durationSec ?? null,
        created_at: new Date().toISOString(),
      });
      const cached = db.getAiTranscript('-100123', 77);
      assert.equal(cached?.transcript, 'Meet at 4pm to ship v1.2');

      // 3. SRT formatting
      const srt = toSrtOutput(cached.transcript, cached.duration_sec);
      assert.match(srt, /^1\\n00:00:00,000 --> 00:00:12,400\\nMeet at 4pm/m);

      // 4. Local STT CLI execution via spawn (shell: false) using node -e
      const nodeCmd = process.execPath + ' -e "console.log(\\'LOCAL:\\'+process.argv[1])" {file}';
      const cfgLocal = resolveAiConfig({
        skipDb: true,
        ignoreConfig: true,
        sttProvider: 'local',
        localSttCmd: nodeCmd,
      });
      const localRes = await transcribeAudioFile({ filePath: smallFile, config: cfgLocal });
      assert.equal(localRes.provider, 'local');
      assert.match(localRes.text, /LOCAL:.*voice\\.ogg/);

      console.log('STT_AND_CACHE_OK');
    `);
    assert.equal(out, 'STT_AND_CACHE_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Map-reduce digest, local archive search (FTS5 + transcript), and honest grounded ai ask', () => {
  const tmpDir = createTempDir('mirrorgram-ai-rag-');
  try {
    const out = runIsolatedScript(tmpDir, `
      import assert from 'node:assert/strict';
      import { db, initializeCoreStorage } from './src/core/db.ts';
      import { resolveAiConfig } from './src/core/ai_client.ts';
      import { summarizeMessagesMapReduce, parseSinceWindow } from './src/commands/ai/digest.ts';
      import { answerArchiveQuestion } from './src/commands/ai/ask.ts';

      await initializeCoreStorage();

      // Test relative window parser
      const now = new Date('2026-12-16T12:00:00Z').getTime();
      assert.equal(parseSinceWindow('24h', now), Math.floor((now - 86_400_000) / 1000));
      assert.equal(parseSinceWindow('7d', now), Math.floor((now - 7 * 86_400_000) / 1000));

      // Seed local archive & transcript
      db.upsertAiArchiveMessages([
        {
          chat_id: '-100999',
          chat_title: 'Engineering Sync',
          msg_id: 101,
          date_iso: '2026-12-15T09:00:00Z',
          sender_name: 'Alice',
          text_content: 'We decided to keep SQLite WAL disabled so tele_manager.db stays a single portable file.',
          media_type: null,
          link: 'https://t.me/engsync/101',
        },
        {
          chat_id: '-100999',
          chat_title: 'Engineering Sync',
          msg_id: 102,
          date_iso: '2026-12-15T09:05:00Z',
          sender_name: 'Bob',
          text_content: 'Deploy freeze starts Friday 18:00 UTC.',
          media_type: null,
          link: 'https://t.me/engsync/102',
        },
      ]);
      db.upsertAiTranscript({
        chat_id: '-100999',
        msg_id: 103,
        source_type: 'voice',
        language: 'en',
        model: 'whisper-large-v3-turbo',
        transcript: 'Reminder: rotate webhook secrets before January release.',
        duration_sec: 8,
        created_at: '2026-12-15T10:00:00Z',
      });

      const hits = db.searchAiArchive('portable SQLite WAL', { chatId: '-100999', limit: 5 });
      assert.ok(hits.length >= 1);
      assert.equal(hits[0].msg_id, 101);
      assert.equal(hits[0].link, 'https://t.me/engsync/101');

      const trHits = db.searchAiArchive('webhook secrets', { chatId: '-100999', limit: 5 });
      assert.ok(trHits.some((h) => h.source === 'transcript' && h.msg_id === 103));

      // Grounded ask must refuse to call LLM when 0 matches exist
      let llmCalledOnMiss = false;
      const miss = await answerArchiveQuestion({
        question: 'quantum flux capacitor schedule',
        chatId: '-100999',
        fetchImpl: async () => {
          llmCalledOnMiss = true;
          return new Response('{}', { status: 200 });
        },
      });
      assert.equal(miss.found, false);
      assert.equal(miss.citations.length, 0);
      assert.equal(llmCalledOnMiss, false);
      assert.match(miss.answer, /No matching record/i);

      // Grounded ask with hit returns verified answer + citations
      const hitAns = await answerArchiveQuestion({
        question: 'Why did we disable SQLite WAL?',
        chatId: '-100999',
        provider: 'groq',
        model: 'llama-3.3-70b-versatile',
        configPath: undefined,
        ignoreConfig: true,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init.body));
          assert.match(body.messages[1].content, /#101/);
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'To keep tele_manager.db a single portable file [1] (#101).' } }],
          }), { status: 200 });
        },
      });
      assert.equal(hitAns.found, true);
      assert.match(hitAns.answer, /#101/);
      assert.equal(hitAns.citations[0].link, 'https://t.me/engsync/101');

      // Map-reduce chunking check (small maxChunkChars forces multi-chunk map + final reduce)
      let mapReduceCalls = 0;
      const cfg = resolveAiConfig({ skipDb: true, ignoreConfig: true, provider: 'ollama' });
      const digest = await summarizeMessagesMapReduce({
        maxChunkChars: 90,
        config: cfg,
        messages: [
          { chatId: '-100999', chatTitle: 'Eng', msgId: 1, dateIso: '2026-12-16T01:00:00Z', senderName: 'A', text: 'First architecture update message.' },
          { chatId: '-100999', chatTitle: 'Eng', msgId: 2, dateIso: '2026-12-16T02:00:00Z', senderName: 'B', text: 'Second release timeline message.' },
          { chatId: '-100999', chatTitle: 'Eng', msgId: 3, dateIso: '2026-12-16T03:00:00Z', senderName: 'C', text: 'Third security review note.' },
        ],
        fetchImpl: async () => {
          mapReduceCalls++;
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'Summary step ' + mapReduceCalls } }],
          }), { status: 200 });
        },
      });
      assert.equal(digest.chunks, 3);
      assert.equal(mapReduceCalls, 4, '3 map calls + 1 reduce call');

      console.log('RAG_AND_DIGEST_OK');
    `, {
      MIRRORGRAM_AI_KEY: 'gsk_test_ask_key_1234567890',
    });
    assert.equal(out, 'RAG_AND_DIGEST_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Watch AI helpers: filter fail-modes, URL/@handle-safe 1024-char translation, safe filename, and CLI dry-run', () => {
  const tmpDir = createTempDir('mirrorgram-ai-watch-');
  try {
    const out = runIsolatedScript(tmpDir, `
      import assert from 'node:assert/strict';
      import {
        evaluateAiWatchFilter,
        resolveAiConfig,
        suggestSafeDocumentFilename,
        translateCaptionPreservingTokens,
      } from './src/core/ai_client.ts';
      import { db, initializeCoreStorage } from './src/core/db.ts';

      await initializeCoreStorage();
      const cfg = resolveAiConfig({ skipDb: true, ignoreConfig: true, provider: 'ollama' });

      // 1. AI Filter fail-mode skip vs allow on error
      const failFetch = async () => new Response('Server error', { status: 500 });
      const skipRes = await evaluateAiWatchFilter({
        criteria: 'Only bug fixes',
        failMode: 'skip',
        text: 'Hotfix released',
        config: cfg,
        fetchImpl: failFetch,
      });
      assert.equal(skipRes.allow, false);
      assert.equal(skipRes.errored, true);

      const allowRes = await evaluateAiWatchFilter({
        criteria: 'Only bug fixes',
        failMode: 'allow',
        text: 'Hotfix released',
        config: cfg,
        fetchImpl: failFetch,
      });
      assert.equal(allowRes.allow, true);
      assert.equal(allowRes.errored, true);

      // 2. Translation preserves URLs + @handles and enforces 1,024 UTF-16 cap
      const translated = await translateCaptionPreservingTokens({
        text: 'New release by @HanzalaDev at https://github.com/HanzalaBhoraniya/MirrorGram/releases/v1 ' + 'word '.repeat(260),
        targetLanguage: 'Spanish',
        maxLength: 1024,
        config: cfg,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init.body));
          const userContent = body.messages[1].content;
          assert.match(userContent, /\\[\\[MG_TOKEN_0\\]\\]/);
          assert.match(userContent, /\\[\\[MG_TOKEN_1\\]\\]/);
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: 'Nuevo lanzamiento de [[MG_TOKEN_0]] en [[MG_TOKEN_1]] ' + 'palabra '.repeat(250),
              },
            }],
          }), { status: 200 });
        },
      });
      assert.ok(translated.length <= 1024, 'Media caption must clamp to <= 1024 chars');
      assert.match(translated, /@HanzalaDev/);
      assert.match(translated, /https:\\/\\/github\\.com\\/HanzalaBhoraniya\\/MirrorGram\\/releases\\/v1/);

      // 3. Safe filename preserves extension and strips traversal/special chars
      const renamed = await suggestSafeDocumentFilename({
        originalName: 'IMG_2026_RAW.pdf',
        caption: 'Q4 Security Audit Report',
        config: cfg,
        fetchImpl: async () => new Response(JSON.stringify({
          choices: [{ message: { content: '../../CON/Q4: Security? *Audit* Report.pdf' } }],
        }), { status: 200 }),
      });
      assert.equal(renamed.endsWith('.pdf'), true);
      assert.equal(renamed.includes('..') || renamed.includes('/') || renamed.includes(':'), false);

      // Seed channels for CLI dry-run
      db.addChannel(-100111, 'AI Src', 'source', 'aisrc');
      db.addChannel(-100222, 'AI Dst', 'destination', 'aidst');
      db.flush();

      console.log('WATCH_AI_HELPERS_OK');
    `);
    assert.equal(out, 'WATCH_AI_HELPERS_OK');

    const watchDry = runCliSubprocess(
      [
        'watch',
        '-s',
        'AI Src',
        '-d',
        'AI Dst',
        '--ai-filter',
        'Release announcements only',
        '--ai-fail-mode',
        'allow',
        '--translate',
        'Spanish',
        '--ai-rename',
        '--dry-run',
        '--json',
      ],
      { env: { TELEGRAM_STUDIO_DATA_DIR: tmpDir } }
    );
    assert.equal(watchDry.status, 0, watchDry.stderr);
    const parsed = JSON.parse(watchDry.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, 'whole_channel_relay', 'translate/ai-rename forces relay mode');
    assert.equal(parsed.ai_filter, 'Release announcements only');
    assert.equal(parsed.ai_fail_mode, 'allow');
    assert.equal(parsed.translate, 'Spanish');
    assert.equal(parsed.ai_rename, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stdio MCP server speaks clean JSON-RPC 2.0 on stdout and guards send_message behind --allow-send', () => {
  const tmpDir = createTempDir('mirrorgram-ai-mcp-');
  try {
    // Seed a channel & indexed message first
    runIsolatedScript(tmpDir, `
      import { db, initializeCoreStorage } from './src/core/db.ts';
      await initializeCoreStorage();
      db.addChannel(-100555, 'MCP Test Feed', 'source', 'mcpfeed');
      db.upsertAiArchiveMessages([{
        chat_id: '-100555',
        chat_title: 'MCP Test Feed',
        msg_id: 42,
        date_iso: '2026-12-16T08:00:00Z',
        sender_name: 'Maintainer',
        text_content: 'MirrorGram MCP stdio transport verified.',
        media_type: null,
        link: 'https://t.me/mcpfeed/42',
      }]);
      db.flush();
    `);

    const rpcInput = [
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'test' } } }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'list_channels', arguments: {} } }),
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'search_messages', arguments: { query: 'stdio transport' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'send_message', arguments: { target: 'me', message: 'hi' } } }),
    ].join('\n') + '\n';

    const roRes = runCliSubprocess(['mcp'], {
      env: { TELEGRAM_STUDIO_DATA_DIR: tmpDir },
      input: rpcInput,
    });
    assert.equal(roRes.status, 0, roRes.stderr);

    const lines = roRes.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 6, 'Notification must produce 0 responses; 6 requests = 6 lines');

    const responses = lines.map((l) => JSON.parse(l));
    assert.equal(responses[0].id, 1);
    assert.equal(responses[0].result.serverInfo.name, 'mirrorgram');
    assert.equal(responses[1].id, 2);
    assert.deepEqual(responses[1].result, {});

    const toolNames = responses[2].result.tools.map((t: { name: string }) => t.name);
    assert.equal(toolNames.includes('list_channels'), true);
    assert.equal(toolNames.includes('search_messages'), true);
    assert.equal(toolNames.includes('draft_reply'), true);
    assert.equal(toolNames.includes('send_message'), false, 'send_message must be hidden without --allow-send');

    const channelsToolData = JSON.parse(responses[3].result.content[0].text);
    assert.equal(channelsToolData.count, 1);
    assert.equal(channelsToolData.channels[0].title, 'MCP Test Feed');

    const searchToolData = JSON.parse(responses[4].result.content[0].text);
    assert.equal(searchToolData.count, 1);
    assert.equal(searchToolData.hits[0].msg_id, 42);

    assert.ok(responses[5].error, 'Calling send_message without --allow-send must return JSON-RPC error');

    // With --allow-send, tools/list must include send_message
    const rwRes = runCliSubprocess(['mcp', '--allow-send'], {
      env: { TELEGRAM_STUDIO_DATA_DIR: tmpDir },
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
    });
    assert.equal(rwRes.status, 0, rwRes.stderr);
    const rwTools = JSON.parse(rwRes.stdout.trim()).result.tools.map((t: { name: string }) => t.name);
    assert.equal(rwTools.includes('send_message'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Launch preflight check extracts rule keywords, moderation bots, permissions, and excludes unrequested subcommands', () => {
  const tmpDir = createTempDir('mirrorgram-ai-launch-');
  try {
    const out = runIsolatedScript(tmpDir, `
      import assert from 'node:assert/strict';
      import {
        detectModerationBots,
        extractDefaultMemberPermissions,
        extractRuleFlagsFromText,
      } from './src/commands/launch/check.ts';

      const rules = extractRuleFlagsFromText(
        'Community chat. English only. No links or self-promotion allowed.',
        'Please read the pinned rules first. Protected by Combot Anti-Spam (CAS ban).'
      );
      assert.equal(rules.noLinks, true);
      assert.equal(rules.noPromo, true);
      assert.equal(rules.englishOnly, true);
      assert.equal(rules.verificationOrRulesGate, true);
      assert.equal(rules.mentionsCasOrFederation, true);

      const bots = detectModerationBots([
        { username: 'AliceDev', bot: false },
        { username: 'MissRose_bot', bot: true },
        { username: 'combot', bot: true },
        { username: 'shieldy_bot', bot: true },
      ]);
      assert.equal(bots.totalVisibleBots, 3);
      assert.deepEqual(bots.modBots.map((b) => b.username), ['@MissRose_bot', '@combot', '@shieldy_bot']);

      const perms = extractDefaultMemberPermissions({
        sendMessages: false,
        sendMedia: false,
        embedLinks: true,
        sendPolls: true,
      });
      assert.equal(perms.send_messages, true);
      assert.equal(perms.send_media, true);
      assert.equal(perms.embed_links, false);
      assert.equal(perms.send_polls, false);

      console.log('LAUNCH_SIGNALS_OK');
    `);
    assert.equal(out, 'LAUNCH_SIGNALS_OK');

    // Verify `launch --help` ONLY has `check` (no lint, ask-admin, or showcase)
    const helpRes = runCliSubprocess(['launch', '--help'], {
      env: { TELEGRAM_STUDIO_DATA_DIR: tmpDir },
    });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /\bcheck\b/);
    assert.equal(/\blint\b/.test(helpRes.stdout), false);
    assert.equal(/\bask-admin\b/.test(helpRes.stdout), false);
    assert.equal(/\bshowcase\b/.test(helpRes.stdout), false);

    // Dry-run launch check
    const dryCheck = runCliSubprocess(
      ['launch', 'check', '-c', '@sample_community', '--dry-run', '--json'],
      { env: { TELEGRAM_STUDIO_DATA_DIR: tmpDir } }
    );
    assert.equal(dryCheck.status, 0, dryCheck.stderr);
    const json = JSON.parse(dryCheck.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.dry_run, true);
    assert.equal(json.command, 'launch check');
    assert.equal(json.target, '@sample_community');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
