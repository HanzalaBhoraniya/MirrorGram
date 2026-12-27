import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { Api } from 'telegram';
import { buildErrorRecoveryOptions, isCallLimitError } from '../src/commands/agent/do.ts';
import { getActionByName } from '../src/core/action_registry.ts';
import {
  buildCanonicalToolCallKey,
  estimateTokensFromText,
  MAX_LLM_CALLS_PER_TURN,
  pruneAgentHistory,
  runTwoStageAgentLoop,
} from '../src/core/agent_loop.ts';
import { buildStage2SystemPrompt } from '../src/core/agent_router.ts';
import {
  getAttemptTimeoutMs,
  isHeavyReasoningModel,
  type AiChatResponse,
  type ResolvedAiConfig,
} from '../src/core/ai_client.ts';
import { formatCompactToolCall } from '../src/core/chat_ui.ts';
import {
  buildDownloadPreflight,
  formatBinaryBytes,
  formatDecimalBytes,
  measureMessageMedia,
  type PreflightItem,
} from '../src/core/download_preflight.ts';
import { scanMessagesList, summarizeMessage } from '../src/core/tg_primitives.ts';

function makeVideoDocMessage(id: number, filename: string, dateSec: number): Record<string, unknown> {
  return {
    id,
    date: dateSec,
    message: `Lesson ${id}`,
    media: {
      className: 'MessageMediaDocument',
      document: {
        mimeType: 'video/mp4',
        size: 12 * 1024 * 1024,
        attributes: [
          new Api.DocumentAttributeFilename({ fileName: filename }),
          new Api.DocumentAttributeVideo({ duration: 300, w: 1280, h: 720 }),
        ],
      },
    },
  };
}

function makeStickerMessage(id: number, alt: string, pack: string, dateSec: number): Record<string, unknown> {
  return {
    id,
    date: dateSec,
    message: '',
    media: {
      className: 'MessageMediaDocument',
      document: {
        mimeType: 'application/x-tgsticker',
        size: 15_000,
        attributes: [
          new Api.DocumentAttributeSticker({
            alt,
            stickerset: new Api.InputStickerSetShortName({ shortName: pack }),
          }),
          new Api.DocumentAttributeFilename({ fileName: 'sticker.tgs' }),
        ],
      },
    },
  };
}

test('msg.scan_range is registered and msg.read accepts optional fromId', () => {
  const scanDef = getActionByName('msg.scan_range');
  assert.ok(scanDef, 'msg.scan_range must be registered');
  assert.equal(scanDef.domain, 'msg');
  assert.equal(scanDef.riskTier, 'read');
  assert.equal(scanDef.buildCommand({ peer: '-1001234', fromId: 123632 }).startsWith('mirrorgram msg scan-range'), true);

  const readDef = getActionByName('msg.read');
  assert.ok(readDef);
  const validated = readDef.validate({ peer: '-1001234', fromId: 123632, limit: 10 });
  assert.equal(validated.ok, true);

  const prompt = buildStage2SystemPrompt(['msg']);
  assert.match(prompt, /msg\.scan_range/);
  assert.match(prompt, /NEVER crawl forward with repeated msg\.read/i);
});

test('summarizeMessage preserves real DocumentAttributeFilename and detects textless stickers', () => {
  const video = summarizeMessage(makeVideoDocMessage(123632, '01_intro.mp4', 1_700_000_000));
  assert.equal(video.id, 123632);
  assert.equal(video.filename, '01_intro.mp4');
  assert.equal(video.type, 'video');

  const sticker = summarizeMessage(makeStickerMessage(123780, '✅', 'DONE_Pack', 1_700_000_500));
  assert.equal(sticker.id, 123780);
  assert.equal(sticker.type, 'sticker');
  assert.equal(sticker.stickerAlt, '✅');
  assert.equal(sticker.stickerPack, 'DONE_Pack');
});

