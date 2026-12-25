import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ALL_DOMAINS } from '../src/cli.ts';
import {
  computeMessageFingerprint,
  renderExportHtml,
  renderExportMarkdown,
  writeChatExport,
  writeMembersExport,
  type ExportChannelMeta,
  type ExportedMemberRecord,
  type ExportedMessageRecord,
} from '../src/commands/export/run.ts';
import { evaluateWatchIncomingMessage } from '../src/commands/watch/start.ts';
import { compileMessageFilter, type FilterableMessage } from '../src/core/filters.ts';
import {
  compareSemver,
  computeBufferSha256,
  parseSha256Sums,
  resolvePlatformAssetName,
  runSelfUpdate,
} from '../src/core/updater.ts';
import {
  decryptVaultValue,
  encryptVaultValue,
  isVaultEncrypted,
  VAULT_PREFIX,
} from '../src/core/vault.ts';

const REPO_ROOT = process.cwd();
const TSX_BIN = path.join(
  REPO_ROOT,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
);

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

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function seedPhase4Fixture(dataDir: string): void {
  const script = `
    (async () => {
      const { db } = await import('./server/db.ts');
      const { initSqliteEngine } = await import('./server/sqliteAdapter.ts');
      await initSqliteEngine();
      db.ensureOpen();
      db.upsertAccount({
        phone: '+15550104444',
        api_id: 123456,
        api_hash: 'super_secret_hash_hex',
        session_string: '1BVtsOH0Bu_fake_session_string',
        first_name: 'Alice',
        username: 'alice_tg',
      });
      db.addChannel(-1002343159658, 'Live Source Feed', 'source', 'live_source');
      db.addChannel(-1009988776655, 'Forum Backup Hub', 'destination', 'forum_backup');
      db.flush();
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
  execFileSync(TSX_BIN, ['-e', script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      TELEGRAM_STUDIO_DATA_DIR: dataDir,
    },
    stdio: 'pipe',
    timeout: 20_000,
  });
}

test('Export formatters generate json, ndjson, md, and XSS-safe self-contained dark-mode html viewer + members', () => {
  const outDir = createTempDir('mirrorgram-export-');
  try {
    const channel: ExportChannelMeta = {
      id: '-1002343159658',
      title: 'Archive <script>alert("xss")</script> HQ',
      username: 'archive_hq',
      exported_at: '2026-01-15T10:00:00.000Z',
    };

    const baseMsg1: Omit<ExportedMessageRecord, 'sha256'> = {
      id: 101,
      date: '2026-01-14T12:00:00.000Z',
      date_unix: 1768392000,
      sender: { id: '42', name: 'Alice', username: 'alice_tg' },
      reply_to_msg_id: null,
      grouped_id: null,
      text: 'Hello </script><img src=x onerror=alert(1)> world!',
      views: 150,
      forwards: 3,
      reactions: [{ emoticon: '🔥', count: 12 }],
      media: {
        type: 'photo',
        filename: 'photo_101.jpg',
        ext: 'jpg',
        mime_type: 'image/jpeg',
        size_bytes: 54321,
        local_path: 'media/101_photo_101.jpg',
      },
    };
    const baseMsg2: Omit<ExportedMessageRecord, 'sha256'> = {
      id: 102,
      date: '2026-01-14T12:05:00.000Z',
      date_unix: 1768392300,
      sender: { id: '99', name: 'Bob', username: 'bob_dev' },
      reply_to_msg_id: 101,
      grouped_id: null,
      text: 'Replying with release notes PDF.',
      views: 90,
      forwards: 1,
      reactions: [{ emoticon: '👍', count: 5 }],
      media: {
        type: 'doc',
        filename: 'Release_Notes.pdf',
        ext: 'pdf',
        mime_type: 'application/pdf',
        size_bytes: 1048576,
        local_path: null,
      },
    };

    const messages: ExportedMessageRecord[] = [
      { ...baseMsg1, sha256: computeMessageFingerprint(baseMsg1) },
      { ...baseMsg2, sha256: computeMessageFingerprint(baseMsg2) },
    ];

    const members: ExportedMemberRecord[] = [
      {
        id: '42',
        first_name: 'Alice',
        last_name: 'Smith',
        username: 'alice_tg',
        phone: null,
        bot: false,
        verified: true,
        scam: false,
        fake: false,
        status: 'UserStatusRecently',
      },
      {
        id: '99',
        first_name: 'MirrorBot',
        last_name: null,
        username: 'mirror_bot',
        phone: null,
        bot: true,
        verified: false,
        scam: false,
        fake: false,
        status: null,
      },
    ];

    // 1. JSON
    const jsonRes = writeChatExport({ outputDir: outDir, format: 'json', channel, messages, members });
    assert.ok(fs.existsSync(jsonRes.outputPath));
    const parsedJson = JSON.parse(fs.readFileSync(jsonRes.outputPath, 'utf8'));
    assert.equal(parsedJson.message_count, 2);
    assert.equal(parsedJson.messages[1].reply_to_msg_id, 101);
    assert.equal(parsedJson.messages[0].sha256.length, 64);
    assert.equal(parsedJson.member_count, 2);

    // 2. NDJSON
    const ndjsonRes = writeChatExport({ outputDir: outDir, format: 'ndjson', channel, messages });
    const ndLines = fs.readFileSync(ndjsonRes.outputPath, 'utf8').trim().split('\n');
    assert.equal(ndLines.length, 2);
    assert.equal(JSON.parse(ndLines[0]).id, 101);
    assert.equal(JSON.parse(ndLines[1]).id, 102);

    // 3. Markdown
    const mdRes = writeChatExport({ outputDir: outDir, format: 'md', channel, messages });
    const mdContent = fs.readFileSync(mdRes.outputPath, 'utf8');
    assert.match(mdContent, /# Archive/);
    assert.match(mdContent, /## #101 — 2026-01-14T12:00:00.000Z/);
    assert.match(mdContent, /\*\*Reply To:\*\* #101/);
    assert.match(mdContent, /🔥 12/);
    assert.equal(renderExportMarkdown(channel, messages), mdContent);

    // 4. Self-contained Dark-Mode HTML Viewer
    const htmlRes = writeChatExport({ outputDir: outDir, format: 'html', channel, messages, members });
    const htmlContent = fs.readFileSync(htmlRes.outputPath, 'utf8');
    assert.equal(path.basename(htmlRes.outputPath), 'index.html');
    assert.equal(renderExportHtml(channel, messages, members), htmlContent);
    // Search box + media filter buttons present
    assert.match(htmlContent, /id="mg-search"/);
    assert.match(htmlContent, /data-type="photo"/);
    assert.match(htmlContent, /data-type="doc"/);
    assert.match(htmlContent, /color-scheme:\s*dark/);
    // Strict XSS escaping in static HTML AND embedded JSON script tag
    assert.doesNotMatch(htmlContent, /<script>alert\("xss"\)<\/script>/);
    assert.doesNotMatch(htmlContent, /<\/script><img src=x onerror=alert\(1\)>/);
    assert.match(htmlContent, /\\u003c\/script\\u003e\\u003cimg/);

    // 5. Members export (json, ndjson, md)
    const memJson = writeMembersExport({ outputDir: outDir, format: 'json', channel, members });
    assert.equal(JSON.parse(fs.readFileSync(memJson.outputPath, 'utf8')).member_count, 2);
    const memNdjson = writeMembersExport({ outputDir: outDir, format: 'ndjson', channel, members });
    assert.equal(fs.readFileSync(memNdjson.outputPath, 'utf8').trim().split('\n').length, 2);
    const memMd = writeMembersExport({ outputDir: outDir, format: 'md', channel, members });
    assert.match(fs.readFileSync(memMd.outputPath, 'utf8'), /@alice\\_tg/);
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

test('Credential Vault (AES-256-GCM + scrypt) round-trips, rejects wrong passwords/tampering, and integrates with auth vault CLI', () => {
  const plaintext = '1BVtsOH0Bu_top_secret_telegram_session_value';
  const passphrase = 'correct-horse-battery-staple!';

  const enc1 = encryptVaultValue(plaintext, passphrase);
  const enc2 = encryptVaultValue(plaintext, passphrase);

  assert.equal(isVaultEncrypted(enc1), true);
  assert.ok(enc1.startsWith(VAULT_PREFIX));
  assert.notEqual(enc1, enc2, 'Each encryption must use a unique random salt & IV');

  // Round-trip decryption succeeds
  assert.equal(decryptVaultValue(enc1, passphrase), plaintext);
  assert.equal(decryptVaultValue(enc2, passphrase), plaintext);

  // Wrong password fails
  assert.throws(() => decryptVaultValue(enc1, 'wrong-password'), /authentication|decrypt|passphrase/i);

  // Tampered ciphertext fails GCM auth tag check
  const parts = enc1.slice(VAULT_PREFIX.length).split(':');
  const tamperedCipher = Buffer.from(parts[3], 'base64');
  tamperedCipher[0] ^= 0xff;
  parts[3] = tamperedCipher.toString('base64');
  const tampered = `${VAULT_PREFIX}${parts.join(':')}`;
  assert.throws(() => decryptVaultValue(tampered, passphrase), /authentication|decrypt/i);

  // End-to-end CLI `mirrorgram auth vault` against a temp SQLite database
  const dataDir = createTempDir('mirrorgram-vault-cli-');
  seedPhase4Fixture(dataDir);
  try {
    const env = {
      TELEGRAM_STUDIO_DATA_DIR: dataDir,
      MIRRORGRAM_MASTER_KEY: passphrase,
    };

    // Status before vault encryption
    const statusBefore = runCliSubprocess(['auth', 'vault', '--status', '--json'], { env });
    assert.equal(statusBefore.status, 0, statusBefore.stderr);
    const beforeJson = JSON.parse(statusBefore.stdout);
    assert.equal(beforeJson.total_accounts, 1);
    assert.equal(beforeJson.vault_encrypted, 0);

    // Encrypt with master key
    const encRun = runCliSubprocess(['auth', 'vault', '--encrypt', '--json'], { env });
    assert.equal(encRun.status, 0, encRun.stderr);
    const encJson = JSON.parse(encRun.stdout);
    assert.equal(encJson.ok, true);
    assert.equal(encJson.encrypted_count, 1);

    // Status after encryption confirms enc:v1: rows are stored
    const statusAfter = runCliSubprocess(['auth', 'vault', '--status', '--json'], { env });
    assert.equal(statusAfter.status, 0, statusAfter.stderr);
    const afterJson = JSON.parse(statusAfter.stdout);
    assert.equal(afterJson.vault_encrypted, 1);

    // Wrong master key cannot decrypt
    const badDecrypt = runCliSubprocess(['auth', 'vault', '--decrypt', '--json'], {
      env: { TELEGRAM_STUDIO_DATA_DIR: dataDir, MIRRORGRAM_MASTER_KEY: 'wrong-key' },
    });
    assert.notEqual(badDecrypt.status, 0);

    // Correct master key decrypts cleanly back out of vault
    const decRun = runCliSubprocess(['auth', 'vault', '--decrypt', '--json'], { env });
    assert.equal(decRun.status, 0, decRun.stderr);
    const decJson = JSON.parse(decRun.stdout);
    assert.equal(decJson.ok, true);
    assert.equal(decJson.decrypted_count, 1);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('Self-updater compares semver, resolves platform assets, verifies SHA-256, and atomically replaces binaries', async () => {
  // Semver comparison
  assert.equal(compareSemver('1.0.0', '1.0.1'), -1);
  assert.equal(compareSemver('v2.0.0', '1.9.9'), 1);
  assert.equal(compareSemver('1.2.3', 'v1.2.3'), 0);
  assert.equal(compareSemver('1.2.3-beta.1', '1.2.3'), 0);

  // Platform asset resolution
  assert.equal(resolvePlatformAssetName('win32', 'x64', false), 'mirrorgram-windows-x64.exe');
  assert.equal(resolvePlatformAssetName('linux', 'x64', false), 'mirrorgram-linux-x64');
  assert.equal(resolvePlatformAssetName('darwin', 'arm64', false), 'mirrorgram-macos-arm64');
  assert.equal(resolvePlatformAssetName('linux', 'arm64', false), 'mirrorgram-android-arm64');
  assert.equal(resolvePlatformAssetName('linux', 'x64', true), 'mirrorgram-android-arm64');

  // SHA256SUMS.txt parsing
  const fakeBytes = Buffer.from('#!/bin/sh\necho "MirrorGram v2.0.0"\n', 'utf8');
  const fakeSha = computeBufferSha256(fakeBytes);
  const sumsText = `${fakeSha}  mirrorgram-linux-x64\n${fakeSha} *mirrorgram-windows-x64.exe\n`;
  const parsedSums = parseSha256Sums(sumsText);
  assert.equal(parsedSums.get('mirrorgram-linux-x64'), fakeSha);
  assert.equal(parsedSums.get('mirrorgram-windows-x64.exe'), fakeSha);

  // Mocked GitHub Releases API fetch
  const makeMockFetch = (checksumOverride?: string): typeof fetch => {
    return (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/releases/latest')) {
        return new Response(
          JSON.stringify({
            tag_name: 'v2.0.0',
            html_url: 'https://github.com/HanzalaBhoraniya/MirrorGram/releases/tag/v2.0.0',
            assets: [
              {
                name: 'mirrorgram-linux-x64',
                browser_download_url: 'https://example.invalid/mirrorgram-linux-x64',
              },
              {
                name: 'mirrorgram-windows-x64.exe',
                browser_download_url: 'https://example.invalid/mirrorgram-windows-x64.exe',
              },
              {
                name: 'SHA256SUMS.txt',
                browser_download_url: 'https://example.invalid/SHA256SUMS.txt',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        const text = checksumOverride
          ? `${checksumOverride}  mirrorgram-linux-x64\n${checksumOverride}  mirrorgram-windows-x64.exe\n`
          : sumsText;
        return new Response(text, { status: 200 });
      }
      return new Response(fakeBytes, { status: 200 });
    }) as typeof fetch;
  };

  // 1. Check-only mode
  const checkRes = await runSelfUpdate({
    currentVersion: '1.0.0',
    checkOnly: true,
    platform: 'linux',
    arch: 'x64',
    fetchImpl: makeMockFetch(),
  });
  assert.equal(checkRes.update_available, true);
  assert.equal(checkRes.updated, false);
  assert.equal(checkRes.latest_version, '2.0.0');

  const workDir = createTempDir('mirrorgram-updater-');
  try {
    // 2. Linux atomic replacement with verified SHA-256
    const linuxBin = path.join(workDir, 'mirrorgram-linux-x64');
    fs.writeFileSync(linuxBin, 'old-binary-v1');
    const linuxRes = await runSelfUpdate({
      currentVersion: '1.0.0',
      platform: 'linux',
      arch: 'x64',
      execPath: linuxBin,
      fetchImpl: makeMockFetch(),
    });
    assert.equal(linuxRes.updated, true);
    assert.equal(linuxRes.sha256_verified, true);
    assert.equal(fs.readFileSync(linuxBin, 'utf8'), fakeBytes.toString('utf8'));

    // 3. Windows .exe -> .exe.old rename path
    const winBin = path.join(workDir, 'mirrorgram-windows-x64.exe');
    fs.writeFileSync(winBin, 'old-windows-exe');
    const winRes = await runSelfUpdate({
      currentVersion: '1.0.0',
      platform: 'win32',
      arch: 'x64',
      execPath: winBin,
      fetchImpl: makeMockFetch(),
    });
    assert.equal(winRes.updated, true);
    assert.equal(fs.readFileSync(`${winBin}.old`, 'utf8'), 'old-windows-exe');
    assert.equal(fs.readFileSync(winBin, 'utf8'), fakeBytes.toString('utf8'));

    // 4. Corrupted SHA-256 aborts without touching existing binary
    fs.writeFileSync(linuxBin, 'untouched-v1');
    await assert.rejects(
      () =>
        runSelfUpdate({
          currentVersion: '1.0.0',
          platform: 'linux',
          arch: 'x64',
          execPath: linuxBin,
          fetchImpl: makeMockFetch('0'.repeat(64)),
        }),
      /SHA-256 verification failed/
    );
    assert.equal(fs.readFileSync(linuxBin, 'utf8'), 'untouched-v1');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Watch filter/topic pipeline, Forum Topic backup, export dry-run, all 9 domains ready, and release workflow exist', () => {
  // Pure watch filter + topic decision test
  const filter = compileMessageFilter({ types: 'video,photo', excludeMatch: 'promo' });
  const goodVideo: FilterableMessage = {
    id: 501,
    type: 'video',
    filename: 'clip.mp4',
    ext: 'mp4',
    sizeBytes: 5_000_000,
    dateEpochSec: 1768392000,
    caption: 'Live event clip',
  };
  const promoPhoto: FilterableMessage = {
    id: 502,
    type: 'photo',
    filename: 'ad.jpg',
    ext: 'jpg',
    sizeBytes: 120_000,
    dateEpochSec: 1768392005,
    caption: 'Daily PROMO banner',
  };

  const d1 = evaluateWatchIncomingMessage(goodVideo, filter, {
    topicId: 42,
    rebrand: true,
    syncList: true,
  });
  assert.equal(d1.accepted, true);
  assert.equal(d1.topicId, 42);
  assert.equal(d1.rebrand, true);
  assert.equal(d1.syncList, true);

  const d2 = evaluateWatchIncomingMessage(promoPhoto, filter, { topicId: 42 });
  assert.equal(d2.accepted, false);
  assert.equal(d2.reason, 'filtered_out');

  // All 20 domains must be marked ready (`implemented: true`)
  assert.equal(ALL_DOMAINS.length, 20);
  assert.equal(ALL_DOMAINS.every((d) => d.implemented), true);

  // Release workflow auto-releases on push to main with all 4 targets + SHA256SUMS.txt
  const workflowPath = path.join(REPO_ROOT, '.github', 'workflows', 'release-cli.yml');
  assert.equal(fs.existsSync(workflowPath), true);
  const workflow = fs.readFileSync(workflowPath, 'utf8');
  assert.match(workflow, /branches:\s*\n\s*-\s*main/);
  assert.match(workflow, /paths-ignore:/);
  assert.match(workflow, /landing\/\*\*/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /fetch-depth:\s*0/);
  assert.match(workflow, /fetch-tags:\s*true/);
  assert.match(workflow, /--compile\s+--minify/);
  assert.match(workflow, /bun-windows-x64/);
  assert.match(workflow, /bun-linux-x64/);
  assert.match(workflow, /bun-darwin-arm64/);
  assert.match(workflow, /bun-linux-arm64/);
  assert.match(workflow, /SHA256SUMS\.txt/);
  assert.match(workflow, /MIN_BYTES=1048576/);
  assert.match(workflow, /timeout-minutes:\s*10/);
  assert.match(workflow, /gh release create "\$NEXT_TAG"/);
  assert.match(workflow, /--draft/);
  assert.match(workflow, /gh release upload "\$NEXT_TAG" "\$asset" --clobber/);
  assert.match(workflow, /gh release edit "\$NEXT_TAG" --draft=false --latest/);

  // CLI dry-run checks for watch, backup --topic, export, and export members
  const dataDir = createTempDir('mirrorgram-phase4-cli-');
  const env = { TELEGRAM_STUDIO_DATA_DIR: dataDir };
  seedPhase4Fixture(dataDir);

  try {
    const watchDirect = runCliSubprocess(
      [
        'watch',
        '-s',
        'Live Source Feed',
        '-d',
        'Forum Backup Hub',
        '--topic',
        '42',
        '--types',
        'video,photo',
        '--rebrand',
        '--sync-list',
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(watchDirect.status, 0, watchDirect.stderr);
    const watchJson = JSON.parse(watchDirect.stdout);
    assert.equal(watchJson.ok, true);
    assert.equal(watchJson.dry_run, true);
    assert.equal(watchJson.daemon, 'watch');
    assert.equal(watchJson.topic_id, 42);
    assert.equal(watchJson.rebrand, true);
    assert.equal(watchJson.sync_list, true);
    assert.deepEqual(watchJson.filter.types, ['video', 'photo']);

    const watchStart = runCliSubprocess(
      [
        'watch',
        'start',
        '-s',
        'Live Source Feed',
        '-d',
        'Forum Backup Hub',
        '--topic',
        '77',
        '--relay-only',
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(watchStart.status, 0, watchStart.stderr);
    const startJson = JSON.parse(watchStart.stdout);
    assert.equal(startJson.topic_id, 77);
    assert.equal(startJson.mode, 'whole_channel_relay');

    const backupTopic = runCliSubprocess(
      [
        'backup',
        'run',
        '-s',
        'Live Source Feed',
        '-d',
        'Forum Backup Hub',
        '--topic',
        '42',
        '--offline',
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(backupTopic.status, 0, backupTopic.stderr);
    assert.equal(JSON.parse(backupTopic.stdout).topic_id, 42);

    const exportDry = runCliSubprocess(
      [
        'export',
        '-s',
        'Live Source Feed',
        '--format',
        'html',
        '--with-media',
        '--members',
        '--offline',
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(exportDry.status, 0, exportDry.stderr);
    const expJson = JSON.parse(exportDry.stdout);
    assert.equal(expJson.ok, true);
    assert.equal(expJson.format, 'html');
    assert.equal(expJson.with_media, true);
    assert.equal(expJson.include_members, true);

    const membersDry = runCliSubprocess(
      [
        'export',
        'members',
        '-s',
        'Live Source Feed',
        '--format',
        'md',
        '--offline',
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(membersDry.status, 0, membersDry.stderr);
    const memJson = JSON.parse(membersDry.stdout);
    assert.equal(memJson.mode, 'members');
    assert.equal(memJson.format, 'md');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
