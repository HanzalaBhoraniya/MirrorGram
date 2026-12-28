import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Api, type TelegramClient } from 'telegram';
import { relaySpecificMessages } from '../server/backupEngine.ts';
import {
  buildAiFailureRecoveryOptions,
  buildErrorRecoveryOptions,
  formatExecutedPlanOutputs,
} from '../src/commands/agent/do.ts';
import { getActionByName } from '../src/core/action_registry.ts';
import { classifyExecutionError } from '../src/core/agent_loop.ts';
import { db } from '../src/core/db.ts';
import { toBigIntArg } from '../server/telegramClient.ts';
import {
  findCourseBoundaryInPeer,
  forwardMessagesBetweenPeers,
  resolvePeerRecord,
} from '../src/core/tg_primitives.ts';

function makeMockChannel(id: bigint, title: string, noforwards: boolean) {
  return new Api.Channel({
    id: toBigIntArg(id),
    title,
    accessHash: toBigIntArg(123456789n),
    photo: new Api.ChatPhotoEmpty(),
    date: Math.floor(Date.now() / 1000),
    noforwards,
    broadcast: true,
  });
}

function makeMockClient(opts: {
  sourceChannel: Api.Channel;
  destChannel: Api.Channel;
  messages?: Api.Message[];
  onInvoke?: (req: unknown) => Promise<unknown>;
}): TelegramClient {
  const srcEntity = opts.sourceChannel;
  const dstEntity = opts.destChannel;
  const mock = {
    connected: true,
    connect: async () => {},
    getEntity: async (query: unknown) => {
      const q = String(query);
      if (q.includes('Demo Course Vault') || q.includes('200001')) return srcEntity;
      if (q.includes('My Clean Backup') || q.includes('200002')) return dstEntity;
      throw new Error(`Unknown entity: ${q}`);
    },
    iterDialogs: async function* () {
      yield { id: srcEntity.id, title: srcEntity.title, entity: srcEntity };
      yield { id: dstEntity.id, title: dstEntity.title, entity: dstEntity };
    },
    getDialogs: async () => [
      { id: srcEntity.id, title: srcEntity.title, entity: srcEntity },
      { id: dstEntity.id, title: dstEntity.title, entity: dstEntity },
    ],
    getInputEntity: async (e: unknown) => e,
    getMessages: async (_peer: unknown, params: { ids?: number[] }) => {
      const all = opts.messages || [];
      if (Array.isArray(params?.ids)) {
        return params.ids.map((id) => all.find((m) => m.id === id) || null).filter(Boolean);
      }
      return all;
    },
    invoke: async (req: unknown) => {
      if (opts.onInvoke) return opts.onInvoke(req);
      return {};
    },
  };
  return mock as unknown as TelegramClient;
}

function patchSingleAccount<T>(mockClient: TelegramClient, fn: (pool: Map<string, TelegramClient>) => Promise<T>): Promise<T> {
  const origListAccounts = db.listAccountsRaw.bind(db);
  const origGetChannel = db.getChannel.bind(db);
  const origListChannels = db.listChannelsRaw.bind(db);
  const origAddChannel = db.addChannel.bind(db);
  const origSetNoForwards = db.setChannelNoForwards.bind(db);

  (db as unknown as { listAccountsRaw: typeof db.listAccountsRaw }).listAccountsRaw = () => [
    {
      phone: '+15550000004',
      api_id: 1,
      api_hash: 'hash',
      session_string: 'sess',
      username: 'acct4',
      first_name: 'Account 4',
      session_name: 'Account 4',
      account_status: 'active',
      status_detail: null,
      last_checked_at: null,
      premium: 0,
      created_at: 0,
      updated_at: 0,
      telegram_user_id: '4444',
    },
  ];
  (db as unknown as { getChannel: typeof db.getChannel }).getChannel = () => null;
  (db as unknown as { listChannelsRaw: typeof db.listChannelsRaw }).listChannelsRaw = () => [];
  (db as unknown as { addChannel: typeof db.addChannel }).addChannel = () => {};
  (db as unknown as { setChannelNoForwards: typeof db.setChannelNoForwards }).setChannelNoForwards = () => {};

  const pool = new Map<string, TelegramClient>();
  pool.set('+15550000004', mockClient);

  return fn(pool).finally(() => {
    (db as unknown as { listAccountsRaw: typeof db.listAccountsRaw }).listAccountsRaw = origListAccounts;
    (db as unknown as { getChannel: typeof db.getChannel }).getChannel = origGetChannel;
    (db as unknown as { listChannelsRaw: typeof db.listChannelsRaw }).listChannelsRaw = origListChannels;
    (db as unknown as { addChannel: typeof db.addChannel }).addChannel = origAddChannel;
    (db as unknown as { setChannelNoForwards: typeof db.setChannelNoForwards }).setChannelNoForwards = origSetNoForwards;
  });
}

