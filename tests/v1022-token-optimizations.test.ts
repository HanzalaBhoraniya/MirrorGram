import assert from 'node:assert/strict';
import test from 'node:test';
import { redactText } from '../server/paths.ts';
import { forceDisconnectTelegramClient } from '../server/telegramClient.ts';
import { filterUnreadDialogs } from '../src/commands/inbox/unread.ts';
import { getActionByName } from '../src/core/action_registry.ts';
import { compactToolResultForLlm } from '../src/core/agent_loop.ts';
import {
  buildStage2SystemPrompt,
  detectLocalGreetingOrHelp,
  detectLocalReadOnlyOneLiner,
} from '../src/core/agent_router.ts';
import { matchDirectAppControlIntent } from '../src/core/app_controls.ts';
import {
  aggregateMessagesSummary,
  findSequenceBoundary,
} from '../src/core/tg_primitives.ts';
import type { TelegramClient } from 'telegram';

function makeMockVideoMsg(id: number, filename: string, sizeBytes: number, epochSec: number) {
  return {
    id,
    date: epochSec,
    message: filename,
    media: {
      className: 'MessageMediaDocument',
      document: {
        size: sizeBytes,
        mimeType: 'video/mp4',
        attributes: [{ className: 'DocumentAttributeFilename', fileName: filename }],
      },
    },
  };
}

function makeMockDoneSticker(id: number, epochSec: number, alt = 'DONE') {
  return {
    id,
    date: epochSec,
    message: '',
    media: {
      className: 'MessageMediaDocument',
      document: {
        size: 12000,
        mimeType: 'image/webp',
        attributes: [
          {
            className: 'DocumentAttributeSticker',
            alt,
            stickerset: { shortName: 'DonePack' },
          },
        ],
      },
    },
  };
}

test('findSequenceBoundary scans past 100 posts to exact DONE sticker boundary', () => {
  const baseEpoch = 1730000000;
  const msgs: unknown[] = [
    {
      id: 123632,
      date: baseEpoch,
      message: 'STAGE Academy By Vinh Giang Updated Courses',
      media: {
        className: 'MessageMediaPhoto',
        photo: { sizes: [{ className: 'PhotoSize', size: 150000 }] },
      },
    },
  ];
  for (let i = 1; i <= 150; i++) {
    msgs.push(
      makeMockVideoMsg(
        123632 + i,
        `${String(i).padStart(3, '0')}. Lesson ${i}.mp4`,
        10 * 1024 * 1024,
        baseEpoch + i * 60
      )
    );
  }
  msgs.push(makeMockDoneSticker(123783, baseEpoch + 160 * 60, 'DONE'));
  msgs.push(
    makeMockVideoMsg(123784, '01. Next Unrelated Course.mp4', 5 * 1024 * 1024, baseEpoch + 170 * 60)
  );

  const res = findSequenceBoundary(msgs, {
    peer: '-1002625930318',
    title: 'RiYASMM.SHOP',
    startId: 123632,
  });

  assert.equal(res.start_id, 123632);
  assert.equal(res.end_id, 123782);
  assert.ok(res.end_id > 123731, 'Must scan past the old 100-message cap');
  assert.equal(res.total_posts, 151);
  assert.equal(res.total_videos, 150);
  assert.equal(res.total_size_mb, 1500.1);
  assert.equal(res.boundary_reason, 'done_sticker');
  assert.ok(res.next_topic_preview && res.next_topic_preview.length > 0);
});

test('findSequenceBoundary detects lecture sequence_reset (e.g. 147 -> 01)', () => {
  const baseEpoch = 1730000000;
  const msgs: unknown[] = [];
  for (let i = 1; i <= 10; i++) {
    msgs.push(
      makeMockVideoMsg(500 + i, `${i}. Course A Part ${i}.mp4`, 1024 * 1024, baseEpoch + i * 30)
    );
  }
  msgs.push(
    makeMockVideoMsg(511, '01. Course B Intro.mp4', 2 * 1024 * 1024, baseEpoch + 400)
  );

  const res = findSequenceBoundary(msgs, {
    peer: '-1001111111111',
    title: 'Archive',
    startId: 501,
  });

  assert.equal(res.end_id, 510);
  assert.equal(res.total_videos, 10);
  assert.equal(res.boundary_reason, 'sequence_reset');
  assert.match(String(res.next_topic_preview || ''), /Course B Intro/);
});

test('aggregateMessagesSummary returns compact counts and date range without previews', () => {
  const summary = aggregateMessagesSummary(
    [
      { id: 1, date: '2026-01-01', type: 'video', preview: 'Secret video preview 1' },
      { id: 2, date: '2026-01-02', type: 'video', preview: 'Secret video preview 2' },
      { id: 3, date: '2026-01-05', type: 'photo', preview: 'Photo caption' },
    ],
    {
      peer: '-100999',
      title: 'Test Channel',
      totalSizeBytes: 50n * 1024n * 1024n,
      totalSizeBinary: '50.0 MiB',
    }
  );

  assert.deepEqual(summary, {
    peer: '-100999',
    title: 'Test Channel',
    total: 3,
    by_type: { video: 2, photo: 1 },
    date_range: { first: '2026-01-01', last: '2026-01-05' },
    total_size_mb: 50,
    total_size_binary: '50.0 MiB',
  });
  assert.equal(JSON.stringify(summary).includes('Secret video preview'), false);
});

