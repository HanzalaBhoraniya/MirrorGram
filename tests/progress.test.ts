import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CREATOR_HANDLE,
  CREATOR_NAME,
  CREDIT_ASCII,
  CREDIT_COMPACT,
  CREDIT_UTF8,
  REPO_URL,
  createByteProgress,
  createItemProgress,
  createStepTracker,
  formatBytes,
  formatElapsed,
  formatEta,
  stripAnsiText,
  supportsOscProgress,
  visibleLength,
  withSpinner,
  type ProgressStreamLike,
} from '../src/core/progress.ts';
import {
  createCliProgram,
  formatVersionOutput,
  normalizeRootUpdateAlias,
} from '../src/cli.ts';
import { runSelfUpdate } from '../src/core/updater.ts';

function makeMockStream(opts: { isTTY: boolean; columns?: number }): {
  stream: ProgressStreamLike;
  chunks: string[];
  joined: () => string;
} {
  const chunks: string[] = [];
  return {
    stream: {
      isTTY: opts.isTTY,
      columns: opts.columns ?? 80,
      write: (chunk: string) => {
        chunks.push(chunk);
        return true;
      },
    },
    chunks,
    joined: () => chunks.join(''),
  };
}

test('formatting helpers handle B/KB/MB/GB, elapsed, and ETA', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatBytes(2 * 1024 * 1024 * 1024), '2.00 GB');

  assert.equal(formatElapsed(1400), '1.4s');
  assert.equal(formatElapsed(65_000), '1m 05s');
  assert.equal(formatElapsed(3_660_000), '1h 01m');

  assert.equal(formatEta(0, 100), '0s');
  assert.equal(formatEta(100, 0), '--');
  assert.equal(formatEta(1000, 100), '10s');
  assert.equal(formatEta(125, 1), '2m05s');
});

test('supportsOscProgress gates strictly to capable interactive terminals', () => {
  assert.equal(supportsOscProgress({ WT_SESSION: '1' }, false), false);
  assert.equal(supportsOscProgress({ WT_SESSION: '1', TERM: 'dumb' }, true), false);
  assert.equal(supportsOscProgress({ WT_SESSION: '1', TERMUX_VERSION: '0.118' }, true), false);
  assert.equal(supportsOscProgress({ PREFIX: '/data/data/com.termux/files/usr', KITTY_WINDOW_ID: '1' }, true), false);
  assert.equal(supportsOscProgress({ TERM: 'xterm-256color' }, true), false);
  assert.equal(supportsOscProgress({ WT_SESSION: 'abc' }, true), true);
  assert.equal(supportsOscProgress({ KITTY_WINDOW_ID: '42' }, true), true);
  assert.equal(supportsOscProgress({ TERM_PROGRAM: 'ghostty' }, true), true);
  assert.equal(supportsOscProgress({ TERM_PROGRAM: 'iTerm.app' }, true), true);
  assert.equal(supportsOscProgress({ TERM_PROGRAM: 'WezTerm' }, true), true);
});

test('withSpinner ticks elapsed timer, shows slow hint, and restores cursor on error', async () => {
  const mock = makeMockStream({ isTTY: true, columns: 80 });
  let clock = 1000;

  await assert.rejects(
    withSpinner(
      'Checking GitHub Releases...',
      async (update) => {
        clock += 200;
        update('Downloading metadata...');
        clock += 9000;
        await new Promise((r) => setTimeout(r, 40));
        throw new Error('network timeout');
      },
      {
        stream: mock.stream,
        color: true,
        unicode: true,
        osc: true,
        env: { WT_SESSION: '1', COLORTERM: 'truecolor' },
        now: () => clock,
        intervalMs: 25,
      }
    ),
    /network timeout/
  );

  const out = mock.joined();
  assert.match(out, /still waiting \(Ctrl\+C to cancel\)/);
  assert.match(out, /\x1b\[\?25l/, 'should hide cursor during interactive spinner');
  assert.match(out, /\x1b\[\?25h/, 'should restore cursor on error');
  assert.match(out, /\x1b\]9;4;3;0\x07/, 'should emit indeterminate OSC 9;4');
  assert.match(out, /\x1b\]9;4;2;100\x07/, 'should emit error OSC 9;4 on failure');
  assert.match(out, /\x1b\]9;4;0;0\x07/, 'should clear OSC 9;4 on exit');
});

