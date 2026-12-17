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

test('Duration & datetime parsing for --inactive, --at, --until, and --before rejects past dates', () => {
  const tmpDir = createTempDir('mirrorgram-qol2-dates-');
  try {
    const out = runIsolatedScript(
      tmpDir,
      `
      import assert from 'node:assert/strict';
      import {
        parseDurationSeconds,
        parseFutureDateTime,
        parseBeforeDate,
      } from './src/core/qol.ts';

      assert.equal(parseDurationSeconds('30d', '--inactive'), 30 * 86400);
      assert.equal(parseDurationSeconds('12h', '--inactive'), 12 * 3600);
      assert.equal(parseDurationSeconds('+90m', '--at'), 90 * 60);

      assert.throws(() => parseDurationSeconds('0h', '--inactive'), /positive duration/i);
      assert.throws(() => parseDurationSeconds('soon', '--inactive'), /Invalid --inactive/i);

      const baseNow = new Date('2026-12-16T10:00:00Z').getTime();
      const plus2h = parseFutureDateTime('+2h', baseNow, '--at');
      assert.equal(plus2h.getTime(), baseNow + 2 * 3600 * 1000);

      const plus1d = parseFutureDateTime('+1d', baseNow, '--until');
      assert.equal(plus1d.getTime(), baseNow + 86400 * 1000);

      const absFuture = parseFutureDateTime('2026-12-18 09:00', baseNow, '--at');
      assert.equal(absFuture.getFullYear(), 2026);
      assert.equal(absFuture.getMonth(), 11);
      assert.equal(absFuture.getDate(), 18);
      assert.equal(absFuture.getHours(), 9);
      assert.equal(absFuture.getMinutes(), 0);

      const isoFuture = parseFutureDateTime('2026-12-18T09:30:00Z', baseNow, '--at');
      assert.equal(isoFuture.toISOString(), '2026-12-18T09:30:00.000Z');

      // Past dates must be rejected cleanly
      assert.throws(
        () => parseFutureDateTime('2026-12-15 09:00', baseNow, '--at'),
        /in the past/i
      );
      assert.throws(
        () => parseFutureDateTime('2026-12-16T10:00:00Z', baseNow, '--until'),
        /in the past/i
      );

      // --before date validation
      const before = parseBeforeDate('2026-06-01');
      assert.equal(before.getFullYear(), 2026);
      assert.equal(before.getMonth(), 5);
      assert.equal(before.getDate(), 1);
      assert.throws(() => parseBeforeDate('2026-02-31'), /Invalid --before/i);

      console.log('DATES_OK');
      `
    );
    assert.equal(out, 'DATES_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Peer-type routing selects messages.* vs channels.* and normalizes unread/muted dialogs', () => {
  const tmpDir = createTempDir('mirrorgram-qol2-peers-');
  try {
    const out = runIsolatedScript(
      tmpDir,
      `
      import assert from 'node:assert/strict';
      import {
        selectReadHistoryMethod,
        selectDeleteMessagesMethod,
        normalizeDialogItem,
      } from './src/core/qol.ts';

      const dmUser = { className: 'User', id: 101, firstName: 'Alice', username: 'alice' };
      const botUser = { className: 'User', id: 202, firstName: 'HelperBot', bot: true };
      const basicGroup = { className: 'Chat', id: 303, title: 'Old Group' };
      const superGroup = { className: 'Channel', id: 404, title: 'Dev Supergroup', megagroup: true };
      const broadcastChan = { className: 'Channel', id: 505, title: 'News Feed', broadcast: true };

      assert.equal(selectReadHistoryMethod(dmUser), 'messages.readHistory');
      assert.equal(selectReadHistoryMethod(botUser), 'messages.readHistory');
      assert.equal(selectReadHistoryMethod(basicGroup), 'messages.readHistory');
      assert.equal(selectReadHistoryMethod(superGroup), 'channels.readHistory');
      assert.equal(selectReadHistoryMethod(broadcastChan), 'channels.readHistory');

      assert.equal(selectDeleteMessagesMethod(dmUser), 'messages.deleteMessages');
      assert.equal(selectDeleteMessagesMethod(basicGroup), 'messages.deleteMessages');
      assert.equal(selectDeleteMessagesMethod(superGroup), 'channels.deleteMessages');
      assert.equal(selectDeleteMessagesMethod(broadcastChan), 'channels.deleteMessages');

      const nowSec = 1_800_000_000;
      const d1 = normalizeDialogItem(
        {
          unreadCount: 4,
          entity: dmUser,
          dialog: { topMessage: 77, notifySettings: { muteUntil: nowSec + 3600 } },
          message: { id: 77, date: nowSec - 10, message: 'Hey there' },
        },
        nowSec
      );
      assert.ok(d1);
      assert.equal(d1.type, 'dm');
      assert.equal(d1.peerKind, 'user_or_chat');
      assert.equal(d1.muted, true);
      assert.equal(d1.unreadCount, 4);

      const d2 = normalizeDialogItem(
        {
          unreadCount: 2,
          isChannel: true,
          isGroup: true,
          entity: superGroup,
          dialog: { topMessage: 88, notifySettings: { muteUntil: 0 } },
          message: { id: 88, date: nowSec - 5, message: 'Pinned notice' },
        },
        nowSec
      );
      assert.ok(d2);
      assert.equal(d2.type, 'group');
      assert.equal(d2.peerKind, 'channel');
      assert.equal(d2.muted, false);

      console.log('PEERS_OK');
      `
    );
    assert.equal(out, 'PEERS_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Clean filter matching (out===true, MessageService, deleted accounts) and group pruning', () => {
  const tmpDir = createTempDir('mirrorgram-qol2-clean-');
  try {
    const out = runIsolatedScript(
      tmpDir,
      `
      import assert from 'node:assert/strict';
      import {
        matchesMyMessageCleanFilter,
        isServiceActionMessage,
        isDeletedAccountDialog,
      } from './src/core/qol.ts';
      import { db, initializeCoreStorage } from './src/core/db.ts';

      await initializeCoreStorage();

      const selfId = '999';
      const cutoff = new Date('2026-06-01T00:00:00Z').getTime();
      const oldSec = Math.floor(new Date('2026-05-15T12:00:00Z').getTime() / 1000);
      const newSec = Math.floor(new Date('2026-06-15T12:00:00Z').getTime() / 1000);

      const myOldMatch = { id: 1, className: 'Message', out: true, date: oldSec, message: 'temp draft note' };
      const myOldNonMatch = { id: 2, className: 'Message', out: true, date: oldSec, message: 'keep forever' };
      const myNewMsg = { id: 3, className: 'Message', senderId: 999, date: newSec, message: 'temp recent' };
      const otherMsg = { id: 4, className: 'Message', out: false, senderId: 123, date: oldSec, message: 'temp from alice' };
      const serviceMsg = { id: 5, className: 'MessageService', out: true, date: oldSec, action: { className: 'MessageActionPinMessage' } };

      const regex = /temp|draft/i;
      assert.equal(matchesMyMessageCleanFilter(myOldMatch, selfId, { beforeMs: cutoff, matchRegex: regex }), true);
      assert.equal(matchesMyMessageCleanFilter(myOldNonMatch, selfId, { beforeMs: cutoff, matchRegex: regex }), false);
      assert.equal(matchesMyMessageCleanFilter(myNewMsg, selfId, { beforeMs: cutoff, matchRegex: regex }), false);
      assert.equal(matchesMyMessageCleanFilter(otherMsg, selfId, { beforeMs: cutoff, matchRegex: regex }), false);
      assert.equal(matchesMyMessageCleanFilter(serviceMsg, selfId, { beforeMs: cutoff }), false);

      assert.equal(isServiceActionMessage(serviceMsg), true);
      assert.equal(isServiceActionMessage(myOldMatch), false);

      assert.equal(isDeletedAccountDialog({ entity: { className: 'User', id: 700, deleted: true } }), true);
      assert.equal(isDeletedAccountDialog({ entity: { className: 'User', id: 701, deleted: false } }), false);

      // Verify --remove-from-groups SQLite helper removes dead IDs across multiple groups cleanly
      const g1 = db.createContactGroup('G1');
      const g2 = db.createContactGroup('G2');
      db.upsertContactGroupMembers(g1.id, [
        { user_id: '700', first_name: 'Ghost' },
        { user_id: '701', first_name: 'Alive' },
      ]);
      db.upsertContactGroupMembers(g2.id, [
        { user_id: '700', first_name: 'Ghost' },
      ]);
      const pruned = db.removeUsersFromAllContactGroups(['700']);
      assert.equal(pruned.removed_rows, 2);
      assert.equal(pruned.affected_groups, 2);
      assert.deepEqual(db.listContactGroupMembers(g1.id).map((m) => m.user_id), ['701']);
      assert.deepEqual(db.listContactGroupMembers(g2.id), []);

      console.log('CLEAN_OK');
      `
    );
    assert.equal(out, 'CLEAN_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Away cooldown SQLite persistence, repeat suppression, expiry re-trigger, and bot/777000/group guards', () => {
  const tmpDir = createTempDir('mirrorgram-qol2-away-');
  try {
    const out = runIsolatedScript(
      tmpDir,
      `
      import assert from 'node:assert/strict';
      import { db, initializeCoreStorage } from './src/core/db.ts';
      import { buildAwayExcludeSet, evaluateAwayIncomingEvent } from './src/core/qol.ts';

      await initializeCoreStorage();

      const t0 = new Date('2026-12-16T10:00:00Z').getTime();
      const alice = { id: 1001, className: 'User', firstName: 'Alice', username: 'alice_tg', contact: true, mutualContact: false };
      const bob = { id: 1002, className: 'User', firstName: 'Bob', username: 'bob_tg', contact: false, mutualContact: false };
      const excludeSet = buildAwayExcludeSet(['@vip_boss', '5555']);

      // 1. Guards reject outgoing, groups/channels, bots, deleted, self, 777000, excluded, non-contacts
      assert.equal(evaluateAwayIncomingEvent({ isPrivate: true, out: true, sender: alice, cooldownHours: 12 }).reason, 'outgoing_message');
      assert.equal(evaluateAwayIncomingEvent({ isPrivate: false, isGroup: true, out: false, sender: alice, cooldownHours: 12 }).reason, 'non_private_chat');
      assert.equal(evaluateAwayIncomingEvent({ isPrivate: false, isChannel: true, out: false, sender: alice, cooldownHours: 12 }).reason, 'non_private_chat');
      assert.equal(evaluateAwayIncomingEvent({ isPrivate: true, sender: { ...alice, bot: true }, cooldownHours: 12 }).reason, 'bot_account');
      assert.equal(evaluateAwayIncomingEvent({ isPrivate: true, sender: { ...alice, deleted: true }, cooldownHours: 12 }).reason, 'deleted_account');
      assert.equal(evaluateAwayIncomingEvent({ isPrivate: true, sender: { ...alice, self: true }, cooldownHours: 12 }).reason, 'self_message');
      assert.equal(evaluateAwayIncomingEvent({ isPrivate: true, sender: { id: 777000, className: 'User', firstName: 'Telegram' }, cooldownHours: 12 }).reason, 'telegram_service_account');
      assert.equal(evaluateAwayIncomingEvent({ isPrivate: true, sender: { id: 900, className: 'User', username: 'vip_boss' }, excludeSet, cooldownHours: 12 }).reason, 'excluded_user');
      assert.equal(evaluateAwayIncomingEvent({ isPrivate: true, sender: bob, contactsOnly: true, cooldownHours: 12 }).reason, 'non_contact');
      assert.equal(evaluateAwayIncomingEvent({ isPrivate: true, sender: alice, mutualOnly: true, cooldownHours: 12 }).reason, 'non_mutual_contact');

      // 2. First incoming DM from Alice passes and persists to away_cooldowns + away_log
      const firstDecision = evaluateAwayIncomingEvent({
        isPrivate: true,
        sender: alice,
        contactsOnly: true,
        cooldownHours: 12,
        existingCooldown: db.getAwayCooldown('1001'),
        nowMs: t0,
      });
      assert.equal(firstDecision.shouldReply, true);
      const rec1 = db.recordAwayReply({
        user_id: '1001',
        display_name: 'Alice (@alice_tg)',
        incoming_preview: 'Are you available?',
        replied_at: new Date(t0).toISOString(),
      });
      assert.equal(rec1.cooldown.reply_count, 1);

      // 3. Repeat DM 2 hours later is suppressed by 12h cooldown window
      const withinDecision = evaluateAwayIncomingEvent({
        isPrivate: true,
        sender: alice,
        cooldownHours: 12,
        existingCooldown: db.getAwayCooldown('1001'),
        nowMs: t0 + 2 * 3600_000,
      });
      assert.equal(withinDecision.shouldReply, false);
      assert.equal(withinDecision.reason, 'within_cooldown');

      // 4. Repeat DM 12h + 1s later re-triggers cleanly and increments reply_count
      const expiredDecision = evaluateAwayIncomingEvent({
        isPrivate: true,
        sender: alice,
        cooldownHours: 12,
        existingCooldown: db.getAwayCooldown('1001'),
        nowMs: t0 + 12 * 3600_000 + 1000,
      });
      assert.equal(expiredDecision.shouldReply, true);
      const rec2 = db.recordAwayReply({
        user_id: '1001',
        display_name: 'Alice (@alice_tg)',
        incoming_preview: 'Checking again',
        replied_at: new Date(t0 + 12 * 3600_000 + 1000).toISOString(),
      });
      assert.equal(rec2.cooldown.reply_count, 2);
      assert.equal(db.listAwayLogs(10).length, 2);

      console.log('AWAY_OK');
      `
    );
    assert.equal(out, 'AWAY_OK');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('CLI registration, --dry-run non-mutation, and --json formatting work across QoL Drop 2 commands', () => {
  const tmpDir = createTempDir('mirrorgram-qol2-cli-');
  const env = { ...process.env, TELEGRAM_STUDIO_DATA_DIR: tmpDir };

  try {
    // 1. Seed a saved contact group so schedule add -t <group> --dry-run --json can run offline
    runIsolatedScript(
      tmpDir,
      `
      import { db, initializeCoreStorage } from './src/core/db.ts';
      await initializeCoreStorage();
      const g = db.createContactGroup('LaunchVIP');
      db.upsertContactGroupMembers(g.id, [
        { user_id: '1001', username: 'alice', first_name: 'Alice', is_mutual: true },
        { user_id: '1002', username: 'bob', first_name: 'Bob', is_mutual: false },
      ]);
      `
    );

    // 2. Help outputs exist for all new domains + top-level note shortcut
    for (const domainArgs of [
      ['inbox', '--help'],
      ['clean', '--help'],
      ['schedule', '--help'],
      ['note', '--help'],
      ['away', '--help'],
    ]) {
      const h = runCliSubprocess(domainArgs, { env });
      assert.equal(h.status, 0, `${domainArgs.join(' ')} failed: ${h.stderr}`);
    }

    // 3. schedule add -t <group> --dry-run --json
    const schedGroup = runCliSubprocess(
      [
        'schedule',
        'add',
        '-t',
        'LaunchVIP',
        '--at',
        '+2h',
        '-m',
        '{Hi|Hello} {first_name}, launch scheduled!',
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(schedGroup.status, 0, schedGroup.stderr);
    const schedJson = JSON.parse(schedGroup.stdout);
    assert.equal(schedJson.ok, true);
    assert.equal(schedJson.dry_run, true);
    assert.equal(schedJson.mode, 'group_schedule');
    assert.equal(schedJson.recipient_count, 2);
    assert.match(schedJson.sample_message, /Alice, launch scheduled!/);

    // 4. schedule remove --dry-run --json
    const schedRemove = runCliSubprocess(
      ['schedule', 'remove', '-t', 'me', '--id', '10,11', '--dry-run', '--json'],
      { env }
    );
    assert.equal(schedRemove.status, 0, schedRemove.stderr);
    const remJson = JSON.parse(schedRemove.stdout);
    assert.equal(remJson.ok, true);
    assert.equal(remJson.dry_run, true);
    assert.deepEqual(remJson.ids, [10, 11]);

    // 5. top-level `mirrorgram note` dry-run + stdin piping
    const noteRes = runCliSubprocess(
      ['note', '--dry-run', '--json'],
      { env, input: 'Quick note from stdin\n' }
    );
    assert.equal(noteRes.status, 0, noteRes.stderr);
    const noteJson = JSON.parse(noteRes.stdout);
    assert.equal(noteJson.ok, true);
    assert.equal(noteJson.dry_run, true);
    assert.equal(noteJson.target, 'me');
    assert.equal(noteJson.message, 'Quick note from stdin');

    // 6. `mirrorgram away start` and `mirrorgram away` --dry-run --json
    const awayRes = runCliSubprocess(
      [
        'away',
        'start',
        '-m',
        'Hey {first_name}, away for 4h!',
        '--cooldown',
        '6',
        '--until',
        '4h',
        '--contacts-only',
        '--exclude',
        '@boss',
        '--dry-run',
        '--json',
      ],
      { env }
    );
    assert.equal(awayRes.status, 0, awayRes.stderr);
    const awayJson = JSON.parse(awayRes.stdout);
    assert.equal(awayJson.ok, true);
    assert.equal(awayJson.dry_run, true);
    assert.equal(awayJson.daemon, 'away');
    assert.equal(awayJson.cooldown_hours, 6);
    assert.equal(awayJson.contacts_only, true);
    assert.equal(awayJson.sample_reply, 'Hey Alice, away for 4h!');

    // Verify away_cooldowns / away_log remained completely empty after --dry-run
    const awayCounts = runIsolatedScript(
      tmpDir,
      `
      import { db, initializeCoreStorage } from './src/core/db.ts';
      await initializeCoreStorage();
      console.log(JSON.stringify({
        cooldowns: db.listAwayCooldowns().length,
        logs: db.listAwayLogs().length,
      }));
      `
    );
    assert.deepEqual(JSON.parse(awayCounts), { cooldowns: 0, logs: 0 });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
