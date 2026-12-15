import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { parseMessageRange } from '../src/commands/backup/run.ts';
import { normalizePdfMode } from '../src/commands/catalog/pdf.ts';
import {
  countTelegramVisibleChars,
  previewRebrandHtml,
  TELEGRAM_MEDIA_CAPTION_LIMIT,
} from '../src/commands/rebrand/preview.ts';
import { parseStructuredLogLine, sanitizeLogOutput } from '../src/commands/audit/logs.ts';
import type { RebrandRules } from '../src/types.ts';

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

function seedPhase2Fixture(dataDir: string): void {
  const script = `
    (async () => {
      const { db } = await import('./server/db.ts');
      const { initSqliteEngine } = await import('./server/sqliteAdapter.ts');
      await initSqliteEngine();
      db.ensureOpen();
      db.addChannel(-1002343159658, 'Movies Archive HQ', 'source', 'movies_hq');
      db.addChannel(-1009988776655, 'Movies Backup Destination', 'destination', 'movies_backup');
      db.linkChannels(-1002343159658, -1009988776655, 'backup');
      db.setCursor(-1002343159658, -1009988776655, 145);
      db.setChannelCompleted(-1009988776655, true);
      db.upsertTransferRecord({
        source_id: -1002343159658,
        dest_id: -1009988776655,
        msg_id: 146,
        status: 'uncertain',
        detail: 'Network timeout while waiting for Telegram confirmation',
        method: 'relay',
      });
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

test('parseMessageRange parses valid inclusive ranges and rejects invalid syntax', () => {
  assert.deepEqual(parseMessageRange('120-450'), { start: 120, end: 450 });
  assert.deepEqual(parseMessageRange('120:450'), { start: 120, end: 450 });
  assert.deepEqual(parseMessageRange('120..450'), { start: 120, end: 450 });
  assert.deepEqual(parseMessageRange(' 42 '), { start: 42, end: 42 });

  assert.throws(() => parseMessageRange('450-120'), /Start ID/);
  assert.throws(() => parseMessageRange('0-10'), /positive integers/);
  assert.throws(() => parseMessageRange('abc-def'), /Invalid --range/);
  assert.throws(() => parseMessageRange(''), /cannot be empty/);
});

test('normalizePdfMode accepts photo-book and catalog modes and rejects unknown modes', () => {
  assert.deepEqual(normalizePdfMode('photo-book'), { mode: 'photo-book', style: 'photobook' });
  assert.deepEqual(normalizePdfMode('catalog'), { mode: 'catalog', style: 'catalog' });
  assert.throws(() => normalizePdfMode('spreadsheet'), /Invalid --mode/);
});

test('previewRebrandHtml preserves HTML entities, rewrites anchor hrefs, and enforces 1,024-char limit cleanly', () => {
  const rules: RebrandRules = {
    enabled: true,
    thumbnail_mode: 1,
    thumbnail_path: 'Resources/Thumbnails/cover.jpg',
    strip_all_unlisted_links: true,
    username_replacements: {
      '@old_handle': '@mirror_brand',
    },
    link_replacements: {
      'https://t.me/old_invite': 'https://t.me/mirror_invite',
    },
    clean_orphan_labels: true,
    custom_footer: 'Official: @mirror_brand',
  };

  // 1. Entity preservation + href rewriting + unlisted link stripping
  const htmlSample =
    '<b>Watch now</b> by @old_handle &amp; join <a href="https://t.me/old_invite"><i>VIP Channel</i></a> or <a href="https://spam.example.com/ad">Spam</a>.';
  const res = previewRebrandHtml(htmlSample, rules, TELEGRAM_MEDIA_CAPTION_LIMIT);

  assert.equal(res.has_html_entities, true);
  assert.equal(res.within_limit, true);
  assert.equal(res.truncated, false);
  assert.match(res.output, /<b>Watch now<\/b>/);
  assert.match(res.output, /by @mirror_brand &amp; join/);
  assert.match(res.output, /<a href="https:\/\/t\.me\/mirror_invite"><i>VIP Channel<\/i><\/a>/);
  // Unlisted spam anchor should be unwrapped cleanly without breaking surrounding text
  assert.doesNotMatch(res.output, /spam\.example\.com/);
  assert.match(res.output, /Official: @mirror_brand$/);

  // 2. Long HTML caption > 1,024 visible chars must truncate cleanly and close all open tags
  const longBody = '<b><i>' + 'A'.repeat(1300) + '</i></b>';
  const truncatedRes = previewRebrandHtml(longBody, rules, TELEGRAM_MEDIA_CAPTION_LIMIT);

  assert.equal(truncatedRes.truncated, true);
  assert.equal(truncatedRes.within_limit, true);
  assert.ok(truncatedRes.visible_length <= TELEGRAM_MEDIA_CAPTION_LIMIT);
  assert.equal(countTelegramVisibleChars(truncatedRes.output), truncatedRes.visible_length);
  // Both <i> and <b> must be properly closed before ellipsis + footer
  assert.match(truncatedRes.output, /<\/i><\/b>\.\.\.\n\nOfficial: @mirror_brand$/);
  // No broken half-cut tag at any point
  assert.doesNotMatch(truncatedRes.output, /<[^>]*$/);
});

test('CLI rebrand config, toggle, and preview work end-to-end on temp rebrand_rules.json', () => {
  const dataDir = createTempDir('mirrorgram-rebrand-');
  const env = { TELEGRAM_STUDIO_DATA_DIR: dataDir };
  const fakeJpgPath = path.join(dataDir, 'sample_cover.jpg');
  const badPngPath = path.join(dataDir, 'not_a_jpg.png');

  // Minimal valid JPEG SOI + APP0 header bytes (> 4 bytes)
  fs.writeFileSync(fakeJpgPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]));
  fs.writeFileSync(badPngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  try {
    // Dry-run config update should NOT persist
    const dryCfg = runCliSubprocess(
      [
        'rebrand',
        'config',
        '--swap',
        '@dry_old=@dry_new',
        '--footer',
        'Dry Footer',
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(dryCfg.status, 0, dryCfg.stderr);
    const dryJson = JSON.parse(dryCfg.stdout);
    assert.equal(dryJson.dry_run, true);
    assert.equal(dryJson.updated, false);

    // Real config update with swaps, footer, strip-unlisted, cover-mode, and valid JPEG cover
    const cfgRes = runCliSubprocess(
      [
        'rebrand',
        'config',
        '--swap',
        '@old_src=@my_brand',
        '--swap',
        'https://t.me/old_ch=https://t.me/my_ch',
        '--footer',
        'Backup: @my_brand',
        '--strip-unlisted',
        'on',
        '--cover-mode',
        '2',
        '--cover',
        fakeJpgPath,
        '--json',
      ],
      { env }
    );
    assert.equal(cfgRes.status, 0, cfgRes.stderr);
    const cfgJson = JSON.parse(cfgRes.stdout);
    assert.equal(cfgJson.updated, true);
    assert.equal(cfgJson.rules.username_replacements['@old_src'], '@my_brand');
    assert.equal(cfgJson.rules.link_replacements['https://t.me/old_ch'], 'https://t.me/my_ch');
    assert.equal(cfgJson.rules.custom_footer, 'Backup: @my_brand');
    assert.equal(cfgJson.rules.strip_all_unlisted_links, true);
    assert.equal(cfgJson.rules.thumbnail_mode, 2);
    assert.equal(cfgJson.cover_installed, true);
    assert.equal(fs.existsSync(path.join(dataDir, 'Resources', 'Thumbnails', 'cover.jpg')), true);

    // Non-JPEG cover must fail with exit code 2
    const badCoverRes = runCliSubprocess(['rebrand', 'config', '--cover', badPngPath, '--json'], { env });
    assert.equal(badCoverRes.status, 2);

    // Remove swap rule
    const rmRes = runCliSubprocess(['rebrand', 'config', '--remove-swap', '@old_handle_1', '--json'], { env });
    assert.equal(rmRes.status, 0, rmRes.stderr);
    const rmJson = JSON.parse(rmRes.stdout);
    assert.equal(rmJson.rules.username_replacements['@old_handle_1'], undefined);

    // Toggle enable & cover-mode
    const toggleOn = runCliSubprocess(['rebrand', 'toggle', '--enable', '--cover-mode', '1', '--json'], { env });
    assert.equal(toggleOn.status, 0, toggleOn.stderr);
    const toggleOnJson = JSON.parse(toggleOn.stdout);
    assert.equal(toggleOnJson.enabled, true);
    assert.equal(toggleOnJson.cover_mode, 1);

    // Preview HTML caption via CLI
    const previewRes = runCliSubprocess(
      [
        'rebrand',
        'preview',
        '--text',
        '<b>Episode 1</b> from @old_src — <a href="https://t.me/old_ch">Join</a>',
        '--json',
      ],
      { env }
    );
    assert.equal(previewRes.status, 0, previewRes.stderr);
    const previewJson = JSON.parse(previewRes.stdout);
    assert.equal(previewJson.ok, true);
    assert.equal(previewJson.has_html_entities, true);
    assert.equal(previewJson.limit, 1024);
    assert.match(previewJson.output, /<b>Episode 1<\/b> from @my_brand/);
    assert.match(previewJson.output, /https:\/\/t\.me\/my_ch/);
    assert.match(previewJson.output, /Backup: @my_brand/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('CLI audit db (--verify, --backup, --recover) and audit logs (filtering & redaction) work on temp workspace', () => {
  const dataDir = createTempDir('mirrorgram-audit-');
  const env = { TELEGRAM_STUDIO_DATA_DIR: dataDir };
  seedPhase2Fixture(dataDir);

  try {
    // 1. audit db --verify (read-only)
    const verifyRes = runCliSubprocess(['audit', 'db', '--verify', '--json'], { env });
    assert.equal(verifyRes.status, 0, verifyRes.stderr);
    const verifyJson = JSON.parse(verifyRes.stdout);
    assert.equal(verifyJson.ok, true);
    assert.equal(verifyJson.mode, 'verify');
    assert.equal(verifyJson.integrity.ok, true);
    assert.equal(verifyJson.stats.channels, 2);
    assert.equal(verifyJson.backups_count, 0);

    // 2. audit db --backup --dry-run (no file created)
    const dryBackup = runCliSubprocess(['audit', 'db', '--backup', '--dry-run', '--json'], { env });
    assert.equal(dryBackup.status, 0, dryBackup.stderr);
    assert.equal(JSON.parse(dryBackup.stdout).dry_run, true);
    assert.equal(fs.readdirSync(path.join(dataDir, 'db_backups')).length, 0);

    // 3. audit db --backup (creates real snapshot)
    const backupRes = runCliSubprocess(['audit', 'db', '--backup', '--json'], { env });
    assert.equal(backupRes.status, 0, backupRes.stderr);
    const backupJson = JSON.parse(backupRes.stdout);
    assert.equal(backupJson.ok, true);
    assert.match(backupJson.backup_file, /^tele_manager_cli_.*\.db$/);
    assert.equal(fs.existsSync(backupJson.backup_path), true);

    // 4. audit db --recover --yes
    const recoverRes = runCliSubprocess(['audit', 'db', '--recover', '--yes', '--json'], { env });
    assert.equal(recoverRes.status, 0, recoverRes.stderr);
    const recoverJson = JSON.parse(recoverRes.stdout);
    assert.equal(recoverJson.ok, true);
    assert.equal(recoverJson.mode, 'recover');
    assert.equal(recoverJson.integrity.ok, true);

    // 5. audit logs filtering + defensive secret redaction
    const logPath = path.join(dataDir, 'backup.log');
    const mockSession = '1' + 'A'.repeat(110);
    fs.appendFileSync(
      logPath,
      [
        `2026-12-14T06:00:00.000Z | INFO  | sync_ok | {"phone":"+15559998888","status":"ok"}`,
        `2026-12-14T06:01:00.000Z | ERROR | auth_fail | {"api_hash":"deadbeef1234567890","session_string":"${mockSession}","phone":"+15551234567"}`,
      ].join('\n') + '\n',
      'utf8'
    );

    const logsRes = runCliSubprocess(['audit', 'logs', '--lines', '5', '--level', 'error', '--json'], { env });
    assert.equal(logsRes.status, 0, logsRes.stderr);
    const logsJson = JSON.parse(logsRes.stdout);
    assert.equal(logsJson.ok, true);
    assert.equal(logsJson.level_filter, 'error');
    assert.equal(logsJson.count, 1);
    assert.equal(logsJson.entries[0].level, 'ERROR');
    assert.doesNotMatch(logsRes.stdout, /deadbeef1234567890/);
    assert.doesNotMatch(logsRes.stdout, /\+15551234567/);
    assert.doesNotMatch(logsRes.stdout, new RegExp(mockSession));

    // Direct unit check on sanitizeLogOutput & parseStructuredLogLine
    const sanitized = sanitizeLogOutput(`password=mysecret +15557654321 ${mockSession}`);
    assert.doesNotMatch(sanitized, /mysecret/);
    assert.doesNotMatch(sanitized, /\+15557654321/);
    assert.match(sanitized, /\*\*\*4321/);
    const parsed = parseStructuredLogLine('2026-12-14T06:00:00.000Z | WARN  | flood_wait | {"seconds":12}');
    assert.equal(parsed.level, 'WARN');
    assert.equal(parsed.event, 'flood_wait');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('CLI backup and catalog commands support --dry-run --json and expose Phase 2 subcommands in --help', () => {
  const dataDir = createTempDir('mirrorgram-phase2-cli-');
  const pdfOutDir = path.join(dataDir, 'custom_pdfs');
  const env = { TELEGRAM_STUDIO_DATA_DIR: dataDir };
  seedPhase2Fixture(dataDir);

  try {
    // Help exposes all Phase 2 subcommands
    for (const [domain, expectedSub] of [
      ['backup', 'sync'],
      ['catalog', 'list-channel'],
      ['rebrand', 'preview'],
      ['audit', 'logs'],
    ]) {
      const h = runCliSubprocess([domain, '--help', '--no-color'], { env });
      assert.equal(h.status, 0, h.stderr);
      assert.match(h.stdout, new RegExp(`\\b${expectedSub}\\b`));
    }

    // 1. backup run --range --relay-only --rebrand --offline --dry-run --json
    const runRes = runCliSubprocess(
      [
        'backup',
        'run',
        '-s',
        'Movies Archive',
        '-d',
        'Backup Destination',
        '--range',
        '120-450',
        '--relay-only',
        '--rebrand',
        '--offline',
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(runRes.status, 0, runRes.stderr);
    const runJson = JSON.parse(runRes.stdout);
    assert.equal(runJson.dry_run, true);
    assert.equal(runJson.mode, 'whole_channel_relay');
    assert.deepEqual(runJson.range, { start: 120, end: 450 });
    assert.equal(runJson.rebrand, true);
    assert.equal(runJson.dest_id, '-1009988776655');

    // 2. backup run with unregistered direct t.me link (-u)
    const linkRes = runCliSubprocess(
      [
        'backup',
        'run',
        '-u',
        'https://t.me/unregistered_public/77',
        '-d',
        'Backup Destination',
        '--offline',
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(linkRes.status, 0, linkRes.stderr);
    const linkJson = JSON.parse(linkRes.stdout);
    assert.equal(linkJson.dry_run, true);
    assert.deepEqual(linkJson.range, { start: 77, end: 77 });
    assert.equal(linkJson.source_locator, '@unregistered_public');

    // 3. backup sync --all --offline --dry-run --json
    const syncRes = runCliSubprocess(['backup', 'sync', '--all', '--offline', '--dry-run', '--json'], { env });
    assert.equal(syncRes.status, 0, syncRes.stderr);
    const syncJson = JSON.parse(syncRes.stdout);
    assert.equal(syncJson.ok, true);
    assert.equal(syncJson.dry_run, true);
    assert.equal(syncJson.pairs.length, 1);
    assert.equal(syncJson.pairs[0].dest_id, '-1009988776655');

    // 4. backup audit -d "Backup" --skip-uncertain --dry-run --json
    const auditRes = runCliSubprocess(
      ['backup', 'audit', '-d', 'Backup Destination', '--skip-uncertain', '--dry-run', '--json'],
      { env }
    );
    assert.equal(auditRes.status, 0, auditRes.stderr);
    const auditJson = JSON.parse(auditRes.stdout);
    assert.equal(auditJson.ok, true);
    assert.equal(auditJson.dry_run, true);
    assert.equal(auditJson.resolved_count, 1);
    assert.equal(auditJson.uncertain.length, 1);
    assert.equal(auditJson.uncertain[0].msg_id, 146);

    // 5. catalog pdf --mode photo-book --photos-only -o <dir> --dry-run --json
    const pdfRes = runCliSubprocess(
      [
        'catalog',
        'pdf',
        '-s',
        'Movies Archive',
        '--mode',
        'photo-book',
        '--photos-only',
        '-o',
        pdfOutDir,
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(pdfRes.status, 0, pdfRes.stderr);
    const pdfJson = JSON.parse(pdfRes.stdout);
    assert.equal(pdfJson.ok, true);
    assert.equal(pdfJson.dry_run, true);
    assert.equal(pdfJson.mode, 'photo-book');
    assert.equal(pdfJson.photos_only, true);
    assert.equal(pdfJson.output_dir, pdfOutDir);

    // 6. catalog list-channel --photos-only --dry-run --json
    const listRes = runCliSubprocess(
      ['catalog', 'list-channel', '-s', 'Movies Archive', '--photos-only', '--dry-run', '--json'],
      { env }
    );
    assert.equal(listRes.status, 0, listRes.stderr);
    const listJson = JSON.parse(listRes.stdout);
    assert.equal(listJson.ok, true);
    assert.equal(listJson.dry_run, true);
    assert.equal(listJson.photos_only, true);
    assert.equal(listJson.will_auto_create, true);
    assert.equal(listJson.dest_list_title, 'Movies Archive HQ list');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