test('non-TTY, --no-color, and --json emit zero ANSI escapes and silence stdout', async () => {
  const nonTty = makeMockStream({ isTTY: false, columns: 80 });
  const bar = createByteProgress('Asset', 1000, {
    stream: nonTty.stream,
    color: true,
    now: (() => {
      let t = 0;
      return () => (t += 150);
    })(),
  });
  bar.update(250);
  bar.update(650);
  bar.finish();

  const nonTtyOut = nonTty.joined();
  assert.equal(/\x1b\[/.test(nonTtyOut), false, 'non-TTY output must contain zero ANSI sequences');
  assert.equal(/\x1b\]9;4/.test(nonTtyOut), false, 'non-TTY output must not contain OSC 9;4');
  assert.match(nonTtyOut, /20%/);
  assert.match(nonTtyOut, /60%/);

  const jsonMock = makeMockStream({ isTTY: true, columns: 80 });
  await withSpinner(
    'Hidden',
    async () => {
      await new Promise((r) => setTimeout(r, 15));
    },
    { stream: jsonMock.stream, json: true }
  );
  const jBar = createByteProgress('Hidden', 100, { stream: jsonMock.stream, json: true });
  jBar.update(50);
  jBar.finish();
  assert.equal(jsonMock.joined(), '', '--json mode must emit zero progress bytes');
});