test('scanMessagesList scans 200 mocked posts with videos, gap, and DONE sticker under 1500 tokens', () => {
  const baseTs = 1_700_000_000;
  const msgs: Array<Record<string, unknown>> = [];
  // 148 video posts from #123632 to #123779 (skip #123700 to create a deleted ID slot)
  for (let id = 123632; id <= 123779; id++) {
    if (id === 123700) continue;
    msgs.push(makeVideoDocMessage(id, `Lesson_${id - 123631}.mp4`, baseTs + (id - 123632) * 60));
  }
  // #123780: textless DONE sticker marking end of course
  msgs.push(makeStickerMessage(123780, '✅', 'Course_DONE_Stickers', baseTs + 200 * 60));
  // 52 unrelated posts after the sticker to reach ~200 total messages
  for (let id = 123781; id <= 123832; id++) {
    msgs.push(makeVideoDocMessage(id, `OtherCourse_${id}.mp4`, baseTs + (id - 123632) * 60));
  }

  const res = scanMessagesList(msgs, {
    peer: '-100999',
    title: 'Archive',
    fromId: 123632,
    direction: 'forward',
  });

  assert.equal(res.scannedRange.fromId, 123632);
  assert.equal(res.scannedRange.totalFetched, msgs.length);
  assert.ok((res.countsByType.video ?? 0) >= 190);
  assert.equal(res.countsByType.sticker, 1);

  const stickerCandidate = res.boundaryCandidates.find((c) => c.id === 123780);
  assert.ok(stickerCandidate, 'boundaryCandidates must include sticker #123780');
  assert.ok(stickerCandidate.reasons.includes('sticker'));
  assert.equal(stickerCandidate.lastMediaBefore?.id, 123779);
  assert.equal(stickerCandidate.lastMediaBefore?.filename, 'Lesson_148.mp4');

  const serialized = JSON.stringify(res);
  assert.ok(
    estimateTokensFromText(serialized) < 1500,
    `Expected compact scan output < 1500 tokens, got ${estimateTokensFromText(serialized)}`
  );
});

test('formatCompactToolCall shows actual IDs and ranges instead of array length alone', () => {
  assert.equal(
    formatCompactToolCall('msg.read', { peer: '-100999', ids: [123632] }),
    'msg.read(peer: "-100999", ids: [#123632])'
  );
  assert.equal(
    formatCompactToolCall('msg.read', {
      peer: '-100999',
      ids: [123633, 123634, 123635, 123636, 123637, 123638, 123639, 123640, 123641, 123642],
    }),
    'msg.read(peer: "-100999", ids: 10 (#123633..#123642))'
  );
});

