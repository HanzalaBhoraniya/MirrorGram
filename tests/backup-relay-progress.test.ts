import assert from 'node:assert/strict';
import test from 'node:test';
import { createBackupProgressReporter } from '../src/commands/backup/run.ts';
import { stripAnsiText } from '../src/core/progress.ts';

function makeStream(isTTY: boolean, columns = 100) {
  const chunks: string[] = [];
  return {
    isTTY,
    columns,
    chunks,
    write(chunk: string) {
      chunks.push(chunk);
      return true;
    },
    joined() {
      return chunks.join('');
    },
    plain() {
      return stripAnsiText(chunks.join(''));
    },
  };
}

test('preflight plan line, per-item completion lines with dl/ul/wait timings, remaining count, and summary line', () => {
  const stream = makeStream(true, 120);
  let t = 0;
  const reporter = createBackupProgressReporter({
    stream,
    color: true,
    env: { TERM: 'xterm-256color', LANG: 'en_US.UTF-8' },
    now: () => t,
    throttleMs: 100,
  });

  reporter.handle({
    type: 'plan',
    mode: 'relay',
    total: 6,
    sourceTitle: 'Demo Course Vault',
    destTitle: 'My Clean Backup',
    range: { start: 2, end: 7 },
    firstId: 2,
    lastId: 7,
  });

  reporter.handle({
    type: 'item_done',
    status: 'saved',
    msgId: 2,
    index: 1,
    total: 6,
    remaining: 5,
    fileName: 'cover.png',
    bytes: 58675,
    dlMs: 900,
    ulMs: 1800,
    waitMs: 0,
  });

  reporter.handle({
    type: 'item_done',
    status: 'saved',
    msgId: 3,
    index: 2,
    total: 6,
    remaining: 4,
    fileName: '01. System Architecture.mp4',
    bytes: Math.round(2.64 * 1024 * 1024),
    dlMs: 4100,
    ulMs: 11200,
    waitMs: 1200,
  });

  reporter.handle({
    type: 'item_done',
    status: 'saved',
    msgId: 7,
    index: 6,
    total: 6,
    remaining: 0,
    fileName: '05. Wrap.mp4',
    bytes: 1024 * 1024,
    dlMs: 1200,
    ulMs: 3100,
    waitMs: 0,
  });

  reporter.finish({
    saved: 6,
    forwarded: 0,
    relayed: 6,
    skipped: 0,
    failed: 0,
    totalBytes: Math.round(10.68 * 1024 * 1024),
    elapsedMs: 92_000,
    mode: 'relay',
    aborted: false,
  });

  const plain = stream.plain();
  assert.match(plain, /Relaying 6 messages \(IDs #2–#7\) · Demo Course Vault → My Clean Backup/);
  assert.match(plain, /✓ \[1\/6\] #2 cover\.png · 57\.3 KB · dl 0\.9s · ul 1\.8s · 5 left/);
  assert.match(plain, /✓ \[2\/6\] #3 01\. System Architecture\.mp4 · 2\.6 MB · dl 4\.1s · ul 11\.2s · wait 1\.2s · 4 left/);
  assert.match(plain, /✓ \[6\/6\] #7 05\. Wrap\.mp4 .* 0 left/);
  assert.match(plain, /✓ Relay complete · 6 saved · 0 skipped · 0 failed · 10\.7 MB · 1m 32s/);
});

test('active live line switches Downloading -> Uploading -> FloodWait countdown with ~100ms throttling', () => {
  const stream = makeStream(true, 130);
  let t = 0;
  const reporter = createBackupProgressReporter({
    stream,
    color: true,
    env: { TERM: 'xterm-256color', WT_SESSION: '1' },
    now: () => t,
    throttleMs: 100,
  });

  reporter.handle({
    type: 'plan',
    mode: 'relay',
    total: 6,
    sourceTitle: 'Demo Course Vault',
    destTitle: 'My Clean Backup',
    range: { start: 2, end: 7 },
  });

  // First download update renders
  t = 1000;
  reporter.handle({
    type: 'phase',
    msgId: 4,
    index: 3,
    total: 6,
    phase: 'downloading',
    fileName: '02. Async Workers.mp4',
    bytesDone: 500_000,
    bytesTotal: 2_680_000,
    speedBytesPerSec: 512_000,
  });
  const countAfterFirst = stream.chunks.length;

  // Immediate update within 30ms MUST be throttled
  t = 1030;
  reporter.handle({
    type: 'phase',
    msgId: 4,
    index: 3,
    total: 6,
    phase: 'downloading',
    fileName: '02. Async Workers.mp4',
    bytesDone: 800_000,
    bytesTotal: 2_680_000,
    speedBytesPerSec: 512_000,
  });
  assert.equal(stream.chunks.length, countAfterFirst, 'Updates within throttle window must be skipped');

  // Switching to Uploading bypasses throttle immediately
  t = 1050;
  reporter.handle({
    type: 'phase',
    msgId: 4,
    index: 3,
    total: 6,
    phase: 'uploading',
    fileName: '02. Async Workers.mp4',
    bytesDone: 1_800_000,
    bytesTotal: 2_680_000,
    speedBytesPerSec: 524_288,
  });
  assert.ok(stream.plain().includes('Uploading 02. Async Workers.mp4'));
  assert.ok(stream.plain().includes('67%'));

  // FloodWait countdown ticks visibly every second
  t = 2000;
  reporter.handle({
    type: 'phase',
    msgId: 4,
    index: 3,
    total: 6,
    phase: 'paused',
    fileName: '02. Async Workers.mp4',
    waitLabel: 'FloodWait',
    waitRemainingSec: 27,
  });
  t = 3000;
  reporter.handle({
    type: 'phase',
    msgId: 4,
    index: 3,
    total: 6,
    phase: 'paused',
    fileName: '02. Async Workers.mp4',
    waitLabel: 'FloodWait',
    waitRemainingSec: 26,
  });

  const plain = stream.plain();
  assert.match(plain, /Paused \(FloodWait: 27s remaining\.\.\.\)/);
  assert.match(plain, /Paused \(FloodWait: 26s remaining\.\.\.\)/);

  reporter.dispose();
  const raw = stream.joined();
  assert.ok(raw.includes('\x1b[?25l'), 'Cursor should hide during active live rendering');
  assert.ok(raw.includes('\x1b[?25h'), 'Cursor must always be restored on dispose/exit');
  assert.ok(raw.includes('\x1b]9;4;0;0\x07'), 'OSC 9;4 must be cleared on dispose/exit');
});

test('log and failover lines clear the active progress bar before writing (no garbled overlap)', () => {
  const stream = makeStream(true, 120);
  const reporter = createBackupProgressReporter({
    stream,
    color: true,
    env: { TERM: 'xterm-256color' },
    now: () => 5000,
  });

  reporter.handle({
    type: 'phase',
    msgId: 4,
    index: 3,
    total: 6,
    phase: 'uploading',
    fileName: '02. Async.mp4',
    bytesDone: 1_000_000,
    bytesTotal: 2_000_000,
    speedBytesPerSec: 400_000,
  });
  const beforeFailover = stream.chunks.length;

  reporter.handle({
    type: 'failover',
    from: 'Account 4',
    to: 'Hanzala Bhoraniya',
    reason: '3 upload FloodWaits',
  });

  const afterFailoverChunks = stream.chunks.slice(beforeFailover);
  assert.equal(afterFailoverChunks[0], '\r\x1b[K', 'Active bar MUST be cleared with \\r\\x1b[K before failover line');
  assert.match(stripAnsiText(afterFailoverChunks.join('')), /↻ Switched uploader Account 4 → Hanzala Bhoraniya \(3 upload FloodWaits\)/);

  const beforeLog = stream.chunks.length;
  reporter.log('info', 'Status note while uploading');
  assert.equal(stream.chunks[beforeLog], '\r\x1b[K', 'Active bar MUST be cleared before log line');

  reporter.dispose();
});

test('--json emits zero stderr output and non-TTY/--no-color emit zero ANSI codes', () => {
  const jsonStream = makeStream(true, 100);
  const jsonReporter = createBackupProgressReporter({ stream: jsonStream, json: true, color: true });
  jsonReporter.handle({
    type: 'plan',
    mode: 'relay',
    total: 6,
    sourceTitle: 'A',
    destTitle: 'B',
  });
  jsonReporter.handle({
    type: 'phase',
    msgId: 2,
    index: 1,
    total: 6,
    phase: 'uploading',
    fileName: 'v.mp4',
    bytesDone: 50,
    bytesTotal: 100,
  });
  jsonReporter.finish({
    saved: 6,
    forwarded: 0,
    relayed: 6,
    skipped: 0,
    failed: 0,
    totalBytes: 1024,
    elapsedMs: 1000,
    mode: 'relay',
    aborted: false,
  });
  assert.equal(jsonStream.joined(), '', '--json must emit zero progress output on stderr');

  const plainStream = makeStream(false, 80);
  const plainReporter = createBackupProgressReporter({ stream: plainStream, color: false });
  plainReporter.handle({
    type: 'plan',
    mode: 'relay',
    total: 2,
    sourceTitle: 'Source',
    destTitle: 'Dest',
    range: { start: 1, end: 2 },
  });
  plainReporter.handle({
    type: 'item_done',
    status: 'saved',
    msgId: 1,
    index: 1,
    total: 2,
    remaining: 1,
    fileName: 'a.mp4',
    bytes: 2048,
    dlMs: 500,
    ulMs: 1000,
    waitMs: 0,
  });
  plainReporter.finish({
    saved: 2,
    forwarded: 0,
    relayed: 2,
    skipped: 0,
    failed: 0,
    totalBytes: 4096,
    elapsedMs: 3000,
    mode: 'relay',
    aborted: false,
  });
  const out = plainStream.joined();
  assert.equal(/\x1b\[/.test(out), false, 'Non-TTY/--no-color output must contain zero ANSI escape codes');
  assert.match(out, /Relaying 2 messages/);
  assert.match(out, /OK \[1\/2\] #1 a\.mp4/);
  assert.match(out, /OK Relay complete/);
});

test('narrow width (48 cols Termux) never overflows or corrupts ANSI escapes', () => {
  const stream = makeStream(true, 48);
  const reporter = createBackupProgressReporter({
    stream,
    color: true,
    columns: 48,
    env: { TERM: 'xterm-256color' },
    now: () => 12_000,
  });

  reporter.handle({
    type: 'phase',
    msgId: 42,
    index: 3,
    total: 6,
    phase: 'uploading',
    fileName: '02. Very Long Lecture Title About Distributed Systems.mp4',
    bytesDone: 1_800_000,
    bytesTotal: 2_680_000,
    speedBytesPerSec: 524_288,
  });

  reporter.handle({
    type: 'failover',
    from: 'Account 4 (@VeryLongUsernameOne)',
    to: 'Hanzala Bhoraniya (@HanzalaBhoraniya)',
    reason: '3 upload FloodWaits in 2m',
  });

  reporter.handle({
    type: 'item_done',
    status: 'saved',
    msgId: 42,
    index: 3,
    total: 6,
    remaining: 3,
    fileName: '02. Very Long Lecture Title About Distributed Systems.mp4',
    bytes: 2_680_000,
    dlMs: 4100,
    ulMs: 11200,
    waitMs: 1200,
  });

  reporter.dispose();

  const rawLines = stream.joined().split(/\r|\n/).filter(Boolean);
  for (const raw of rawLines) {
    const visible = stripAnsiText(raw);
    assert.ok(visible.length <= 48, `Expected line <= 48 cols, got ${visible.length}: "${visible}"`);
    assert.equal(raw.includes('\x1b[38;2') && !raw.includes('m'), false, 'No truncated ANSI escape sequence');
  }
});