test('createByteProgress throttles rapid updates, supports unknown total, and clamps narrow width', () => {
  let clock = 0;
  const mock = makeMockStream({ isTTY: true, columns: 48 });
  const bar = createByteProgress('VeryLongAssetNameForTestingNarrowWidth.exe', 1000, {
    stream: mock.stream,
    color: true,
    unicode: true,
    osc: false,
    columns: 48,
    throttleMs: 100,
    now: () => clock,
    env: { TERM: 'xterm-256color', COLORTERM: 'truecolor' },
  });

  const stripSyncStart = (chunk: string) => chunk.replace(/^\x1b\[\?2026h/, '');

  // 10 rapid updates within 10ms should only draw once
  for (let i = 1; i <= 10; i++) {
    clock += 1;
    bar.update(i * 50);
  }
  const drawsAfterBurst = mock.chunks.filter((c) => stripSyncStart(c).startsWith('\r')).length;
  assert.equal(drawsAfterBurst, 1, 'should throttle redraws within 100ms window');

  clock += 150;
  bar.update(800);
  const drawsAfterWait = mock.chunks.filter((c) => stripSyncStart(c).startsWith('\r')).length;
  assert.equal(drawsAfterWait, 2, 'should redraw once throttle interval elapses');

  for (const chunk of mock.chunks) {
    const normalized = stripSyncStart(chunk);
    if (!normalized.startsWith('\r')) continue;
    const line = stripAnsiText(normalized.replace(/^\r/, '').replace(/\n$/, ''));
    assert.ok(
      visibleLength(line) <= 48,
      `rendered line exceeded 48 cols (${visibleLength(line)}): "${line}"`
    );
  }
  bar.finish();

  // Unknown-size bounce wave
  let unkClock = 0;
  const unkMock = makeMockStream({ isTTY: true, columns: 70 });
  const unkBar = createByteProgress('Streaming', 0, {
    stream: unkMock.stream,
    color: true,
    unicode: true,
    osc: false,
    now: () => (unkClock += 150),
  });
  unkBar.update(1024);
  unkBar.update(4096);
  unkBar.finish();
  assert.match(unkMock.joined(), /KB/, 'unknown total bar should show transferred bytes');
});

test('createItemProgress tracks skip/fail and renders pause countdown', () => {
  let clock = 0;
  const mock = makeMockStream({ isTTY: true, columns: 80 });
  const items = createItemProgress('Broadcast', 4, {
    stream: mock.stream,
    color: true,
    unicode: true,
    osc: false,
    now: () => (clock += 200),
  });

  items.tick(1, 'alice');
  items.skip('replied', 1);
  items.fail('blocked', 1);
  items.renderPause('FloodWait', 12);
  items.finish();

  const out = stripAnsiText(mock.joined());
  assert.match(out, /\[1\/4\]/);
  assert.match(out, /resuming in 12s\.\.\./);
  assert.match(out, /1 skipped, 1 failed/);
});

test('createStepTracker prefixes multi-step workflow and runSelfUpdate streams progress to stderr only', async () => {
  const stepMock = makeMockStream({ isTTY: false, columns: 80 });
  const tracker = createStepTracker(['Check', 'Download', 'Verify'], {
    stream: stepMock.stream,
    color: false,
  });
  await tracker.runSpinnerStep(0, 'Check release', async () => 'ok');
  const bStep = tracker.createByteStep(1, 'Download', 100);
  bStep.update(50);
  bStep.finish();
  tracker.finish('All done');
  assert.match(stepMock.joined(), /\[1\/3\] Check release/);
  assert.match(stepMock.joined(), /\[2\/3\] Download/);
  assert.match(stepMock.joined(), /All done/);

  // Streaming self-update test with ReadableStream mock
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mg-prog-upd-'));
  const fakeBin = path.join(tmpDir, 'mirrorgram-linux-x64');
  fs.writeFileSync(fakeBin, 'old-binary');
  const chunkA = Buffer.alloc(128 * 1024, 'a');
  const chunkB = Buffer.alloc(192 * 1024, 'b');
  const fullBin = Buffer.concat([chunkA, chunkB]);
  const sha = crypto.createHash('sha256').update(fullBin).digest('hex');

  const updateStreamMock = makeMockStream({ isTTY: true, columns: 80 });
  let fakeClock = 0;
  const origWrite = process.stdout.write.bind(process.stdout);
  let stdoutBytes = 0;
  process.stdout.write = ((chunk: unknown) => {
    stdoutBytes += String(chunk).length;
    return true;
  }) as typeof process.stdout.write;

  try {
    const res = await runSelfUpdate({
      currentVersion: '1.0.0',
      platform: 'linux',
      arch: 'x64',
      execPath: fakeBin,
      progress: {
        stream: updateStreamMock.stream,
        color: true,
        unicode: true,
        osc: false,
        now: () => (fakeClock += 150),
      },
      fetchImpl: (async (url: string | URL) => {
        const s = String(url);
        if (s.includes('/releases/latest')) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            json: async () => ({
              tag_name: 'v1.0.6',
              html_url: 'https://example.com/v1.0.6',
              assets: [
                {
                  name: 'mirrorgram-linux-x64',
                  browser_download_url: 'https://example.com/mirrorgram-linux-x64',
                  size: fullBin.length,
                },
                {
                  name: 'SHA256SUMS.txt',
                  browser_download_url: 'https://example.com/SHA256SUMS.txt',
                },
              ],
            }),
          } as unknown as Response;
        }
        if (s.includes('SHA256SUMS.txt')) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            text: async () => `${sha}  mirrorgram-linux-x64\n`,
          } as unknown as Response;
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(chunkA);
            controller.enqueue(chunkB);
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-length': String(fullBin.length) },
        });
      }) as typeof fetch,
    });

    assert.equal(res.updated, true);
    assert.equal(res.sha256_verified, true);
    assert.equal(stdoutBytes, 0, 'progress must never write to stdout');
    const rendered = stripAnsiText(updateStreamMock.joined());
    assert.match(rendered, /\[1\/3\]/);
    assert.match(rendered, /\[2\/3\] Downloading mirrorgram-linux-x64/);
    assert.match(rendered, /\[2\/3\] Downloaded mirrorgram-linux-x64/);
    assert.match(rendered, /\[3\/3\] Updated v1\.0\.0 -> v1\.0\.6 \(SHA-256 verified\)/);
  } finally {
    process.stdout.write = origWrite;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('branding constants and 2-line Spotlight Sweep illuminate progressively without wrapping', () => {
  assert.equal(CREATOR_NAME, 'Hanzala Bhoraniya');
  assert.equal(CREATOR_HANDLE, '@HanzalaBhoraniya');
  assert.match(REPO_URL, /github\.com\/HanzalaBhoraniya\/MirrorGram/);
  assert.equal(CREDIT_UTF8, 'MirrorGram — crafted by Hanzala Bhoraniya');
  assert.equal(CREDIT_COMPACT, 'MirrorGram · Hanzala Bhoraniya');
  assert.equal(CREDIT_ASCII, 'MirrorGram - crafted by Hanzala Bhoraniya');

  for (const cols of [48, 80, 120]) {
    let clock = 0;
    const mock = makeMockStream({ isTTY: true, columns: cols });
    const bar = createByteProgress('mirrorgram-windows-x64.exe', 100 * 1024 * 1024, {
      stream: mock.stream,
      color: true,
      unicode: true,
      osc: false,
      columns: cols,
      spotlight: true,
      headerLine: '[2/3] Downloading mirrorgram-windows-x64.exe',
      env: { WT_SESSION: '1', COLORTERM: 'truecolor' },
      now: () => (clock += 200),
    });

    bar.update(25 * 1024 * 1024);
    bar.update(74 * 1024 * 1024);
    bar.finish();

    const raw = mock.joined();
    // Truecolor Spotlight illumination codes
    assert.match(raw, /\x1b\[38;2;42;171;238m/, 'should use #2AABEE for lit chars');
    assert.match(raw, /\x1b\[1;38;2;244;244;245m/, 'should use bold #F4F4F5 for leading edge');
    assert.match(raw, /\x1b\[38;2;90;94;102m/, 'should use slate gray for unlit chars');
    // Cursor-up redraw for 2-line in-place updates
    assert.match(raw, /\x1b\[1A/, 'should redraw 2 lines in-place using cursor-up');
    // Full asset filename preserved on header line above sweep
    const plain = stripAnsiText(raw);
    assert.match(plain, /\[2\/3\] Downloading mirrorgram-windows-x64\.exe/);
    if (cols < 64) {
      assert.match(plain, /MirrorGram · Hanzala Bhoraniya/);
    } else {
      assert.match(plain, /MirrorGram — crafted by Hanzala Bhoraniya/);
    }
    // Completion snaps to green checkmark
    assert.match(plain, /✓/);

    // Ensure no rendered line ever exceeds terminal width
    for (const chunk of mock.chunks) {
      const cleaned = stripAnsiText(chunk).replace(/\x1b\[1A/g, '');
      for (const seg of cleaned.split('\n')) {
        const line = seg.replace(/\r/g, '');
        if (!line) continue;
        assert.ok(
          visibleLength(line) <= cols,
          `spotlight line exceeded ${cols} cols (${visibleLength(line)}): "${line}"`
        );
      }
    }
  }

  // ASCII fallback on non-UTF-8 terminals
  let aClock = 0;
  const asciiMock = makeMockStream({ isTTY: true, columns: 80 });
  const asciiBar = createByteProgress('asset.bin', 1000, {
    stream: asciiMock.stream,
    color: true,
    unicode: false,
    osc: false,
    columns: 80,
    spotlight: true,
    env: { TERM: 'xterm-256color' },
    now: () => (aClock += 200),
  });
  asciiBar.update(500);
  asciiBar.finish();
  const asciiPlain = stripAnsiText(asciiMock.joined());
  assert.match(asciiPlain, /MirrorGram - crafted by Hanzala Bhoraniya/);
  assert.match(asciiPlain, /OK/);

  // Indeterminate wave when totalBytes <= 0 + clear() clears both lines
  let iClock = 0;
  const indMock = makeMockStream({ isTTY: true, columns: 80 });
  const indBar = createByteProgress('stream.mp4', 0, {
    stream: indMock.stream,
    color: true,
    unicode: true,
    osc: false,
    columns: 80,
    spotlight: true,
    env: { WT_SESSION: '1', COLORTERM: 'truecolor' },
    now: () => (iClock += 200),
  });
  indBar.update(2 * 1024 * 1024);
  indBar.update(4 * 1024 * 1024);
  indBar.clear();
  const indRaw = indMock.joined();
  assert.match(stripAnsiText(indRaw), /downloaded/);
  assert.match(indRaw, /\x1b\[1A\r\x1b\[K/, 'clear() must erase both Spotlight lines');

  // Non-TTY spotlight emits zero ANSI codes
  const plainMock = makeMockStream({ isTTY: false, columns: 80 });
  const plainBar = createByteProgress('asset.bin', 1000, {
    stream: plainMock.stream,
    spotlight: true,
    headerLine: '[2/3] Downloading mirrorgram-windows-x64.exe',
    now: (() => {
      let t = 0;
      return () => (t += 150);
    })(),
  });
  plainBar.update(500);
  plainBar.finish();
  assert.equal(/\x1b\[/.test(plainMock.joined()), false, 'non-TTY spotlight must emit zero ANSI');
  assert.match(plainMock.joined(), /mirrorgram-windows-x64\.exe/);
});

test('CLI version and help show subtle creator attribution without polluting non-TTY or JSON stdout', () => {
  assert.equal(
    formatVersionOutput('1.2.3', true, false),
    'MirrorGram v1.2.3 — crafted by Hanzala Bhoraniya'
  );
  assert.equal(formatVersionOutput('1.2.3', false, false), '1.2.3');
  assert.equal(formatVersionOutput('1.2.3', true, true), '1.2.3');

  assert.deepEqual(normalizeRootUpdateAlias(['node', 'mirrorgram', '-V']), [
    'node',
    'mirrorgram',
    '--version',
  ]);

  const program = createCliProgram(['node', 'mirrorgram', '--help', '--no-color']);
  let helpOut = '';
  program.configureOutput({
    writeOut: (str) => {
      helpOut += str;
    },
    writeErr: () => {},
  });
  program.outputHelp();
  const cleanHelp = stripAnsiText(helpOut);
  assert.match(cleanHelp, /MirrorGram — crafted by Hanzala Bhoraniya/);
  assert.match(cleanHelp, /https:\/\/github\.com\/HanzalaBhoraniya\/MirrorGram/);
});

test('Spotlight Sweep respects columns - 1 safety margin and never clips 25.4s or 2m 01s', () => {
  for (const cols of [48, 64, 80, 100, 120]) {
    let clock = 0;
    const mock = makeMockStream({ isTTY: true, columns: cols });
    const bar = createByteProgress('mirrorgram-windows-x64.exe', 157 * 1024 * 1024, {
      stream: mock.stream,
      color: true,
      unicode: true,
      osc: false,
      columns: cols,
      spotlight: true,
      headerLine: '[2/3] Downloading mirrorgram-windows-x64.exe',
      env: { WT_SESSION: '1', COLORTERM: 'truecolor' },
      now: () => clock,
    });

    clock = 25_400;
    bar.update(78 * 1024 * 1024);
    const frame25 = stripAnsiText(mock.chunks[mock.chunks.length - 1] ?? '').replace(/\x1b\[1A/g, '');
    if (cols >= 80) {
      assert.match(frame25, /25\.4s/, `cols=${cols} clipped 25.4s in: ${JSON.stringify(frame25)}`);
    }

    clock = 121_000;
    bar.update(130 * 1024 * 1024);
    const frame121 = stripAnsiText(mock.chunks[mock.chunks.length - 1] ?? '').replace(/\x1b\[1A/g, '');
    if (cols >= 80) {
      assert.match(frame121, /2m 01s/, `cols=${cols} clipped 2m 01s in: ${JSON.stringify(frame121)}`);
    }

    bar.finish('[3/3] Updated v1.0.10 -> v1.0.11 via delta patch (412 KB downloaded, saved 156.9 MB)');

    const maxAllowed = cols - 1;
    for (const chunk of mock.chunks) {
      const cleaned = stripAnsiText(chunk);
      for (const seg of cleaned.split('\n')) {
        const line = seg.replace(/\r/g, '');
        if (!line) continue;
        assert.ok(
          visibleLength(line) <= maxAllowed,
          `spotlight line at cols=${cols} exceeded maxCols=${maxAllowed} (${visibleLength(line)}): "${line}"`
        );
      }
    }
  }
});