test('msg.forward auto-falls back ONCE on CHAT_FORWARDS_RESTRICTED for [2,3,4,5,6,7]', async () => {
  const src = makeMockChannel(200001n, 'Demo Course Vault', false);
  const dst = makeMockChannel(200002n, 'My Clean Backup', false);

  let forwardInvokeCount = 0;
  let relayInvokeCount = 0;
  const statuses: string[] = [];

  const mockClient = makeMockClient({
    sourceChannel: src,
    destChannel: dst,
    onInvoke: async (req) => {
      if (req instanceof Api.messages.ForwardMessages) {
        forwardInvokeCount++;
        const err = new Error('400: CHAT_FORWARDS_RESTRICTED (caused by messages.ForwardMessages)');
        (err as { errorMessage?: string }).errorMessage = 'CHAT_FORWARDS_RESTRICTED';
        throw err;
      }
      return {};
    },
  });

  await patchSingleAccount(mockClient, async (pool) => {
    const res = await forwardMessagesBetweenPeers(
      { from: 'Demo Course Vault', to: 'My Clean Backup', ids: [2, 3, 4, 5, 6, 7], account: '+15550000004' },
      pool,
      false,
      {
        onStatus: (m) => statuses.push(m),
        relayMessagesFn: async (opts) => {
          relayInvokeCount++;
          assert.deepEqual(opts.ids, [2, 3, 4, 5, 6, 7]);
          return {
            relayedCount: 6,
            failedCount: 0,
            skippedCount: 0,
            relayedIds: [2, 3, 4, 5, 6, 7],
            failedIds: [],
            destMessageIds: [101, 102, 103, 104, 105, 106],
            tempFilesCleaned: 6,
          };
        },
      }
    );

    assert.equal(forwardInvokeCount, 1, 'ForwardMessages must NOT be retried 3x');
    assert.equal(relayInvokeCount, 1, 'Relay bridge must be invoked exactly once');
    assert.equal(res.ok, true);
    assert.equal(res.method, 'relay');
    assert.equal(res.relayReason, 'noforwards');
    assert.equal(res.relayedCount, 6);
    assert.equal(res.failedCount, 0);
    assert.equal(res.fromTitle, 'Demo Course Vault');
    assert.equal(res.toTitle, 'My Clean Backup');
    assert.ok(
      statuses.some((s) => /noforwards.*relay/i.test(s)),
      'Expected crisp status line announcing switch to relay'
    );
  });
});

