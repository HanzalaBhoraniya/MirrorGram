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

function runIsolatedScript(dataDir: string, code: string): string {
  const res = execFileSync(TSX_BIN, ['--input-type=module', '-e', code], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      TELEGRAM_STUDIO_DATA_DIR: dataDir,
    },
    encoding: 'utf8',
    timeout: 25_000,
  });
  return res.trim();
}

test('Spintax expansion (nested & flat) and {first_name}/{username} fallback rendering', async () => {
  const tmpDir = createTempDir('mirrorgram-spintax-');
  const out = runIsolatedScript(
    tmpDir,
    `
    import assert from 'node:assert/strict';
    import {
      expandSpintax,
      renderPersonalizedMessage,
      filterPrivateUserDialogs,
    } from './src/core/broadcaster.ts';

    // 1. Nested spintax deterministic selection (rng = 0 -> first branch, rng = 0.99 -> last branch)
    const nested = '{Hi|Hello|{Hey|Yo}} {first_name}, {check {this|that}|see details}!';
    assert.equal(expandSpintax(nested, () => 0), 'Hi {first_name}, check this!');
    assert.equal(expandSpintax(nested, () => 0.99), 'Yo {first_name}, see details!');

    // 2. Placeholder substitution with full metadata
    const renderedAlice = renderPersonalizedMessage(
      '{Hi|Hey} {first_name} ({full_name}) [{username}] @{username}',
      {
        user_id: '101',
        first_name: 'Alice',
        last_name: 'Smith',
        username: 'alice_tg',
      },
      () => 0
    );
    assert.equal(renderedAlice, 'Hi Alice (Alice Smith) [@alice_tg] @alice_tg');

    // 3. Fallbacks when first_name and username are missing
    const renderedAnon = renderPersonalizedMessage(
      'Hello {first_name} {last_name}, reach out {username}!',
      { user_id: '202', first_name: null, last_name: null, username: null },
      () => 0
    );
    assert.equal(renderedAnon, 'Hello there, reach out there!');

    // 4. First-name fallback for {username} when user has first_name but no username
    const renderedNoHandle = renderPersonalizedMessage(
      'Hey {username}!',
      { user_id: '303', first_name: 'Bob', username: null },
      () => 0
    );
    assert.equal(renderedNoHandle, 'Hey Bob!');

    // 5. Private dialog filtering excludes bots, channels, groups, deleted, self, and 777000
    const filteredAll = filterPrivateUserDialogs([
      { isChannel: true, entity: { className: 'Channel', id: 1 } },
      { isGroup: true, entity: { className: 'Chat', id: 2 } },
      { entity: { className: 'User', id: 3, firstName: 'BotUser', bot: true } },
      { entity: { className: 'User', id: 4, firstName: 'Ghost', deleted: true } },
      { entity: { className: 'User', id: 5, firstName: 'Me', self: true } },
      { entity: { className: 'User', id: 777000, firstName: 'Telegram' } },
      { entity: { className: 'User', id: 1001, firstName: 'Alice', username: 'alice', mutualContact: true } },
      { entity: { className: 'User', id: 1002, firstName: 'Bob', username: 'bob', mutualContact: false } },
    ]);
    assert.deepEqual(filteredAll.map((u) => u.user_id), ['1001', '1002']);

    const filteredMutual = filterPrivateUserDialogs(
      [
        { entity: { className: 'User', id: 1001, firstName: 'Alice', mutualContact: true } },
        { entity: { className: 'User', id: 1002, firstName: 'Bob', mutualContact: false } },
      ],
      { mutualOnly: true }
    );
    assert.deepEqual(filteredMutual.map((u) => u.user_id), ['1001']);
    console.log('SPINTAX_OK');
    `
  );
  try {
    assert.equal(out, 'SPINTAX_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SQLite contact_groups CRUD and multi-group recipient deduplication', () => {
  const tmpDir = createTempDir('mirrorgram-groups-db-');
  try {
    const out = runIsolatedScript(
      tmpDir,
      `
      import assert from 'node:assert/strict';
      import { db, initializeCoreStorage } from './src/core/db.ts';

      await initializeCoreStorage();

      const gA = db.createContactGroup('GroupA', 'First list');
      const gB = db.createContactGroup('GroupB', 'Second list');
      assert.equal(gA.member_count, 0);

      // Add overlapping user 'u2' to both groups
      db.upsertContactGroupMembers(gA.id, [
        { user_id: 'u1', username: 'alice', first_name: 'Alice', is_mutual: true },
        { user_id: 'u2', username: 'bob', first_name: 'Bob', is_mutual: false },
      ]);
      db.upsertContactGroupMembers(gB.id, [
        { user_id: 'u2', username: 'bob', first_name: 'Bob', is_mutual: false },
        { user_id: 'u3', username: 'carol', first_name: 'Carol', is_mutual: true },
      ]);

      const groups = db.listContactGroups();
      assert.equal(groups.length, 2);
      assert.equal(groups.find((g) => g.name === 'GroupA')?.member_count, 2);
      assert.equal(groups.find((g) => g.name === 'GroupB')?.member_count, 2);

      // Multi-group deduplication across GroupA,GroupB -> 3 unique users (u1, u2, u3)
      const dedup = db.getDeduplicatedMembersForGroups(['GroupA', 'GroupB', 'MissingGroup']);
      assert.deepEqual(dedup.missingGroups, ['MissingGroup']);
      assert.deepEqual(dedup.groups.map((g) => g.name), ['GroupA', 'GroupB']);
      assert.deepEqual(dedup.members.map((m) => m.user_id).sort(), ['u1', 'u2', 'u3']);

      // Remove specific member by @username
      const rmMember = db.removeContactGroupMembers(gA.id, ['@bob']);
      assert.equal(rmMember.removed, 1);
      assert.equal(rmMember.remaining, 1);

      // Delete entire GroupB
      assert.equal(db.deleteContactGroup('GroupB'), true);
      assert.equal(db.listContactGroups().length, 1);
      console.log('GROUP_CRUD_OK');
      `
    );
    assert.equal(out, 'GROUP_CRUD_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Broadcast campaign persistence, --resume skipping sent rows, privacy skips, and PEER_FLOOD circuit-breaker', () => {
  const tmpDir = createTempDir('mirrorgram-broadcast-engine-');
  try {
    const out = runIsolatedScript(
      tmpDir,
      `
      import assert from 'node:assert/strict';
      import { db, initializeCoreStorage } from './src/core/db.ts';
      import { runBroadcastCampaign } from './src/core/broadcaster.ts';

      await initializeCoreStorage();

      // Campaign 1: Send u1 (ok), u2 (USER_PRIVACY_RESTRICTED -> skipped), u3 (PEER_FLOOD -> halt immediately)
      const c1 = db.createBroadcastCampaign({
        name: 'Launch Blast',
        target_summary: 'groups:VIP',
        message_template: '{Hi|Hello} {first_name}!',
        recipients: [
          { user_id: 'u1', first_name: 'Alice', username: 'alice' },
          { user_id: 'u2', first_name: 'Bob', username: 'bob' },
          { user_id: 'u3', first_name: 'Carol', username: 'carol' },
          { user_id: 'u4', first_name: 'Dave', username: 'dave' },
        ],
      });

      const attemptedRun1 = [];
      const res1 = await runBroadcastCampaign({
        campaignId: c1.id,
        minDelaySec: 0,
        maxDelaySec: 0,
        rng: () => 0,
        sleep: async () => true,
        sendMessage: async ({ recipient, text }) => {
          attemptedRun1.push({ id: recipient.user_id, text });
          if (recipient.user_id === 'u2') {
            throw { errorMessage: 'USER_PRIVACY_RESTRICTED' };
          }
          if (recipient.user_id === 'u3') {
            throw { errorMessage: 'PEER_FLOOD' };
          }
        },
      });

      assert.equal(res1.halted_reason, 'peer_flood');
      assert.equal(res1.campaign.status, 'paused_peer_flood');
      assert.equal(res1.sent_this_run, 1);
      assert.equal(res1.skipped_this_run, 1);
      assert.equal(res1.remaining_pending, 2); // u3 and u4 remain pending
      assert.ok(res1.warning?.includes('@SpamBot'));
      assert.deepEqual(attemptedRun1.map((x) => x.id), ['u1', 'u2', 'u3']); // u4 never attempted after PEER_FLOOD!

      // Resume Campaign 1: MUST skip u1 (sent) and u2 (skipped) and only send to pending u3 and u4
      const attemptedRun2 = [];
      const res2 = await runBroadcastCampaign({
        campaignId: c1.id,
        minDelaySec: 0,
        maxDelaySec: 0,
        rng: () => 0,
        sleep: async () => true,
        sendMessage: async ({ recipient, text }) => {
          attemptedRun2.push({ id: recipient.user_id, text });
        },
      });

      assert.equal(res2.halted_reason, 'completed');
      assert.equal(res2.campaign.status, 'completed');
      assert.deepEqual(attemptedRun2.map((x) => x.id), ['u3', 'u4']);
      assert.equal(attemptedRun2[0].text, 'Hi Carol!');
      assert.equal(attemptedRun2[1].text, 'Hi Dave!');
      assert.equal(res2.campaign.sent_count, 3);
      assert.equal(res2.campaign.skipped_count, 1);
      assert.equal(res2.campaign.failed_count, 0);

      // Campaign 2: FloodWait > 120s triggers PEER_FLOOD halt; FloodWait <= 120s waits seconds+5 and retries
      const c2 = db.createBroadcastCampaign({
        target_summary: 'to:@eve',
        message_template: 'Hey {first_name}',
        recipients: [
          { user_id: 'u5', first_name: 'Eve' },
          { user_id: 'u6', first_name: 'Frank' },
        ],
      });
      const sleepDurations = [];
      let eveAttempts = 0;
      const res3 = await runBroadcastCampaign({
        campaignId: c2.id,
        minDelaySec: 0,
        maxDelaySec: 0,
        skipReplied: true,
        checkIncomingReply: async (r) => r.user_id === 'u6',
        sleep: async (ms) => {
          sleepDurations.push(ms);
          return true;
        },
        sendMessage: async ({ recipient }) => {
          if (recipient.user_id === 'u5' && eveAttempts++ === 0) {
            throw { seconds: 10, errorMessage: 'FLOOD_WAIT_10' };
          }
        },
      });
      assert.equal(res3.halted_reason, 'completed');
      assert.deepEqual(sleepDurations, [15_000]); // 10s + 5s buffer
      assert.equal(res3.campaign.sent_count, 1);
      assert.equal(res3.campaign.skipped_count, 1); // u6 skipped via --skip-replied

      console.log('BROADCAST_ENGINE_OK');
      `
    );
    assert.equal(out, 'BROADCAST_ENGINE_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI group & broadcast --dry-run and --json output formatting work end-to-end', () => {
  const tmpDir = createTempDir('mirrorgram-qol1-cli-');
  const env = { TELEGRAM_STUDIO_DATA_DIR: tmpDir };

  try {
    // 1. Seed two overlapping groups via `group create` CLI + DB member insert
    const createA = runCliSubprocess(
      ['group', 'create', 'VIP Buyers', '-d', 'Early supporters', '--json'],
      { env }
    );
    assert.equal(createA.status, 0, createA.stderr);
    const createAJson = JSON.parse(createA.stdout);
    assert.equal(createAJson.ok, true);
    assert.equal(createAJson.group.name, 'VIP Buyers');

    const createB = runCliSubprocess(['group', 'create', 'Beta Testers', '--json'], { env });
    assert.equal(createB.status, 0, createB.stderr);

    // Seed overlapping members in VIP Buyers & Beta Testers
    runIsolatedScript(
      tmpDir,
      `
      import { db, initializeCoreStorage } from './src/core/db.ts';
      await initializeCoreStorage();
      const gA = db.getContactGroup('VIP Buyers');
      const gB = db.getContactGroup('Beta Testers');
      db.upsertContactGroupMembers(gA.id, [
        { user_id: '1001', username: 'alice', first_name: 'Alice', is_mutual: true },
        { user_id: '1002', username: 'bob', first_name: 'Bob', is_mutual: false },
      ]);
      db.upsertContactGroupMembers(gB.id, [
        { user_id: '1002', username: 'bob', first_name: 'Bob', is_mutual: false },
        { user_id: '1003', username: 'carol', first_name: 'Carol', is_mutual: true },
      ]);
      db.flush();
      `
    );

    // 2. `group list --json` and `group show --json`
    const listRes = runCliSubprocess(['group', 'list', '--json'], { env });
    assert.equal(listRes.status, 0, listRes.stderr);
    const listJson = JSON.parse(listRes.stdout);
    assert.equal(listJson.length, 2);
    assert.equal(listJson[0].member_count, 2);

    const showRes = runCliSubprocess(['group', 'show', 'VIP Buyers', '--json'], { env });
    assert.equal(showRes.status, 0, showRes.stderr);
    const showJson = JSON.parse(showRes.stdout);
    assert.equal(showJson.group.name, 'VIP Buyers');
    assert.equal(showJson.members.length, 2);

    // 3. `broadcast run -g "VIP Buyers,Beta Testers" --dry-run --json` deduplicates 4 -> 3 recipients
    const bcastDry = runCliSubprocess(
      [
        'broadcast',
        'run',
        '-g',
        'VIP Buyers,Beta Testers',
        '-m',
        '{Hi|Hello} {first_name}, new release is live!',
        '--min-delay',
        '40',
        '--max-delay',
        '60',
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(bcastDry.status, 0, bcastDry.stderr);
    const bcastJson = JSON.parse(bcastDry.stdout);
    assert.equal(bcastJson.ok, true);
    assert.equal(bcastJson.dry_run, true);
    assert.equal(bcastJson.recipient_count, 3);
    assert.match(bcastJson.sample_message, /^(Hi|Hello) Alice, new release is live!$/);
    assert.equal(bcastJson.estimated_duration_seconds, 100); // (3 - 1) * 50s midpoint

    // 4. `broadcast history --json` on empty campaigns returns [] cleanly
    const histRes = runCliSubprocess(['broadcast', 'history', '--json'], { env });
    assert.equal(histRes.status, 0, histRes.stderr);
    assert.deepEqual(JSON.parse(histRes.stdout), []);

    // 5. `group remove` specific user & full group with --yes --json
    const rmUser = runCliSubprocess(
      ['group', 'remove', 'VIP Buyers', '--users', '@bob', '--json'],
      { env }
    );
    assert.equal(rmUser.status, 0, rmUser.stderr);
    const rmUserJson = JSON.parse(rmUser.stdout);
    assert.equal(rmUserJson.removed, 1);
    assert.equal(rmUserJson.remaining, 1);

    const rmGroup = runCliSubprocess(['group', 'remove', 'Beta Testers', '-y', '--json'], { env });
    assert.equal(rmGroup.status, 0, rmGroup.stderr);
    assert.equal(JSON.parse(rmGroup.stdout).deleted, 'Beta Testers');

    // 6. Verify `--help` includes group and broadcast domains
    const helpRes = runCliSubprocess(['--help', '--no-color'], { env });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.match(helpRes.stdout, /\bgroup\b/);
    assert.match(helpRes.stdout, /\bbroadcast\b/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
