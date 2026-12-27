import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ensureSafeOutputDir,
  inspectSafeFolder,
  MAX_INSPECTED_SUBFOLDERS,
  validateOutputDirectoryPath,
} from '../src/core/safe_paths.ts';
import {
  ACTION_REGISTRY,
  getScopedActionsForDomains,
} from '../src/core/action_registry.ts';
import {
  buildStage2SystemPrompt,
  detectUnsafeLocalFileRequest,
} from '../src/core/agent_router.ts';
import { runTwoStageAgentLoop } from '../src/core/agent_loop.ts';
import { SessionMemory } from '../src/core/agent_session.ts';

function makeTempWorkspace(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('inspectSafeFolder returns quick roots when path is omitted, "roots", or "shortcuts"', () => {
  for (const input of [undefined, '', '   ', 'roots', 'shortcuts']) {
    const res = inspectSafeFolder(input);
    assert.equal(res.mode, 'roots');
    assert.ok(Array.isArray(res.roots));
    assert.ok(res.roots.length >= 1, `expected at least cwd root for input=${String(input)}`);
    const cwdRoot = res.roots.find((r) => r.label === 'cwd');
    assert.ok(cwdRoot, 'expected cwd in quick roots');
    assert.equal(cwdRoot.exists, true);
    assert.equal(typeof cwdRoot.writable, 'boolean');
  }
});

test('inspectSafeFolder returns metadata and non-hidden subfolders only (no filenames, dotfiles, or contents)', () => {
  const tmp = makeTempWorkspace('mg-fs-inspect-');
  try {
    fs.mkdirSync(path.join(tmp, 'Courses'));
    fs.mkdirSync(path.join(tmp, 'Archive'));
    fs.mkdirSync(path.join(tmp, '.git'));
    fs.mkdirSync(path.join(tmp, '.ssh'));
    fs.mkdirSync(path.join(tmp, 'node_modules'));
    fs.mkdirSync(path.join(tmp, '$RECYCLE.BIN'));
    fs.mkdirSync(path.join(tmp, 'System Volume Information'));
    fs.writeFileSync(path.join(tmp, '.env'), 'SECRET_TOKEN=super-secret-value');
    fs.writeFileSync(path.join(tmp, 'private-notes.txt'), 'TOP_SECRET_BODY');

    const res = inspectSafeFolder(tmp);
    assert.equal(res.mode, 'folder');
    assert.equal(res.ok, true);
    assert.equal(res.exists, true);
    assert.equal(res.writable, true);
    assert.equal(res.protected, false);
    assert.equal(res.fileCount, 2);
    assert.equal(res.subfolderCount, 2);
    assert.deepEqual(res.subfolders, ['Archive', 'Courses']);
    assert.equal(res.subfoldersTruncated, false);

    const serialized = JSON.stringify(res);
    assert.ok(!serialized.includes('.env'), 'must never leak dotfile names');
    assert.ok(!serialized.includes('private-notes.txt'), 'must never leak file names');
    assert.ok(!serialized.includes('super-secret-value'), 'must never read file contents');
    assert.ok(!serialized.includes('TOP_SECRET_BODY'), 'must never read file contents');
    assert.ok(!serialized.includes('.git'), 'must skip hidden dirs');
    assert.ok(!serialized.includes('.ssh'), 'must skip hidden dirs');
    assert.ok(!serialized.includes('node_modules'), 'must skip node_modules');
    assert.ok(!serialized.includes('$RECYCLE.BIN'), 'must skip $RECYCLE.BIN');
    assert.ok(!serialized.includes('System Volume Information'), 'must skip System Volume Information');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('inspectSafeFolder caps listed subfolders at MAX_INSPECTED_SUBFOLDERS', () => {
  const tmp = makeTempWorkspace('mg-fs-cap-');
  try {
    const total = MAX_INSPECTED_SUBFOLDERS + 7;
    for (let i = 0; i < total; i++) {
      fs.mkdirSync(path.join(tmp, `dir_${String(i).padStart(3, '0')}`));
    }
    const res = inspectSafeFolder(tmp);
    assert.equal(res.mode, 'folder');
    assert.equal(res.subfolderCount, total);
    assert.equal(res.subfolders.length, MAX_INSPECTED_SUBFOLDERS);
    assert.equal(res.subfoldersTruncated, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureSafeOutputDir creates nested dirs and respects dryRun without touching disk', () => {
  const tmp = makeTempWorkspace('mg-fs-ensure-');
  try {
    const nested = path.join(tmp, 'Courses', 'Stage');
    const dry = ensureSafeOutputDir(nested, { dryRun: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.created, false);
    assert.equal(dry.wouldCreate, true);
    assert.equal(fs.existsSync(nested), false);

    const real = ensureSafeOutputDir(nested, { dryRun: false });
    assert.equal(real.ok, true);
    assert.equal(real.exists, true);
    assert.equal(real.created, true);
    assert.equal(real.wouldCreate, false);
    assert.equal(real.writable, true);
    assert.equal(fs.existsSync(nested), true);

    const again = ensureSafeOutputDir(nested);
    assert.equal(again.ok, true);
    assert.equal(again.exists, true);
    assert.equal(again.created, false);
    assert.equal(again.wouldCreate, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateOutputDirectoryPath & ensureSafeOutputDir block protected OS dirs, reserved names, null bytes, and traversal', () => {
  const blocked: Array<[string, string]> = [
    ['C:\\Windows\\System32', 'PROTECTED_PATH'],
    ['C:\\Program Files\\MyApp', 'PROTECTED_PATH'],
    ['C:\\', 'PROTECTED_PATH'],
    ['/', 'PROTECTED_PATH'],
    ['/etc', 'PROTECTED_PATH'],
    ['/usr/local/bin', 'PROTECTED_PATH'],
    ['D:\\Courses\\CON', 'RESERVED_NAME'],
    ['D:\\Courses\\NUL.txt', 'RESERVED_NAME'],
    ['safe\0bad', 'NULL_BYTE'],
  ];

  for (const [candidate, expectedCode] of blocked) {
    const v = validateOutputDirectoryPath(candidate);
    assert.equal(v.ok, false, `expected blocked for ${JSON.stringify(candidate)}`);
    if (!v.ok) {
      assert.equal(v.code, expectedCode, `wrong code for ${JSON.stringify(candidate)}`);
    }
    const ensured = ensureSafeOutputDir(candidate, { dryRun: false });
    assert.equal(ensured.ok, false);
    assert.equal(ensured.created, false);
  }

  const tmp = makeTempWorkspace('mg-fs-base-');
  try {
    const escape = ensureSafeOutputDir('../escape-dir', { baseDir: tmp, cwd: tmp });
    assert.equal(escape.ok, false);
    assert.equal(escape.code, 'TRAVERSAL');
    assert.equal(escape.created, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureSafeOutputDir allows safe Windows course path validation even on non-Windows hosts', () => {
  const res = ensureSafeOutputDir('D:\\Courses\\Stage', { dryRun: true });
  assert.equal(res.ok, true);
  assert.equal(res.path, 'D:\\Courses\\Stage');
  assert.equal(res.wouldCreate, true);
  assert.equal(res.created, false);
});

test('action registry registers fs.inspect_folder (read) and fs.ensure_output_dir (confirm) and scopes properly', () => {
  const inspect = ACTION_REGISTRY.find((a) => a.name === 'fs.inspect_folder');
  const ensure = ACTION_REGISTRY.find((a) => a.name === 'fs.ensure_output_dir');
  assert.ok(inspect, 'fs.inspect_folder must be registered');
  assert.ok(ensure, 'fs.ensure_output_dir must be registered');
  assert.equal(inspect.riskTier, 'read');
  assert.equal(ensure.riskTier, 'confirm');

  for (const domain of ['fs', 'download', 'export', 'catalog']) {
    const scoped = getScopedActionsForDomains([domain]);
    assert.ok(scoped.allAllowedNames.has('fs.inspect_folder'), `${domain} must include fs.inspect_folder`);
    assert.ok(scoped.allAllowedNames.has('fs.ensure_output_dir'), `${domain} must include fs.ensure_output_dir`);
  }

  const inboxScoped = getScopedActionsForDomains(['inbox']);
  assert.ok(inboxScoped.allAllowedNames.has('fs.inspect_folder'), 'universal read-only inspect stays available');
  assert.ok(!inboxScoped.allAllowedNames.has('fs.ensure_output_dir'), 'unrelated domains must not include fs.ensure_output_dir');

  const stage2 = buildStage2SystemPrompt(['fs', 'download']);
  assert.ok(stage2.includes('fs.ensure_output_dir'));
  assert.ok(stage2.includes('download.range'));
});

test('detectUnsafeLocalFileRequest permits safe folder+download prompts and refuses unsafe file prompts at 0 tokens', async () => {
  const safePrompt = 'create a folder D:\\Courses\\Stage and download #123632..#123779 there';
  assert.equal(detectUnsafeLocalFileRequest(safePrompt), null);

  for (const unsafePrompt of [
    'read my .env file',
    'delete old files in Downloads',
  ]) {
    const hit = detectUnsafeLocalFileRequest(unsafePrompt);
    assert.ok(hit, `expected refusal for: ${unsafePrompt}`);
    assert.match(hit, /--json/i);
    assert.match(hit, /--dry-run/i);

    const session = new SessionMemory();
    let aiCalls = 0;
    const outcome = await runTwoStageAgentLoop({
      userRequest: unsafePrompt,
      sessionMemory: session,
      executionMode: 'ask',
      config: {
        chat: {
          provider: 'gemini',
          apiKey: 'test-key',
          model: 'gemini-3.5-flash-lite',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        },
        fallback: null,
        stt: {
          provider: 'gemini',
          apiKey: 'test-key',
          model: 'gemini-3.5-flash-lite',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        },
        configured: true,
        sttConfigured: true,
        modelMode: 'auto',
        sources: { provider: 'env', apiKey: 'env', model: 'env' },
      },
      callAiStage1: async () => {
        aiCalls++;
        throw new Error('AI must not be called for refused unsafe local file requests');
      },
      callAiStage2: async () => {
        aiCalls++;
        throw new Error('AI must not be called for refused unsafe local file requests');
      },
      runReadTool: async () => ({}),
      askUser: async () => null,
      confirmPlan: async () => 'cancel',
    });

    assert.equal(aiCalls, 0);
    assert.equal(outcome.status, 'direct_reply');
    assert.equal(outcome.localFastPath, true);
    assert.equal(outcome.usage?.totalTokens ?? 0, 0);
    assert.match(String(outcome.directReply ?? ''), /can'?t|cannot/i);
    assert.match(String(outcome.directReply ?? ''), /--json/i);
  }
});
