import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  compileMessageFilter,
  matchesMessageFilter,
  parseHumanSize,
  type FilterableMessage,
} from '../src/core/filters.ts';
import {
  CHUNK_SIZE_BYTES,
  downloadFileSwarm,
  MTPROTO_OFFSET_ALIGNMENT,
  type SwarmAccountSource,
} from '../src/core/swarm_downloader.ts';
import {
  DEFAULT_OUTPUT_TEMPLATE,
  DownloadArchiveTracker,
  expandOutputTemplate,
  sanitizePathSegment,
} from '../src/core/templates.ts';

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

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function seedPhase3Fixture(dataDir: string): void {
  const script = `
    (async () => {
      const { db } = await import('./server/db.ts');
      const { initSqliteEngine } = await import('./server/sqliteAdapter.ts');
      await initSqliteEngine();
      db.ensureOpen();
      db.addChannel(-1002343159658, 'Movies Archive HQ', 'source', 'movies_hq');
      db.addChannel(-1009988776655, 'Movies Backup Destination', 'destination', 'movies_backup');
      db.upsertDownloadRecord({
        channel_id: -1002343159658,
        msg_id: 10,
        file_path: '/tmp/already_downloaded.mkv',
        size_bytes: 123456,
        media_type: 'video',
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

test('parseHumanSize parses KB, MB, GB, fractional sizes, and raw bytes accurately', () => {
  assert.equal(parseHumanSize('500KB'), 500 * 1024);
  assert.equal(parseHumanSize('10MB'), 10 * 1024 * 1024);
  assert.equal(parseHumanSize('1.5GB'), Math.round(1.5 * 1024 * 1024 * 1024));
  assert.equal(parseHumanSize('2GB'), 2 * 1024 * 1024 * 1024);
  assert.equal(parseHumanSize('4096'), 4096);
  assert.equal(parseHumanSize(' 256 kb '), 256 * 1024);

  assert.throws(() => parseHumanSize(''), /empty/);
  assert.throws(() => parseHumanSize('10XB'), /Unsupported size unit/);
  assert.throws(() => parseHumanSize('-5MB'), /Invalid/);
});

test('Smart Filter Engine evaluates --types, --ext, --min-size, --max-size, --after, --before, --match, and --exclude-match', () => {
  const sampleVideo: FilterableMessage = {
    id: 101,
    type: 'video',
    filename: 'Episode_04_1080p.MKV',
    ext: 'mkv',
    sizeBytes: 250 * 1024 * 1024, // 250 MB
    dateEpochSec: Math.floor(Date.UTC(2025, 4, 15, 12, 0, 0) / 1000), // 2025-05-15
    caption: 'Season 2 Finale Release',
  };

  const sampleDoc: FilterableMessage = {
    id: 102,
    type: 'doc',
    filename: 'Study_Guide_Promo.pdf',
    ext: 'pdf',
    sizeBytes: 2 * 1024 * 1024, // 2 MB
    dateEpochSec: Math.floor(Date.UTC(2025, 1, 10, 8, 0, 0) / 1000), // 2025-02-10
    caption: 'Sponsored handout',
  };

  // Combined matching filter
  const videoFilter = compileMessageFilter({
    types: 'video,doc',
    ext: '.pdf,.mkv,zip',
    minSize: '10MB',
    maxSize: '1GB',
    after: '2025-05-01',
    before: '2025-05-31',
    match: 'episode_04',
    excludeMatch: 'sponsored|promo',
  });

  assert.equal(matchesMessageFilter(sampleVideo, videoFilter), true);
  assert.equal(matchesMessageFilter(sampleDoc, videoFilter), false);

  // Extension normalization with & without leading dots
  const docFilter = compileMessageFilter({
    types: 'doc',
    ext: 'PDF,.zip',
    minSize: '500KB',
    maxSize: '10MB',
    after: '2025-02-10',
    before: '2025-02-10',
    match: 'handout',
  });
  assert.equal(matchesMessageFilter(sampleDoc, docFilter), true);
  assert.equal(matchesMessageFilter(sampleVideo, docFilter), false);

  // Exclude-match rejects matching filename or caption
  const excludeFilter = compileMessageFilter({ excludeMatch: 'promo' });
  assert.equal(matchesMessageFilter(sampleDoc, excludeFilter), false);
  assert.equal(matchesMessageFilter(sampleVideo, excludeFilter), true);

  // Validation guards
  assert.throws(() => compileMessageFilter({ minSize: '50MB', maxSize: '10MB' }), /cannot be greater/);
  assert.throws(() => compileMessageFilter({ after: '2025-06-01', before: '2025-05-01' }), /cannot be later/);
  assert.throws(() => compileMessageFilter({ after: '2025-02-31' }), /Invalid calendar date/);
  assert.throws(() => compileMessageFilter({ types: 'hologram' }), /Unknown media type/);
});

test('yt-dlp output templates expand all placeholders safely and sanitize OS-illegal path characters', () => {
  const cwd = createTempDir('mirrorgram-tpl-');
  try {
    const { rendered, resolvedPath } = expandOutputTemplate(
      DEFAULT_OUTPUT_TEMPLATE,
      {
        channel: 'Movies: Best/Worst <2025>? *HD*|VIP"',
        channel_id: -1002343159658,
        id: 789,
        date: Math.floor(Date.UTC(2025, 10, 5, 15, 30, 0) / 1000),
        filename: '../../evil:name?.mkv',
        ext: '.MKV',
        type: 'video',
      },
      cwd
    );

    // Must preserve directory structure from template while stripping illegal chars from placeholder
    assert.ok(resolvedPath.startsWith(path.join(cwd, 'Downloads') + path.sep));
    assert.ok(rendered.endsWith(`2025-11-05_789.mkv`));
    assert.doesNotMatch(path.basename(path.dirname(resolvedPath)), /[<>:"/\\|?*]/);

    // Full placeholder coverage including %(channel_id)s, %(filename)s, %(type)s
    const custom = expandOutputTemplate(
      'Archive/%(channel_id)s/%(type)s/%(filename)s_%(id)s.%(ext)s',
      {
        channel: 'Docs',
        channel_id: -100999,
        id: 42,
        date: '2025-12-01',
        filename: 'Report: Q4/2025.pdf',
        ext: 'pdf',
        type: 'doc',
      },
      cwd
    );
    assert.equal(
      custom.resolvedPath,
      path.join(cwd, 'Archive', '-100999', 'doc', 'Report_ Q4_2025_42.pdf')
    );

    // Windows reserved names guarded
    assert.equal(sanitizePathSegment('CON'), '_CON');
    assert.equal(sanitizePathSegment('nul.txt'), '_nul.txt');

    // Archive file tracker skips recorded message IDs
    const archiveFile = path.join(cwd, 'downloaded.txt');
    const tracker = new DownloadArchiveTracker({ archiveFile, useDb: false });
    assert.equal(tracker.has(-100999, 42), false);
    tracker.markCompleted({
      channelId: -100999,
      msgId: 42,
      filePath: custom.resolvedPath,
      sizeBytes: 1024,
      mediaType: 'doc',
    });
    assert.equal(tracker.has(-100999, 42), true);

    // Reloading archive file in a new tracker instance remembers ID
    const reloaded = new DownloadArchiveTracker({ archiveFile, useDb: false });
    assert.equal(reloaded.has(-100999, 42), true);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('Swarm downloader assembles 1 MiB striped multi-account chunks into .part, reassigns on FloodWait, and resumes cleanly', async () => {
  const workDir = createTempDir('mirrorgram-swarm-');
  try {
    // 5.3 MiB synthetic payload (6 blocks: five 1 MiB blocks + one 300 KiB tail block)
    const totalBytes = 5 * CHUNK_SIZE_BYTES + 300 * 1024;
    const payload = crypto.randomBytes(totalBytes);
    const expectedHash = sha256(payload);

    // --- Sub-case A: Multi-account striped download (3 accounts, 6 workers) ---
    const destA = path.join(workDir, 'striped_video.mkv');
    const makeSource = (id: string, delayMs: number): SwarmAccountSource => ({
      id,
      label: id,
      fetchChunk: async (offset, limit) => {
        assert.equal(offset % MTPROTO_OFFSET_ALIGNMENT, 0);
        assert.equal(limit, CHUNK_SIZE_BYTES);
        await new Promise((r) => setTimeout(r, delayMs));
        return payload.subarray(offset, Math.min(totalBytes, offset + limit));
      },
    });

    const resA = await downloadFileSwarm({
      totalBytes,
      destPath: destA,
      sources: [makeSource('acct_A', 8), makeSource('acct_B', 8), makeSource('acct_C', 8)],
      threads: 6,
    });

    assert.equal(resA.totalBlocks, 6);
    assert.equal(resA.floodReassignments, 0);
    assert.equal(fs.existsSync(destA), true);
    assert.equal(fs.existsSync(`${destA}.part`), false);
    assert.equal(fs.existsSync(`${destA}.part.meta.json`), false);
    assert.equal(sha256(fs.readFileSync(destA)), expectedHash);
    // Every participating account pulled blocks in striped round-robin
    assert.ok(resA.accountBlockCounts['acct_A'] >= 1);
    assert.ok(resA.accountBlockCounts['acct_B'] >= 1);
    assert.ok(resA.accountBlockCounts['acct_C'] >= 1);

    // --- Sub-case B: Simulated FloodWait on Account A triggers cooldown & block reassignment to B/C ---
    const destB = path.join(workDir, 'flood_failover.mkv');
    let floodTriggered = false;
    const warnings: string[] = [];

    const floodedSourceA: SwarmAccountSource = {
      id: 'acct_A',
      label: 'Account A',
      fetchChunk: async () => {
        floodTriggered = true;
        const err = new Error('FLOOD_WAIT_45') as Error & { seconds?: number };
        err.seconds = 45;
        throw err;
      },
    };

    const resB = await downloadFileSwarm({
      totalBytes,
      destPath: destB,
      sources: [floodedSourceA, makeSource('acct_B', 4), makeSource('acct_C', 4)],
      threads: 4,
      floodCooldownMsOverride: () => 60_000, // keep Account A in cooldown while B & C finish
      onWarning: (w) => warnings.push(w),
    });

    assert.equal(floodTriggered, true);
    assert.ok(resB.floodReassignments >= 2, `Expected >=2 reassigned blocks, got ${resB.floodReassignments}`);
    assert.equal(resB.accountBlockCounts['acct_A'], 0);
    assert.equal(resB.accountBlockCounts['acct_B'] + resB.accountBlockCounts['acct_C'], 6);
    assert.ok(warnings.some((w) => w.includes('FloodWait 45s')));
    assert.equal(sha256(fs.readFileSync(destB)), expectedHash);

    // --- Sub-case C: Interrupted .part resume ---
    const destC = path.join(workDir, 'resumable_video.mkv');
    const abortCtrl = new AbortController();
    let chunksPulled = 0;

    const interruptingSource: SwarmAccountSource = {
      id: 'acct_resume',
      label: 'ResumeAcct',
      fetchChunk: async (offset, limit) => {
        chunksPulled++;
        if (chunksPulled >= 3) {
          abortCtrl.abort();
          throw new Error('Download aborted');
        }
        return payload.subarray(offset, Math.min(totalBytes, offset + limit));
      },
    };

    await assert.rejects(
      () =>
        downloadFileSwarm({
          totalBytes,
          destPath: destC,
          sources: [interruptingSource],
          threads: 1,
          signal: abortCtrl.signal,
        }),
      /aborted/i
    );

    assert.equal(fs.existsSync(`${destC}.part`), true);
    assert.equal(fs.existsSync(`${destC}.part.meta.json`), true);

    // Resume from the existing .part file
    const resC = await downloadFileSwarm({
      totalBytes,
      destPath: destC,
      sources: [makeSource('acct_resume', 2)],
      threads: 4,
    });

    assert.equal(resC.resumedBlocks, 2);
    assert.equal(resC.resumedBytes, 2 * CHUNK_SIZE_BYTES);
    assert.equal(resC.downloadedBytes, totalBytes - 2 * CHUNK_SIZE_BYTES);
    assert.equal(fs.existsSync(`${destC}.part`), false);
    assert.equal(sha256(fs.readFileSync(destC)), expectedHash);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('CLI mirrorgram download, download run, and backup run filters support --dry-run and --json', () => {
  const dataDir = createTempDir('mirrorgram-phase3-cli-');
  const env = { TELEGRAM_STUDIO_DATA_DIR: dataDir };
  seedPhase3Fixture(dataDir);

  try {
    // Help exposes download options and filter flags
    const helpRes = runCliSubprocess(['download', '--help', '--no-color'], { env });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /--threads/);
    assert.match(helpRes.stdout, /--accounts/);
    assert.match(helpRes.stdout, /--download-archive/);
    assert.match(helpRes.stdout, /--types/);
    assert.match(helpRes.stdout, /--min-size/);

    // 1. Direct `mirrorgram download` syntax with filters, threads, and dry-run JSON
    const dlDirect = runCliSubprocess(
      [
        'download',
        '-s',
        'Movies Archive',
        '--types',
        'video,doc',
        '--ext',
        '.mkv,pdf',
        '--min-size',
        '10MB',
        '--max-size',
        '2GB',
        '--after',
        '2025-01-01',
        '--before',
        '2025-12-31',
        '--match',
        '1080p',
        '--exclude-match',
        'sample',
        '--threads',
        '6',
        '--accounts',
        'all',
        '--range',
        '10-50',
        '--offline',
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(dlDirect.status, 0, dlDirect.stderr);
    const directJson = JSON.parse(dlDirect.stdout);
    assert.equal(directJson.ok, true);
    assert.equal(directJson.dry_run, true);
    assert.equal(directJson.channel_id, '-1002343159658');
    assert.equal(directJson.threads, 6);
    assert.deepEqual(directJson.range, { start: 10, end: 50 });
    assert.equal(directJson.filter.active, true);
    assert.deepEqual(directJson.filter.types, ['video', 'doc']);
    assert.deepEqual(directJson.filter.extensions, ['mkv', 'pdf']);
    assert.equal(directJson.filter.min_size_bytes, 10 * 1024 * 1024);

    // 2. Explicit `mirrorgram download run` syntax with direct t.me post link and custom template
    const dlRun = runCliSubprocess(
      [
        'download',
        'run',
        '-u',
        'https://t.me/sample_public_chan/42',
        '-o',
        './Out/%(channel)s/%(date)s_%(id)s.%(ext)s',
        '--offline',
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(dlRun.status, 0, dlRun.stderr);
    const runJson = JSON.parse(dlRun.stdout);
    assert.equal(runJson.ok, true);
    assert.equal(runJson.dry_run, true);
    assert.deepEqual(runJson.range, { start: 42, end: 42 });
    assert.equal(runJson.locator, '@sample_public_chan');
    assert.match(runJson.sample_output_path, /Out[\\/].*_42\.mp4$/);

    // 3. Invalid --threads exits with code 2
    const badThreads = runCliSubprocess(
      ['download', '-s', 'Movies Archive', '--threads', '12', '--dry-run', '--json'],
      { env }
    );
    assert.equal(badThreads.status, 2);

    // 4. Shared Smart Filter flags wired into `mirrorgram backup run`
    const backupFiltered = runCliSubprocess(
      [
        'backup',
        'run',
        '-s',
        'Movies Archive',
        '-d',
        'Backup Destination',
        '--types',
        'video',
        '--min-size',
        '5MB',
        '--offline',
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(backupFiltered.status, 0, backupFiltered.stderr);
    const backupJson = JSON.parse(backupFiltered.stdout);
    assert.equal(backupJson.dry_run, true);
    assert.equal(backupJson.filter.active, true);
    assert.deepEqual(backupJson.filter.types, ['video']);
    assert.equal(backupJson.filter.min_size_bytes, 5 * 1024 * 1024);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
