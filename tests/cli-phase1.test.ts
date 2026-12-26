import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  getGlobalConfigCandidates,
  loadMirrorGramConfig,
  parseConfigContent,
} from '../src/core/config.ts';
import {
  parseChannelInput,
  resolveChannelTarget,
} from '../src/core/resolver.ts';
import { execTsxSync, spawnTsxSync } from './helpers/tsx.ts';

const REPO_ROOT = process.cwd();

function runCliSubprocess(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnTsxSync([path.join(REPO_ROOT, 'src', 'cli.ts'), ...args], {
    cwd: options.cwd ?? REPO_ROOT,
    env: {
      ...process.env,
      ...options.env,
    },
    encoding: 'utf8',
    timeout: 20_000,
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

function seedTempSqliteFixture(dataDir: string): void {
  const script = `
    (async () => {
      const { db } = await import('./server/db.ts');
      const { initSqliteEngine } = await import('./server/sqliteAdapter.ts');
      await initSqliteEngine();
      db.ensureOpen();
      db.upsertAccount({
        phone: '+15550001111',
        api_id: 123456,
        api_hash: '0123456789abcdef0123456789abcdef',
        session_string: '1BVtsOHwBu-mock-session-string',
        username: 'alice_dev',
        first_name: 'Alice',
        premium: true,
      });
      db.updateAccountHealth('+15550001111', 'active', '', true);
      db.addChannel(-1002343159658, 'Movies Archive HQ', 'source', 'movies_hq');
      db.saveChannelAccess({
        account_phone: '+15550001111',
        channel_id: -1002343159658,
        channel_type: 'source',
        access_hash: '9876543210',
        title: 'Movies Archive HQ',
        username: 'movies_hq',
        can_read: true,
        can_post: false,
        is_admin: false,
        is_owner: false,
        access_state: 'verified',
        permission_detail: { can_read: true, can_post: false, restricted: true },
      });
      db.addChannel(-1009988776655, 'Movies Backup Destination', 'destination', 'movies_backup');
      db.saveChannelAccess({
        account_phone: '+15550001111',
        channel_id: -1009988776655,
        channel_type: 'destination',
        access_hash: '1122334455',
        title: 'Movies Backup Destination',
        username: 'movies_backup',
        can_read: true,
        can_post: true,
        is_admin: true,
        is_owner: true,
        access_state: 'verified',
        permission_detail: { can_read: true, can_post: true, restricted: false },
      });
      db.addChannel(-1004455667788, 'Python Tutorials', 'source', 'py_tuts');
      db.setCursor(-1002343159658, -1009988776655, 145);
      db.flush();
    })().catch((e) => { console.error(e); process.exit(1); });
  `;
  execTsxSync(['-e', script], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      TELEGRAM_STUDIO_DATA_DIR: dataDir,
    },
    encoding: 'utf8',
    stdio: 'pipe',
    timeout: 20_000,
  });
}

test('CLI --help exposes banner, global flags, and auth/channel subcommands', () => {
  const rootHelp = runCliSubprocess(['--help', '--no-color']);
  assert.equal(rootHelp.status, 0);
  assert.match(rootHelp.stdout, /MirrorGram CLI v/);
  assert.match(rootHelp.stdout, /--dry-run/);
  assert.match(rootHelp.stdout, /--json/);
  assert.match(rootHelp.stdout, /-y, --yes/);
  assert.match(rootHelp.stdout, /--no-color/);
  assert.match(rootHelp.stdout, /--config <path>/);
  assert.match(rootHelp.stdout, /--ignore-config/);
  assert.match(rootHelp.stdout, /\bauth\b/);
  assert.match(rootHelp.stdout, /\bchannel\b/);

  const authHelp = runCliSubprocess(['auth', '--help', '--no-color']);
  assert.equal(authHelp.status, 0);
  assert.match(authHelp.stdout, /\blogin\b/);
  assert.match(authHelp.stdout, /\bstatus\b/);
  assert.match(authHelp.stdout, /\blogout\b/);

  const channelHelp = runCliSubprocess(['channel', '--help', '--no-color']);
  assert.equal(channelHelp.status, 0);
  assert.match(channelHelp.stdout, /\blist\b/);
  assert.match(channelHelp.stdout, /\bimport\b/);
  assert.match(channelHelp.stdout, /\bcreate\b/);
  assert.match(channelHelp.stdout, /\bpermissions\b/);
  assert.match(channelHelp.stdout, /\brepair\b/);
});

test('mirrorgram.conf parser handles yt-dlp-style key=value, flags, quotes, and comments', () => {
  const parsed = parseConfigContent(`
    # Portable MirrorGram config
    api_id = 987654
    api-hash="secret-hash-value" # inline comment
    --dry-run
    --data-dir '/tmp/custom-mg'
    yes: true
    ; ignored comment line
  `);

  assert.equal(parsed['api-id'], '987654');
  assert.equal(parsed['api-hash'], 'secret-hash-value');
  assert.equal(parsed['dry-run'], 'true');
  assert.equal(parsed['data-dir'], '/tmp/custom-mg');
  assert.equal(parsed['yes'], 'true');
});

test('portable ./mirrorgram.conf takes precedence over global config and respects --ignore-config', () => {
  const tmpRoot = createTempDir('mg-conf-test-');
  const workDir = path.join(tmpRoot, 'work');
  const homeDir = path.join(tmpRoot, 'home');
  const globalDir = path.join(homeDir, '.config', 'mirrorgram');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(globalDir, { recursive: true });

  const globalConfigPath = path.join(globalDir, 'config');
  fs.writeFileSync(globalConfigPath, 'api_id=111111\ndry-run=true\n', 'utf8');

  try {
    // 1. Falls back to global config when portable ./mirrorgram.conf is absent
    const fromGlobal = loadMirrorGramConfig({
      cwd: workDir,
      execDir: workDir,
      homedir: homeDir,
      platform: 'linux',
      env: {},
    });
    assert.equal(fromGlobal.configPath, globalConfigPath);
    assert.equal(fromGlobal.values['api-id'], '111111');
    assert.equal(fromGlobal.values['dry-run'], 'true');

    // 2. Portable ./mirrorgram.conf wins over global config
    const portablePath = path.join(workDir, 'mirrorgram.conf');
    fs.writeFileSync(portablePath, 'api_id=222222\njson=true\n', 'utf8');

    const fromPortable = loadMirrorGramConfig({
      cwd: workDir,
      execDir: workDir,
      homedir: homeDir,
      platform: 'linux',
      env: {},
    });
    assert.equal(fromPortable.configPath, portablePath);
    assert.equal(fromPortable.values['api-id'], '222222');
    assert.equal(fromPortable.values['json'], 'true');

    // 3. --ignore-config skips both portable and global configs
    const ignored = loadMirrorGramConfig({
      cwd: workDir,
      execDir: workDir,
      homedir: homeDir,
      platform: 'linux',
      env: {},
      ignoreConfig: true,
    });
    assert.equal(ignored.configPath, null);
    assert.equal(ignored.ignoredConfig, true);
    assert.deepEqual(ignored.values, {});

    // 4. Windows global fallback points to %APPDATA%\mirrorgram\config.txt
    const winCandidates = getGlobalConfigCandidates({
      platform: 'win32',
      homedir: 'C:\\Users\\Dev',
      env: { APPDATA: 'C:\\Users\\Dev\\AppData\\Roaming' },
    });
    assert.ok(winCandidates[0].endsWith(path.join('mirrorgram', 'config.txt')));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('fuzzy channel & Telegram link resolver handles IDs, URLs, @usernames, and fuzzy titles', () => {
  const sampleChannels = [
    {
      channel_id: '-1002343159658',
      title: 'Movies Archive HQ',
      channel_type: 'source' as const,
      username: 'movies_hq',
      active: 1,
      is_completed: 0,
      last_verified_at: null,
      created_at: 0,
      updated_at: 0,
      is_list: false,
      access_summary: [],
    },
    {
      channel_id: '-1009988776655',
      title: 'Movies Backup Destination',
      channel_type: 'destination' as const,
      username: 'movies_backup',
      active: 1,
      is_completed: 0,
      last_verified_at: null,
      created_at: 0,
      updated_at: 0,
      is_list: false,
      access_summary: [],
    },
    {
      channel_id: '-1004455667788',
      title: 'Python Tutorials',
      channel_type: 'source' as const,
      username: 'py_tuts',
      active: 1,
      is_completed: 0,
      last_verified_at: null,
      created_at: 0,
      updated_at: 0,
      is_list: false,
      access_summary: [],
    },
  ];

  // Link parser checks
  const privatePost = parseChannelInput('https://t.me/c/2343159658/42');
  assert.equal(privatePost.kind, 'id');
  assert.equal(privatePost.markedId, -1002343159658);
  assert.equal(privatePost.messageId, 42);

  const publicPost = parseChannelInput('https://t.me/s/movies_hq/108');
  assert.equal(publicPost.kind, 'username');
  assert.equal(publicPost.slug, 'movies_hq');
  assert.equal(publicPost.messageId, 108);

  // Marked ID, raw positive ID, t.me/c link, @username, and fuzzy title resolution
  const byMarked = resolveChannelTarget('-1002343159658', { channels: sampleChannels });
  assert.equal(byMarked.matched, true);
  if (byMarked.matched) assert.equal(byMarked.channel.title, 'Movies Archive HQ');

  const byRaw = resolveChannelTarget('2343159658', { channels: sampleChannels });
  assert.equal(byRaw.matched, true);
  if (byRaw.matched) assert.equal(byRaw.channel.channel_id, '-1002343159658');

  const byPrivateLink = resolveChannelTarget('https://t.me/c/2343159658/77', { channels: sampleChannels });
  assert.equal(byPrivateLink.matched, true);
  if (byPrivateLink.matched) {
    assert.equal(byPrivateLink.channel.channel_id, '-1002343159658');
    assert.equal(byPrivateLink.messageId, 77);
  }

  const byUsername = resolveChannelTarget('@MOVIES_HQ', { channels: sampleChannels });
  assert.equal(byUsername.matched, true);
  if (byUsername.matched) assert.equal(byUsername.channel.channel_id, '-1002343159658');

  const byFuzzyTokens = resolveChannelTarget('mov arch', { channels: sampleChannels });
  assert.equal(byFuzzyTokens.matched, true);
  if (byFuzzyTokens.matched) assert.equal(byFuzzyTokens.channel.title, 'Movies Archive HQ');

  const byFuzzyPython = resolveChannelTarget('py tut', { channels: sampleChannels });
  assert.equal(byFuzzyPython.matched, true);
  if (byFuzzyPython.matched) assert.equal(byFuzzyPython.channel.title, 'Python Tutorials');

  // Ambiguous prefix returns candidates instead of guessing
  const ambiguous = resolveChannelTarget('movies', { channels: sampleChannels });
  assert.equal(ambiguous.matched, false);
  assert.equal(ambiguous.ambiguous, true);
  if (ambiguous.ambiguous) assert.equal(ambiguous.candidates.length, 2);
});

test('end-to-end CLI --json, --dry-run, and fuzzy resolution against temporary SQLite fixture', () => {
  const dataDir = createTempDir('mg-cli-db-');
  try {
    seedTempSqliteFixture(dataDir);
    const env = { TELEGRAM_STUDIO_DATA_DIR: dataDir };

    // 1. `auth status --offline --json` emits clean JSON envelope without leaking secrets
    const statusRes = runCliSubprocess(['auth', 'status', '--offline', '--json', '--ignore-config'], { env });
    assert.equal(statusRes.status, 0, statusRes.stderr);
    const statusJson = JSON.parse(statusRes.stdout) as {
      ok: boolean;
      accounts: Array<Record<string, unknown>>;
    };
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.accounts.length, 1);
    assert.equal(statusJson.accounts[0].username, '@alice_dev');
    assert.equal(statusJson.accounts[0].status, 'active');
    assert.equal(statusJson.accounts[0].premium, true);
    assert.equal(statusRes.stdout.includes('0123456789abcdef'), false);
    assert.equal(statusRes.stdout.includes('1BVtsOHwBu'), false);

    // 2. `channel list --json` emits channels with noforwards badge & progress
    const listRes = runCliSubprocess(['channel', 'list', '--json', '--ignore-config'], { env });
    assert.equal(listRes.status, 0, listRes.stderr);
    const listJson = JSON.parse(listRes.stdout) as Array<Record<string, unknown>>;
    assert.equal(listJson.length, 3);
    const movies = listJson.find((c) => c.channel_id === '-1002343159658');
    assert.ok(movies);
    assert.equal(movies.noforwards, true);
    assert.equal(movies.role, 'source');

    // 3. `channel list --role dest --json` filters strictly to destination channels
    const destOnly = runCliSubprocess(['channel', 'list', '--role', 'dest', '--json', '--ignore-config'], { env });
    assert.equal(destOnly.status, 0, destOnly.stderr);
    const destJson = JSON.parse(destOnly.stdout) as Array<Record<string, unknown>>;
    assert.equal(destJson.length, 1);
    assert.equal(destJson[0].channel_id, '-1009988776655');

    // 4. `channel repair "mov arch" --toggle-role --dry-run --json` resolves fuzzy title and simulates safely
    const repairDry = runCliSubprocess(
      ['channel', 'repair', 'mov arch', '--toggle-role', '--dry-run', '--json', '--ignore-config'],
      { env }
    );
    assert.equal(repairDry.status, 0, repairDry.stderr);
    const repairJson = JSON.parse(repairDry.stdout) as Record<string, unknown>;
    assert.equal(repairJson.dry_run, true);
    assert.equal(repairJson.channel_id, '-1002343159658');
    assert.equal(repairJson.current_role, 'source');
    assert.equal(repairJson.target_role, 'destination');

    // 5. `channel create --title "Vault" --count 2 --with-list --dry-run --json` plans 4 channels
    const createDry = runCliSubprocess(
      ['channel', 'create', '--title', 'Vault', '--count', '2', '--with-list', '--dry-run', '--json', '--ignore-config'],
      { env }
    );
    assert.equal(createDry.status, 0, createDry.stderr);
    const createJson = JSON.parse(createDry.stdout) as { planned_channels: string[]; dry_run: boolean };
    assert.equal(createJson.dry_run, true);
    assert.deepEqual(createJson.planned_channels, [
      'Vault Backup 1',
      'Vault Backup 1 list',
      'Vault Backup 2',
      'Vault Backup 2 list',
    ]);

    // 6. `channel permissions --offline --json` returns cached matrix cleanly
    const permsRes = runCliSubprocess(['channel', 'permissions', '--offline', '--json', '--ignore-config'], { env });
    assert.equal(permsRes.status, 0, permsRes.stderr);
    const permsJson = JSON.parse(permsRes.stdout) as { ok: boolean; matrix: Array<Record<string, unknown>> };
    assert.equal(permsJson.ok, true);
    assert.equal(permsJson.matrix.length, 2);

    // 7. `auth login --dry-run --json` with explicit --config loads credentials from mirrorgram.conf
    const customConf = path.join(dataDir, 'custom.conf');
    fs.writeFileSync(customConf, 'api_id=555555\napi_hash=abcdef1234567890\nphone=+15559998888\n', 'utf8');
    const loginDry = runCliSubprocess(
      ['auth', 'login', '--dry-run', '--json', '--config', customConf],
      { env }
    );
    assert.equal(loginDry.status, 0, loginDry.stderr);
    const loginJson = JSON.parse(loginDry.stdout) as Record<string, unknown>;
    assert.equal(loginJson.dry_run, true);
    assert.equal(loginJson.api_id, 555555);
    assert.equal(loginDry.stdout.includes('abcdef1234567890'), false);

    // 8. Non-zero exit code on invalid role
    const badRole = runCliSubprocess(['channel', 'list', '--role', 'invalid', '--json', '--ignore-config'], { env });
    assert.notEqual(badRole.status, 0);
    const badJson = JSON.parse(badRole.stdout) as { ok: boolean; error: string };
    assert.equal(badJson.ok, false);
    assert.match(badJson.error, /Invalid role/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
