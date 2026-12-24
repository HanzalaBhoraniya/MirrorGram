import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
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
  });

  // 10 rapid updates within 10ms should only draw once
  for (let i = 1; i <= 10; i++) {
    clock += 1;
    bar.update(i * 50);
  }
  const drawsAfterBurst = mock.chunks.filter((c) => c.startsWith('\r')).length;
  assert.equal(drawsAfterBurst, 1, 'should throttle redraws within 100ms window');

  clock += 150;
  bar.update(800);
  const drawsAfterWait = mock.chunks.filter((c) => c.startsWith('\r')).length;
  assert.equal(drawsAfterWait, 2, 'should redraw once throttle interval elapses');

  for (const chunk of mock.chunks) {
    if (!chunk.startsWith('\r')) continue;
    const line = stripAnsiText(chunk.replace(/^\r/, '').replace(/\n$/, ''));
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
    assert.match(rendered, /\[2\/3\] Downloaded mirrorgram-linux-x64/);
    assert.match(rendered, /\[3\/3\] Updated v1\.0\.0 -> v1\.0\.6 \(SHA-256 verified\)/);
  } finally {
    process.stdout.write = origWrite;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
