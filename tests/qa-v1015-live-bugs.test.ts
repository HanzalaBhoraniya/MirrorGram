import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Api, helpers } from 'telegram';
import {
  isChannelInvalidError,
  resolveChannelForAccount,
} from '../server/telegramClient.ts';
import { db as serverDb } from '../server/db.ts';
import { downloadFileSwarm, type SwarmAccountSource } from '../src/core/swarm_downloader.ts';

test('Bug 1: watch start filters NewMessage by raw channel ID and catches per-event errors', () => {
  const src = fs.readFileSync(path.resolve('src/commands/watch/start.ts'), 'utf8');
  assert.doesNotMatch(src, /new NewMessage\(\{\s*chats:\s*\[reader\.peer\]/);
  assert.match(src, /new NewMessage\(\{\s*\}\)/);
  assert.match(src, /String\(msg\.peerId\.channelId\)\s*!==\s*targetRawChannelId/);
  assert.match(src, /Watch event handler error:/);
});

test('Bug 2a: isChannelInvalidError matches CHANNEL_INVALID accurately', () => {
  assert.equal(
    isChannelInvalidError(new Error('400: CHANNEL_INVALID (caused by messages.SendMessage)')),
    true
  );
  assert.equal(
    isChannelInvalidError({ errorMessage: 'CHANNEL_INVALID' }),
    true
  );
  assert.equal(
    isChannelInvalidError(new Error('400: MESSAGE_ID_INVALID')),
    false
  );
  assert.equal(isChannelInvalidError(new Error('FLOOD_WAIT_10')), false);
});

test('Bug 2a: resolveChannelForAccount rejects stale cached access_hash via live GetChannels and re-resolves from dialogs', async () => {
  const markedId = -1009998887771;
  const rawChannelId = BigInt('9998887771');
  const staleHash = BigInt('1111111111');
  const realHash = BigInt('2222222222');
  const testPhone = '+15550009988';

  const origGetAccess = serverDb.getChannelAccess.bind(serverDb);
  const origSaveAccess = serverDb.saveChannelAccess.bind(serverDb);
  let savedHash = '';

  (serverDb as unknown as { getChannelAccess: typeof serverDb.getChannelAccess }).getChannelAccess = () => ({
    account_phone: testPhone,
    channel_id: markedId,
    channel_type: 'destination',
    access_hash_str: staleHash.toString(),
    title: 'Test Dest',
    username: null,
    can_read: 1,
    can_post: 1,
    is_admin: 1,
    is_owner: 0,
    access_state: 'verified',
    permission_detail: {},
    updated_at: 0,
  } as unknown as ReturnType<typeof serverDb.getChannelAccess>);

  (serverDb as unknown as { saveChannelAccess: typeof serverDb.saveChannelAccess }).saveChannelAccess = (rec) => {
    savedHash = String(rec.access_hash || '');
  };

  try {
    const channelFromDialog = new Api.Channel({
      id: helpers.returnBigInt(rawChannelId.toString()),
      title: 'Test Dest',
      photo: new Api.ChatPhotoEmpty(),
      date: 1700000000,
      accessHash: helpers.returnBigInt(realHash.toString()),
    });

    const mockClient = {
      invoke: async () => {
        throw new Error('400: CHANNEL_INVALID (caused by channels.GetChannels)');
      },
      getInputEntity: async () => {
        throw new Error('Cannot find entity');
      },
      getDialogs: async () => [{ entity: channelFromDialog }],
    };

    const resolved = await resolveChannelForAccount(
      mockClient as unknown as Parameters<typeof resolveChannelForAccount>[0],
      {
        phone: testPhone,
        display_name: 'Co-Admin',
        api_id: 1,
        api_hash: 'h',
        session_string: 's',
      } as unknown as Parameters<typeof resolveChannelForAccount>[1],
      {
        channel_id: markedId,
        channel_type: 'destination',
        title: 'Test Dest',
        username: null,
      }
    );

    assert.equal(resolved.peer.accessHash.toString(), realHash.toString());
    assert.equal(savedHash, realHash.toString());
  } finally {
    (serverDb as unknown as { getChannelAccess: typeof serverDb.getChannelAccess }).getChannelAccess = origGetAccess;
    (serverDb as unknown as { saveChannelAccess: typeof serverDb.saveChannelAccess }).saveChannelAccess = origSaveAccess;
  }
});

test('Bug 2b/2c/2d: catalogEngine, backupEngine, and backup run follow per-account resolution, failover, audit hint, and single JSON error exit', () => {
  const catalogSrc = fs.readFileSync(path.resolve('server/catalogEngine.ts'), 'utf8');
  assert.doesNotMatch(catalogSrc, /altClient\.getInputEntity\(channelEntity\)/);
  assert.match(catalogSrc, /resolveChannelForAccount\(\s*altClient,\s*alt,/);

  const backupSrc = fs.readFileSync(path.resolve('server/backupEngine.ts'), 'utf8');
  assert.doesNotMatch(backupSrc, /Channels & Tools/);
  assert.match(backupSrc, /mirrorgram backup audit/);
  assert.match(backupSrc, /handleChannelInvalidRoute/);
  assert.match(backupSrc, /Failing over to standby uploader/);

  const backupRunSrc = fs.readFileSync(path.resolve('src/commands/backup/run.ts'), 'utf8');
  assert.match(backupRunSrc, /alreadyEmittedJson:\s*true/);
});

test('Bug 2e: downloadFileSwarm reports only accounts that actually completed >= 1 block in activeAccountsUsed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-swarm-used-'));
  try {
    const destPath = path.join(tmpDir, 'file.bin');
    const chunkSize = 4096;
    const totalBytes = chunkSize * 2;

    const workingSource: SwarmAccountSource = {
      id: '+111',
      label: 'Account Working',
      fetchChunk: async (_offset, limit) => Buffer.alloc(Math.min(limit, chunkSize), 0x42),
    };
    const failingSource: SwarmAccountSource = {
      id: '+222',
      label: 'Account Failing',
      fetchChunk: async () => {
        throw new Error('400: CHANNEL_INVALID');
      },
    };

    const result = await downloadFileSwarm({
      totalBytes,
      destPath,
      chunkSize,
      threads: 2,
      sources: [workingSource, failingSource],
      floodPadSeconds: 0,
    });

    assert.deepEqual(result.activeAccountsUsed, ['Account Working']);
    assert.equal(result.accountBlockCounts['+111'], 2);
    assert.equal(result.accountBlockCounts['+222'], 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Bug 3: catalog PDF loads font bytes via fs.readFileSync and falls back cleanly to Helvetica', () => {
  const catalogSrc = fs.readFileSync(path.resolve('server/catalogEngine.ts'), 'utf8');
  assert.match(catalogSrc, /const fontBytes = fs\.readFileSync\(unicodeFont\)/);
  assert.match(catalogSrc, /doc\.registerFont\('StudioUnicode', fontBytes\)/);
  assert.match(catalogSrc, /let regularFont = 'Helvetica'/);
  assert.match(catalogSrc, /let boldFont = 'Helvetica-Bold'/);
});

test('Bug 4: away start --json emits NDJSON ready/replied/error/flood_wait/stopped events to stdout', () => {
  const awaySrc = fs.readFileSync(path.resolve('src/commands/away/start.ts'), 'utf8');
  assert.doesNotMatch(awaySrc, /event:\s*'away_replied'/);
  assert.match(awaySrc, /process\.stdout\.write\(\s*`\$\{JSON\.stringify\(\{\s*event:\s*'ready'/);
  assert.match(awaySrc, /process\.stdout\.write\(\s*`\$\{JSON\.stringify\(\{\s*event:\s*'replied'/);
  assert.match(awaySrc, /process\.stdout\.write\(\s*`\$\{JSON\.stringify\(\{\s*event:\s*'flood_wait'/);
  assert.match(awaySrc, /process\.stdout\.write\(\s*`\$\{JSON\.stringify\(\{\s*event:\s*'error'/);
  assert.match(awaySrc, /emitJson\(\{\s*event:\s*'stopped'/);
});

test('Bug 5: GramJS RequestIter negative sleep is clamped to 0 ms', async () => {
  const origSetTimeout = globalThis.setTimeout;
  const seenDelays: unknown[] = [];
  globalThis.setTimeout = ((fn: (...args: unknown[]) => void, ms?: number, ...rest: unknown[]) => {
    seenDelays.push(ms);
    return origSetTimeout(fn, ms, ...rest);
  }) as typeof setTimeout;

  try {
    const req = createRequire(import.meta.url);
    const { RequestIter } = req('telegram/requestIter.js') as {
      RequestIter: new (
        client: object,
        limit: number,
        params?: { waitTime?: number },
        args?: object
      ) => {
        buffer: unknown[];
        _loadNextChunk(): Promise<boolean>;
        [Symbol.asyncIterator](): AsyncIterator<unknown>;
      };
    };

    class TestIter extends RequestIter {
      private doneOnce = false;
      async _loadNextChunk(): Promise<boolean> {
        if (this.doneOnce) return false;
        this.doneOnce = true;
        this.buffer.push(1);
        return true;
      }
    }

    const items: unknown[] = [];
    for await (const item of new TestIter({}, 1, { waitTime: 1 }, {})) {
      items.push(item);
    }
    assert.deepEqual(items, [1]);
    assert.ok(seenDelays.length >= 1, 'Expected RequestIter to invoke sleep/setTimeout');
    for (const d of seenDelays) {
      assert.equal(typeof d, 'number');
      assert.ok((d as number) >= 0, `Expected non-negative timeout delay, got ${String(d)}`);
    }
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test('Bug 6: msg delete enforces --yes or --dry-run confirmation in non-interactive mode', () => {
  const msgSrc = fs.readFileSync(path.resolve('src/commands/msg/index.ts'), 'utf8');
  assert.match(msgSrc, /else if \(!globalOpts\.yes\)/);
  assert.match(msgSrc, /Deleting \$\{preview\.ids\.length\} message\(s\) requires confirmation/);
  assert.match(msgSrc, /Re-run with \\`--yes\\` or \\`--dry-run\\`/);
});