test('relaySpecificMessages relays non-contiguous IDs [2,5,9], deletes temp files, and does NOT touch backup cursors', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-v1029-relay-'));
  const origSetCursor = db.setCursor.bind(db);
  let cursorTouched = false;
  (db as unknown as { setCursor: typeof db.setCursor }).setCursor = () => {
    cursorTouched = true;
  };

  try {
    const mkDocMsg = (id: number, caption: string) => {
      const m = new Api.Message({
        id,
        date: 1700000000 + id,
        message: caption,
        media: new Api.MessageMediaDocument({
          document: new Api.Document({
            id: toBigIntArg(BigInt(id)),
            accessHash: toBigIntArg(1n),
            fileReference: Buffer.from([]),
            date: 1700000000 + id,
            mimeType: 'video/mp4',
            size: toBigIntArg(1024n),
            dcId: 1,
            attributes: [
              new Api.DocumentAttributeFilename({ fileName: `lesson_${id}.mp4` }),
              new Api.DocumentAttributeVideo({ duration: 60, w: 1280, h: 720, supportsStreaming: true }),
            ],
          }),
        }),
        peerId: new Api.PeerChannel({ channelId: toBigIntArg(200001n) }),
      });
      return m;
    };

    const allMsgs = [
      mkDocMsg(2, 'Intro'),
      mkDocMsg(3, 'Skip me'),
      mkDocMsg(5, 'Scaling'),
      mkDocMsg(8, 'Skip me too'),
      mkDocMsg(9, 'Summary'),
    ];
    const downloadedIds: number[] = [];
    const uploadedFiles: Array<{ file: string; caption?: string; supportsStreaming?: boolean }> = [];

    const mockClient = {
      connected: true,
      connect: async () => {},
      getMessages: async (_peer: unknown, params: { ids: number[] }) =>
        params.ids.map((id) => allMsgs.find((m) => m.id === id) || null).filter(Boolean),
      downloadMedia: async (msg: Api.Message, opts: { outputFile: string }) => {
        downloadedIds.push(msg.id);
        assert.ok(opts.outputFile.endsWith('.part'), 'Should download into a .part temp file');
        fs.writeFileSync(opts.outputFile, Buffer.from(`bytes-for-${msg.id}`));
        return opts.outputFile;
      },
      sendFile: async (_peer: unknown, opts: { file: string; caption?: string; supportsStreaming?: boolean }) => {
        assert.ok(fs.existsSync(opts.file), 'Renamed upload temp file must exist during upload');
        assert.ok(opts.file.endsWith('.mp4'), 'Upload temp file should preserve original extension');
        uploadedFiles.push({
          file: opts.file,
          caption: opts.caption,
          supportsStreaming: opts.supportsStreaming,
        });
        return { id: 500 + uploadedFiles.length };
      },
    } as unknown as TelegramClient;

    const result = await relaySpecificMessages({
      sourceClient: mockClient,
      sourcePeer: 'src',
      destClient: mockClient,
      destPeer: 'dst',
      ids: [2, 5, 9],
      noRebrand: true,
      tempRoot,
    });

    assert.deepEqual(downloadedIds, [2, 5, 9]);
    assert.equal(result.relayedCount, 3);
    assert.equal(result.failedCount, 0);
    assert.deepEqual(result.relayedIds, [2, 5, 9]);
    assert.equal(uploadedFiles.every((u) => u.supportsStreaming === true), true);
    assert.equal(cursorTouched, false, 'Backup cursor must NEVER be modified by msg.forward relay');
    assert.equal(fs.readdirSync(tempRoot).length, 0, 'All temp relay directories/files must be cleaned up');
  } finally {
    (db as unknown as { setCursor: typeof db.setCursor }).setCursor = origSetCursor;
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('msg.forward preflight noforwards:true skips ForwardMessages completely (call count = 0)', async () => {
  const src = makeMockChannel(200001n, 'Demo Course Vault', true);
  const dst = makeMockChannel(200002n, 'My Clean Backup', false);

  let forwardInvokeCount = 0;
  let relayInvokeCount = 0;
  const mockClient = makeMockClient({
    sourceChannel: src,
    destChannel: dst,
    onInvoke: async (req) => {
      if (req instanceof Api.messages.ForwardMessages) {
        forwardInvokeCount++;
      }
      return {};
    },
  });

  await patchSingleAccount(mockClient, async (pool) => {
    const res = await forwardMessagesBetweenPeers(
      { from: 'Demo Course Vault', to: 'My Clean Backup', ids: [2, 3, 4], account: '+15550000004' },
      pool,
      false,
      {
        onStatus: () => {},
        relayMessagesFn: async (opts) => {
          relayInvokeCount++;
          return {
            relayedCount: opts.ids.length,
            failedCount: 0,
            skippedCount: 0,
            relayedIds: opts.ids,
            failedIds: [],
            destMessageIds: [11, 12, 13],
            tempFilesCleaned: opts.ids.length,
          };
        },
      }
    );

    assert.equal(forwardInvokeCount, 0, 'Preflight noforwards must skip messages.ForwardMessages completely');
    assert.equal(relayInvokeCount, 1);
    assert.equal(res.method, 'relay');
    assert.equal(res.relayReason, 'noforwards');
    assert.equal(res.relayedCount, 3);
  });
});

test('msg.forward --no-relay-fallback fails cleanly with CHAT_FORWARDS_RESTRICTED without invoking relay', async () => {
  const src = makeMockChannel(200001n, 'Demo Course Vault', true);
  const dst = makeMockChannel(200002n, 'My Clean Backup', false);
  let relayCalled = false;

  const mockClient = makeMockClient({
    sourceChannel: src,
    destChannel: dst,
    onInvoke: async (req) => {
      if (req instanceof Api.messages.ForwardMessages) {
        const err = new Error('400: CHAT_FORWARDS_RESTRICTED');
        (err as { errorMessage?: string }).errorMessage = 'CHAT_FORWARDS_RESTRICTED';
        throw err;
      }
      return {};
    },
  });

  await patchSingleAccount(mockClient, async (pool) => {
    await assert.rejects(
      () =>
        forwardMessagesBetweenPeers(
          {
            from: 'Demo Course Vault',
            to: 'My Clean Backup',
            ids: [2, 3],
            relay_fallback: false,
            account: '+15550000004',
          },
          pool,
          false,
          {
            onStatus: () => {},
            relayMessagesFn: async () => {
              relayCalled = true;
              throw new Error('Should not be called');
            },
          }
        ),
      /CHAT_FORWARDS_RESTRICTED/
    );
    assert.equal(relayCalled, false);
  });
});

test('msg.forward --dry-run reports relay plan without downloading or uploading', async () => {
  const src = makeMockChannel(200001n, 'Demo Course Vault', true);
  const dst = makeMockChannel(200002n, 'My Clean Backup', false);
  let forwardCalled = false;
  let relayCalled = false;

  const mockClient = makeMockClient({
    sourceChannel: src,
    destChannel: dst,
    onInvoke: async () => {
      forwardCalled = true;
      return {};
    },
  });

  await patchSingleAccount(mockClient, async (pool) => {
    const res = await forwardMessagesBetweenPeers(
      { from: 'Demo Course Vault', to: 'My Clean Backup', ids: [2, 3, 4, 5, 6, 7], account: '+15550000004' },
      pool,
      true,
      {
        relayMessagesFn: async () => {
          relayCalled = true;
          throw new Error('Should not run on dry-run');
        },
      }
    );

    assert.equal(res.dry_run, true);
    assert.equal(res.method, 'relay');
    assert.equal(res.relayReason, 'noforwards');
    assert.match(res.message || '', /6 messages would be relayed via download & re-upload \(noforwards\)/i);
    assert.equal(forwardCalled, false);
    assert.equal(relayCalled, false);
  });
});

test('error boundary NEVER renders "Change model" on deterministic Telegram errors', () => {
  const cases = [
    '400: CHAT_FORWARDS_RESTRICTED (caused by messages.ForwardMessages)',
    '403: CHAT_WRITE_FORBIDDEN (caused by messages.SendMessage)',
    '400: CHANNEL_PRIVATE (caused by channels.GetMessages)',
    '403: USER_PRIVACY_RESTRICTED',
    '400: MESSAGE_ID_INVALID',
  ];

  for (const reason of cases) {
    const menu = buildErrorRecoveryOptions({ status: 'error', reason }, { modelMode: 'manual' });
    assert.equal(
      menu.options.some((o) => /change model/i.test(o)),
      false,
      `Must NOT show Change model for ${reason}`
    );
    assert.equal(menu.ids.includes('change_model'), false);
    assert.equal(menu.ids.includes('switch_auto'), false);

    const fallbackMenu = buildAiFailureRecoveryOptions({ modelMode: 'manual', reason });
    assert.equal(
      fallbackMenu.some((o) => /pick model|auto mode|refresh model/i.test(o.label)),
      false,
      `Fallback menu must NOT show model options for ${reason}`
    );
  }

  const restricted = buildErrorRecoveryOptions(
    { status: 'error', reason: '400: CHAT_FORWARDS_RESTRICTED' },
    { modelMode: 'manual' }
  );
  assert.deepEqual(restricted.ids, ['relay_retry', 'download_local', 'cancel']);
  assert.equal(classifyExecutionError('400: CHAT_FORWARDS_RESTRICTED').kind, 'telegram_restricted_forward');

  const aiErr = buildErrorRecoveryOptions(
    { status: 'error', reason: 'Gemini HTTP 503 Service Unavailable' },
    { modelMode: 'manual' }
  );
  assert.equal(aiErr.ids.includes('change_model'), true, 'AI errors must still offer Change model');
});

test('chat.resolve and msg.find_boundary surface noforwards:true and completion summary uses human titles', async () => {
  const src = makeMockChannel(200001n, 'Demo Course Vault', true);
  const dst = makeMockChannel(200002n, 'My Clean Backup', false);
  const msgs = [
    new Api.Message({ id: 2, date: 1700000002, message: 'System Design Course', peerId: new Api.PeerChannel({ channelId: toBigIntArg(200001n) }) }),
    new Api.Message({ id: 3, date: 1700000003, message: '01 Intro', peerId: new Api.PeerChannel({ channelId: toBigIntArg(200001n) }) }),
    new Api.Message({ id: 7, date: 1700000007, message: 'DONE', peerId: new Api.PeerChannel({ channelId: toBigIntArg(200001n) }) }),
  ];

  const mockClient = makeMockClient({
    sourceChannel: src,
    destChannel: dst,
    messages: msgs,
  });

  await patchSingleAccount(mockClient, async (pool) => {
    const resolved = await resolvePeerRecord('Demo Course Vault', pool, { account: '+15550000004' });
    assert.equal(resolved.noforwards, true);

    const boundary = await findCourseBoundaryInPeer(
      { peer: 'Demo Course Vault', fromId: 2, account: '+15550000004' },
      pool
    );
    assert.equal(boundary.noforwards, true);
  });

  const action = getActionByName('msg.forward');
  assert.ok(action);
  const cmd = action.buildCommand({
    from: 'Demo Course Vault',
    to: 'My Clean Backup',
    ids: [2, 3, 4],
    relay_fallback: false,
    no_rebrand: true,
  });
  assert.match(cmd, /--no-relay-fallback/);
  assert.match(cmd, /--no-rebrand/);

  const summary = formatExecutedPlanOutputs(
    { summary: 'Relay System Design course', steps: [{ tool: 'msg.forward', params: { from: '-100200001', to: '-100200002', ids: [2, 3, 4, 5, 6, 7] } }] },
    {
      1: {
        from: '-100200001',
        fromTitle: 'Demo Course Vault',
        to: '-100200002',
        toTitle: 'My Clean Backup',
        ids: [2, 3, 4, 5, 6, 7],
        method: 'relay',
        relayedCount: 6,
        failedCount: 0,
      },
    }
  );
  assert.ok(summary);
  assert.match(summary, /Demo Course Vault → My Clean Backup/);
  assert.match(summary, /#2–#7/);
  assert.match(summary, /protected-content relay/);
  assert.match(summary, /Saved: 6, Failed: 0/);
});