test('pruneAgentHistory keeps full compact output only for the latest 2 tool results', () => {
  const bigBody = (id: number) =>
    `TOOL_RESULT (msg.read): {"count":1,"total":1,"items":[{"id":${id},"text":"${'x'.repeat(300)}"}]}`;
  const messages = [
    { role: 'system' as const, content: 'SYS' },
    { role: 'user' as const, content: 'Find course end' },
    { role: 'assistant' as const, content: '{"type":"call_tool"}' },
    { role: 'user' as const, content: bigBody(1) },
    { role: 'assistant' as const, content: '{"type":"call_tool"}' },
    { role: 'user' as const, content: bigBody(2) },
    { role: 'assistant' as const, content: '{"type":"call_tool"}' },
    { role: 'user' as const, content: bigBody(3) },
    { role: 'assistant' as const, content: '{"type":"call_tool"}' },
    { role: 'user' as const, content: bigBody(4) },
  ];

  const pruned = pruneAgentHistory(messages, 4);
  const toolMsgs = pruned.filter((m) => m.role === 'user' && m.content.startsWith('TOOL_RESULT ('));
  assert.equal(toolMsgs.length, 4);
  assert.match(toolMsgs[0].content, /^TOOL_RESULT \(msg\.read\): \[summary/);
  assert.match(toolMsgs[1].content, /^TOOL_RESULT \(msg\.read\): \[summary/);
  assert.ok(toolMsgs[2].content.includes('x'.repeat(50)), '3rd tool result should remain full');
  assert.ok(toolMsgs[3].content.includes('x'.repeat(50)), '4th tool result should remain full');
});

test('duplicate/stagnation loop detector stops repeated identical msg.read calls early', async () => {
  assert.equal(
    buildCanonicalToolCallKey('msg.read', { ids: [3, 1, 2], peer: 'a' }),
    buildCanonicalToolCallKey('msg.read', { peer: 'a', ids: [2, 3, 1] })
  );

  const fakeConfig: ResolvedAiConfig = {
    modelMode: 'manual',
    chat: {
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      apiKey: 'AIzaTestFakeKey123',
      baseUrl: 'https://example.invalid',
    },
    fallback: null,
    stt: {
      provider: 'gemini',
      apiKey: '',
      model: '',
      baseUrl: '',
    },
    configured: true,
    sttConfigured: false,
    sources: {
      provider: 'test',
      apiKey: 'test',
      model: 'test',
    },
  };

  let stage2Calls = 0;
  let readCalls = 0;
  const result = await runTwoStageAgentLoop({
    userRequest: 'find where the course ends after #123632',
    config: fakeConfig,
    dryRun: true,
    connectedContext: 'Accounts (1): Test',
    initialToolCalls: 0,
    callAiStage1: async (): Promise<AiChatResponse> => ({
      text: JSON.stringify({ domains: ['msg'] }),
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      usedFallback: false,
    }),
    callAiStage2: async (): Promise<AiChatResponse> => {
      stage2Calls++;
      return {
        text: JSON.stringify({
          type: 'call_tool',
          tool: 'msg.read',
          args: { peer: '-100999', ids: [123632] },
          thought_summary: 'Reading #123632',
        }),
        provider: 'gemini',
        model: 'gemini-3.5-flash-lite',
        usedFallback: false,
      };
    },
    runReadTool: async () => {
      readCalls++;
      return { peer: '-100999', count: 1, messages: [{ id: 123632, type: 'video', filename: '01.mp4' }] };
    },
    askUser: async () => null,
    confirmPlan: async () => 'cancel',
  });

  assert.equal(result.status, 'max_turns');
  assert.equal(readCalls, 1, 'identical msg.read must execute only once');
  assert.ok(stage2Calls < MAX_LLM_CALLS_PER_TURN, `expected early break before ${MAX_LLM_CALLS_PER_TURN}, got ${stage2Calls}`);
  assert.match(result.reason || '', /stopped repeating msg\.read/i);
  assert.ok(result.partialSummary && result.partialSummary.includes('msg.read'));
});

test('call-limit recovery menu never offers Switch to Auto mode', () => {
  const limitOutcome = { status: 'max_turns' as const, reason: 'Reached per-turn model call limit (12).' };
  assert.equal(isCallLimitError(limitOutcome), true);
  const limitMenu = buildErrorRecoveryOptions(limitOutcome);
  assert.deepEqual(limitMenu.options, [
    'Answer with what I found so far',
    'Run a broader scan (msg.scan_range)',
    'Cancel turn',
  ]);
  assert.equal(limitMenu.options.some((o) => /auto mode/i.test(o)), false);

  const networkOutcome = { status: 'error' as const, reason: '503 Service Unavailable' };
  assert.equal(isCallLimitError(networkOutcome), false);
  const netMenu = buildErrorRecoveryOptions(networkOutcome);
  assert.ok(netMenu.options.includes('Switch to Auto mode'));
});

test('heavy reasoning models receive longer timeouts than flash-lite in Auto mode', () => {
  assert.equal(isHeavyReasoningModel('gemini-4-hydrogen'), true);
  assert.equal(isHeavyReasoningModel('gemini-3.5-flash-lite'), false);
  assert.ok(getAttemptTimeoutMs('stage2', true, undefined, 'gemini-4-hydrogen') >= 25_000);
  assert.equal(getAttemptTimeoutMs('stage2', true, undefined, 'gemini-3.5-flash-lite'), 15_000);
});

test('QR and phone 2FA login prompt does not print duplicate info header before password prompt', () => {
  const loginSrc = fs.readFileSync(path.join(process.cwd(), 'src/commands/auth/login.ts'), 'utf8');
  assert.equal(/Two-step verification \(2FA\)/.test(loginSrc), false);
  assert.match(loginSrc, /Enter your Telegram 2FA cloud password/);
});

test('scanMessagesList aggregates exact BigInt byte totals across 180 mixed posts under 1500 tokens', () => {
  const baseTs = 1_700_100_000;
  const msgs: Array<Record<string, unknown>> = [];
  const preflightItems: PreflightItem[] = [];

  let expectedVideo = 0n;
  let expectedDoc = 0n;
  let expectedPhoto = 0n;
  let expectedAudio = 0n;
  let expectedOther = 0n;
  let expectedMediaCount = 0;

  // 180 IDs: 1001..1180
  // - 1001: 4.5 GiB video (BigInt-safe, > 4 GB)
  // - 1002: 2.25 GiB video (> 2 GB)
  // - 1003..1080 (78): regular videos (50 MiB + id offset bytes)
  // - 1081..1110 (30): PDF documents (1.5 MiB + id bytes)
  // - 1111..1140 (30): photoSizeProgressive photos (last valid byte count: 245_760 + id bytes)
  // - 1141..1150 (10): audio tracks (4 MiB)
  // - 1151..1170 (20): text-only posts
  // - 1171..1174 (4): explicit MessageEmpty
  // - 1175..1177 (3): omitted ID gap (deleted)
  // - 1178: document with missing size (unknownSizeCount === 1)
  // - 1179: sticker (18_432 bytes -> otherBytes)
  // - 1180: final PDF (9_000_000 bytes)
  const addPreflight = (raw: Record<string, unknown>, id: number, dateSec: number, type: PreflightItem['type'], filename: string | null) => {
    const measured = measureMessageMedia(raw);
    preflightItems.push({
      id,
      type,
      sizeBytes: measured.sizeBytes,
      sizeKnown: measured.sizeKnown,
      dateEpochSec: dateSec,
      filename,
      caption: '',
    });
  };

  for (let id = 1001; id <= 1180; id++) {
    const dateSec = baseTs + (id - 1001) * 30;
    if (id === 1001 || id === 1002 || (id >= 1003 && id <= 1080)) {
      const size =
        id === 1001
          ? BigInt(4_831_838_208) // 4.5 GiB exact
          : id === 1002
            ? BigInt(2_415_919_104) // 2.25 GiB exact
            : BigInt(52_428_800 + id);
      const filename = `CourseVideo_${id}.mp4`;
      const msg = {
        id,
        date: dateSec,
        message: `Video ${id}`,
        media: {
          className: 'MessageMediaDocument',
          document: {
            mimeType: 'video/mp4',
            size,
            attributes: [
              new Api.DocumentAttributeFilename({ fileName: filename }),
              new Api.DocumentAttributeVideo({ duration: 600, w: 1920, h: 1080 }),
            ],
          },
        },
      };
      msgs.push(msg);
      addPreflight(msg, id, dateSec, 'video', filename);
      expectedVideo += size;
      expectedMediaCount++;
    } else if ((id >= 1081 && id <= 1110) || id === 1180) {
      const size = id === 1180 ? BigInt(9_000_000) : BigInt(1_572_864 + id);
      const filename = `Handout_${id}.pdf`;
      const msg = {
        id,
        date: dateSec,
        message: `PDF ${id}`,
        media: {
          className: 'MessageMediaDocument',
          document: {
            mimeType: 'application/pdf',
            size,
            attributes: [new Api.DocumentAttributeFilename({ fileName: filename })],
          },
        },
      };
      msgs.push(msg);
      addPreflight(msg, id, dateSec, 'doc', filename);
      expectedDoc += size;
      expectedMediaCount++;
    } else if (id >= 1111 && id <= 1140) {
      const largest = 245_760 + id;
      const msg = {
        id,
        date: dateSec,
        message: '',
        media: {
          className: 'MessageMediaPhoto',
          photo: {
            sizes: [
              { className: 'PhotoSize', type: 'm', w: 320, h: 180, size: 14_200 },
              { className: 'PhotoSizeProgressive', type: 'y', w: 1280, h: 720, sizes: [12_000, 88_400, largest] },
            ],
          },
        },
      };
      msgs.push(msg);
      addPreflight(msg, id, dateSec, 'photo', `photo_${id}.jpg`);
      expectedPhoto += BigInt(largest);
      expectedMediaCount++;
    } else if (id >= 1141 && id <= 1150) {
      const size = BigInt(4_194_304);
      const filename = `Audio_${id}.mp3`;
      const msg = {
        id,
        date: dateSec,
        message: '',
        media: {
          className: 'MessageMediaDocument',
          document: {
            mimeType: 'audio/mpeg',
            size,
            attributes: [new Api.DocumentAttributeFilename({ fileName: filename })],
          },
        },
      };
      msgs.push(msg);
      addPreflight(msg, id, dateSec, 'audio', filename);
      expectedAudio += size;
      expectedMediaCount++;
    } else if (id >= 1151 && id <= 1170) {
      const msg = { id, date: dateSec, message: `Text note ${id}` };
      msgs.push(msg);
      addPreflight(msg, id, dateSec, 'text', null);
    } else if (id >= 1171 && id <= 1174) {
      msgs.push({ id, className: 'MessageEmpty' });
    } else if (id >= 1175 && id <= 1177) {
      // Omitted deleted ID gap
      continue;
    } else if (id === 1178) {
      const msg = {
        id,
        date: dateSec,
        message: 'Mystery file',
        media: {
          className: 'MessageMediaDocument',
          document: {
            mimeType: 'application/octet-stream',
            attributes: [new Api.DocumentAttributeFilename({ fileName: 'unknown.bin' })],
          },
        },
      };
      msgs.push(msg);
      addPreflight(msg, id, dateSec, 'doc', 'unknown.bin');
      expectedMediaCount++;
    } else if (id === 1179) {
      const stickerSize = BigInt(18_432);
      const msg = makeStickerMessage(id, '✅', 'DONE_Pack', dateSec);
      ((msg.media as { document: { size: unknown } }).document).size = stickerSize;
      msgs.push(msg);
      addPreflight(msg, id, dateSec, 'animation', 'sticker.tgs');
      expectedOther += stickerSize;
      expectedMediaCount++;
    }
  }

  const expectedTotal = expectedVideo + expectedDoc + expectedPhoto + expectedAudio + expectedOther;
  const res = scanMessagesList(msgs, {
    peer: '-100777',
    title: 'BigCourse',
    fromId: 1001,
    toId: 1180,
    direction: 'forward',
  });

  assert.equal(res.totalSizeBytes, expectedTotal.toString());
  assert.equal(res.totalSizeBinary, formatBinaryBytes(expectedTotal));
  assert.equal(res.totalSizeDecimal, formatDecimalBytes(expectedTotal));
  assert.deepEqual(res.sizeByType, {
    videoBytes: expectedVideo.toString(),
    docBytes: expectedDoc.toString(),
    photoBytes: expectedPhoto.toString(),
    audioBytes: expectedAudio.toString(),
    otherBytes: expectedOther.toString(),
  });
  assert.equal(res.mediaCount, expectedMediaCount);
  assert.equal(res.deletedOrEmptyCount, 7, '4 MessageEmpty + 3 omitted gap IDs = 7 without double-counting');
  assert.equal(res.unknownSizeCount, 1);

  assert.equal(res.largestItems.length, 5);
  assert.equal(res.largestItems[0].id, 1001);
  assert.equal(res.largestItems[0].filename, 'CourseVideo_1001.mp4');
  assert.equal(res.largestItems[0].sizeMB, 4608);
  assert.equal(res.largestItems[1].id, 1002);
  assert.equal(res.largestItems[1].sizeMB, 2304);
  for (const item of res.largestItems) {
    assert.equal(Number.isFinite(item.sizeMB), true);
  }

  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes('NaN'), false);
  const estTokens = estimateTokensFromText(serialized);
  assert.ok(estTokens < 1500, `Expected compact scan output < 1500 tokens, got ${estTokens}`);

  // Verify shared-helper parity with buildDownloadPreflight
  const preflight = buildDownloadPreflight({
    channel: { id: '-100777', title: 'BigCourse', accessible: true },
    fromId: 1001,
    toId: 1180,
    wasReversed: false,
    items: preflightItems,
    targetDir: process.cwd(),
  });
  assert.equal(preflight.totalSizeBytes, res.totalSizeBytes);
  assert.equal(preflight.totalSizeBinary, res.totalSizeBinary);
  assert.equal(preflight.totalSizeDecimal, res.totalSizeDecimal);
  assert.deepEqual(preflight.sizeByType, res.sizeByType);
  assert.equal(preflight.unknownSizeCount, 1);
});