test('filterUnreadDialogs supports unread_desc sorting', () => {
  const items = [
    { id: '1', title: 'Low', type: 'channel', peerKind: 'channel', unreadCount: 3, muted: false, lastMessageText: '' },
    { id: '2', title: 'High', type: 'channel', peerKind: 'channel', unreadCount: 420, muted: true, lastMessageText: '' },
    { id: '3', title: 'Zero', type: 'channel', peerKind: 'channel', unreadCount: 0, muted: false, lastMessageText: '' },
    { id: '4', title: 'Mid', type: 'user', peerKind: 'user', unreadCount: 25, muted: false, lastMessageText: '' },
  ] as unknown as Parameters<typeof filterUnreadDialogs>[0];

  const sorted = filterUnreadDialogs(items, 'all', 10, 'unread_desc');
  assert.deepEqual(
    sorted.map((d) => [d.id, d.unreadCount]),
    [
      ['2', 420],
      ['4', 25],
      ['1', 3],
    ]
  );
});

test('compactToolResultForLlm strips null, undefined, empty strings, and zero sizes while preserving ok:false', () => {
  const compacted = compactToolResultForLlm({
    ok: false,
    error: 'Permission denied',
    note: null,
    extra: undefined,
    preview: '',
    username: '',
    filename: '',
    sizeMB: 0,
    total_size_mb: 0,
    count: 5,
    items: [{ id: 1, caption: '', sizeMB: 0, title: 'Valid' }],
  }) as Record<string, unknown>;

  assert.equal(compacted.ok, false);
  assert.equal(compacted.error, 'Permission denied');
  assert.equal(compacted.count, 5);
  assert.equal('note' in compacted, false);
  assert.equal('extra' in compacted, false);
  assert.equal('preview' in compacted, false);
  assert.equal('username' in compacted, false);
  assert.equal('filename' in compacted, false);
  assert.equal('sizeMB' in compacted, false);
  assert.equal('total_size_mb' in compacted, false);
  assert.deepEqual(compacted.items, [{ id: 1, title: 'Valid' }]);
});

test('redactText hides API ID values alongside API Hash', () => {
  const out = redactText('API ID: 12345678 and api_id=98765432 and api_hash=abcdef0123456789abcdef0123456789');
  assert.equal(out.includes('12345678'), false);
  assert.equal(out.includes('98765432'), false);
  assert.equal(out.includes('abcdef0123456789abcdef0123456789'), false);
  assert.match(out, /<REDACTED>/);
});

test('expanded 0-token local fast-paths handle model, token usage, saved channels/groups, and AI status', () => {
  const modelReply = detectLocalGreetingOrHelp('what is my current AI model', {
    activeModel: 'gemini-3.5-flash-lite',
    modelMode: 'auto',
  });
  assert.ok(modelReply && /gemini-3\.5-flash-lite/i.test(modelReply));

  const tokCtrl = matchDirectAppControlIntent('what is my total Gemini API token usage today');
  assert.equal(tokCtrl?.id, 'tokens');

  assert.equal(detectLocalReadOnlyOneLiner('list my saved channels')?.tool, 'channel.list');
  assert.equal(detectLocalReadOnlyOneLiner('list my groups')?.tool, 'group.list');
  assert.equal(detectLocalReadOnlyOneLiner('check ai status')?.tool, 'ai.status');
});

test('action registry schemas and Stage-2 prompt document new compact/fan-out/boundary primitives', () => {
  const findBoundary = getActionByName('msg.find_boundary');
  assert.ok(findBoundary);
  assert.equal(findBoundary.riskTier, 'read');

  const msgSearch = getActionByName('msg.search');
  assert.ok(msgSearch?.paramsSchema.properties?.queries);
  assert.ok(msgSearch?.paramsSchema.properties?.accounts);

  const inboxUnread = getActionByName('inbox.unread');
  assert.ok(inboxUnread?.paramsSchema.properties?.sort_by);
  assert.ok(inboxUnread?.paramsSchema.properties?.summary_only);

  const deletedPreview = getActionByName('clean.deleted_accounts_preview');
  assert.ok(deletedPreview?.paramsSchema.properties?.count_only);

  const s2 = buildStage2SystemPrompt(['msg', 'ai']);
  assert.match(s2, /msg\.find_boundary/);
  assert.match(s2, /aggregate_only/);
  assert.match(s2, /queries/);
  assert.match(s2, /ai\.ask.*ai\.transcribe/i);
});

test('forceDisconnectTelegramClient resolves within timeout even if destroy() hangs forever', async () => {
  const hangingClient = {
    _autoReconnect: true,
    autoReconnect: true,
    destroy: () => new Promise<void>(() => {}),
  } as unknown as TelegramClient;

  // Simulate an active keep-alive socket handle so the event loop stays alive like in GramJS
  const keepAlive = setTimeout(() => {}, 2000);
  try {
    const started = Date.now();
    await forceDisconnectTelegramClient(hangingClient, 250);
    const elapsed = Date.now() - started;

    assert.equal((hangingClient as unknown as { _autoReconnect: boolean })._autoReconnect, false);
    assert.equal((hangingClient as unknown as { autoReconnect: boolean }).autoReconnect, false);
    assert.ok(elapsed >= 200 && elapsed < 1200, `Expected bounded timeout, got ${elapsed}ms`);
  } finally {
    clearTimeout(keepAlive);
  }
});
