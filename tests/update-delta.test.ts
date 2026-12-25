import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  MAX_STABLE_CHAIN_DEPTH,
  SIZE_THRESHOLD_RATIO,
} from 'binpatch';
import {
  installPreparedBinaryAtomically,
  isCompiledBunBinary,
  runSelfUpdate,
} from '../src/core/updater.ts';

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function writeOfftOut(value: number, buf: Buffer, offset: number): void {
  const neg = value < 0;
  let mag = BigInt(Math.abs(value));
  for (let i = 0; i < 8; i++) {
    buf[offset + i] = Number(mag & 0xffn);
    mag >>= 8n;
  }
  if (neg) buf[offset + 7] |= 0x80;
}

/**
 * Builds a valid TRDIFF10 (bsdiff + zstd) patch transforming `oldBuf` -> `newBuf`
 * using a single diff block followed by an extra tail block if `newBuf` grew.
 */
function buildTrdiff10Patch(oldBuf: Buffer, newBuf: Buffer): Buffer {
  const shared = Math.min(oldBuf.length, newBuf.length);
  const diff = Buffer.alloc(shared);
  for (let i = 0; i < shared; i++) {
    diff[i] = (newBuf[i] - oldBuf[i]) & 0xff;
  }
  const extra = newBuf.length > shared ? newBuf.subarray(shared) : Buffer.alloc(0);

  const ctrl = Buffer.alloc(24);
  writeOfftOut(shared, ctrl, 0);
  writeOfftOut(extra.length, ctrl, 8);
  writeOfftOut(0, ctrl, 16);

  const zCtrl = zlib.zstdCompressSync(ctrl);
  const zDiff = zlib.zstdCompressSync(diff);
  const zExtra = zlib.zstdCompressSync(extra);

  const header = Buffer.alloc(32);
  header.write('TRDIFF10', 0, 'ascii');
  writeOfftOut(zCtrl.length, header, 8);
  writeOfftOut(zDiff.length, header, 16);
  writeOfftOut(newBuf.length, header, 24);

  return Buffer.concat([header, zCtrl, zDiff, zExtra]);
}

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mg-delta-test-'));
}

test('isCompiledBunBinary detects Bun virtual filesystem paths across OSes', () => {
  assert.equal(isCompiledBunBinary('/$bunfs/root/mirrorgram'), true);
  assert.equal(isCompiledBunBinary('B:/~BUN/root/mirrorgram.exe'), true);
  assert.equal(isCompiledBunBinary('b:\\~bun\\root\\mirrorgram.exe'), true);
  assert.equal(isCompiledBunBinary('/app/src/cli.ts'), false);
  assert.equal(isCompiledBunBinary('C:\\Users\\dev\\MirrorGram\\src\\cli.ts'), false);
  assert.equal(isCompiledBunBinary(''), false);
});

test('runSelfUpdate applies TRDIFF10 delta patch, verifies SHA-256, clears cache, and reports savings', async () => {
  const dir = makeTmpDir();
  const cacheDir = path.join(dir, 'patch-cache');
  const binPath = path.join(dir, 'mirrorgram-linux-x64');

  // Create a realistic ~512 KB pseudo-binary where only 64 bytes changed between versions
  const oldBin = Buffer.alloc(512 * 1024);
  for (let i = 0; i < oldBin.length; i++) oldBin[i] = (i * 31 + 7) & 0xff;
  const newBin = Buffer.from(oldBin);
  newBin.write('MIRRORGRAM_V1.0.11_UPDATED_PAYLOAD_MARKER_BYTES_0123456789ABCDEF', 4096, 'ascii');
  const newSha = sha256Hex(newBin);
  const newGz = zlib.gzipSync(newBin);
  const patchBuf = buildTrdiff10Patch(oldBin, newBin);

  assert.ok(patchBuf.length < newGz.length * SIZE_THRESHOLD_RATIO, 'patch should be smaller than gz gate');
  fs.writeFileSync(binPath, oldBin);

  const requestedUrls: string[] = [];
  const fetchImpl = (async (input: string | URL) => {
    const url = String(input);
    requestedUrls.push(url);
    if (url.endsWith('/releases/latest')) {
      return new Response(
        JSON.stringify({
          tag_name: 'v1.0.11',
          html_url: 'https://example.com/releases/v1.0.11',
          assets: [
            {
              name: 'mirrorgram-linux-x64',
              browser_download_url: 'https://example.com/dl/v1.0.11/mirrorgram-linux-x64',
              size: newBin.length,
              digest: `sha256:${newSha}`,
            },
            {
              name: 'mirrorgram-linux-x64.gz',
              browser_download_url: 'https://example.com/dl/v1.0.11/mirrorgram-linux-x64.gz',
              size: newGz.length,
            },
            {
              name: 'mirrorgram-linux-x64.patch',
              browser_download_url: 'https://example.com/dl/v1.0.11/mirrorgram-linux-x64.patch',
              size: patchBuf.length,
            },
            {
              name: 'SHA256SUMS.txt',
              browser_download_url: 'https://example.com/dl/v1.0.11/SHA256SUMS.txt',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.includes('/releases?per_page=')) {
      return new Response(
        JSON.stringify([
          {
            tag_name: 'v1.0.11',
            assets: [
              {
                name: 'mirrorgram-linux-x64',
                size: newBin.length,
                digest: `sha256:${newSha}`,
                browser_download_url: 'https://example.com/dl/v1.0.11/mirrorgram-linux-x64',
              },
              {
                name: 'mirrorgram-linux-x64.gz',
                size: newGz.length,
                browser_download_url: 'https://example.com/dl/v1.0.11/mirrorgram-linux-x64.gz',
              },
              {
                name: 'mirrorgram-linux-x64.patch',
                size: patchBuf.length,
                browser_download_url: 'https://example.com/dl/v1.0.11/mirrorgram-linux-x64.patch',
              },
            ],
          },
          {
            tag_name: 'v1.0.10',
            assets: [
              {
                name: 'mirrorgram-linux-x64',
                size: oldBin.length,
                digest: `sha256:${sha256Hex(oldBin)}`,
                browser_download_url: 'https://example.com/dl/v1.0.10/mirrorgram-linux-x64',
              },
            ],
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (url.endsWith('SHA256SUMS.txt')) {
      return new Response(`${newSha}  mirrorgram-linux-x64\n`, { status: 200 });
    }
    if (url.endsWith('.patch')) {
      return new Response(patchBuf, { status: 200 });
    }
    throw new Error(`Unexpected full download URL: ${url}`);
  }) as typeof fetch;

  try {
    // Dry-run reports delta method & sizes without touching the binary
    const dryRes = await runSelfUpdate({
      currentVersion: '1.0.10',
      dryRun: true,
      platform: 'linux',
      arch: 'x64',
      execPath: binPath,
      patchCacheDir: cacheDir,
      isCompiledBinary: true,
      fetchImpl,
    });
    assert.equal(dryRes.method, 'delta');
    assert.equal(dryRes.updated, false);
    assert.equal(dryRes.downloaded_bytes, patchBuf.length);
    assert.equal(dryRes.full_size_bytes, newBin.length);
    assert.deepEqual(fs.readFileSync(binPath), oldBin, 'dry-run must not modify binary');

    // Actual delta upgrade
    const res = await runSelfUpdate({
      currentVersion: '1.0.10',
      platform: 'linux',
      arch: 'x64',
      execPath: binPath,
      patchCacheDir: cacheDir,
      isCompiledBinary: true,
      fetchImpl,
    });
    assert.equal(res.updated, true);
    assert.equal(res.method, 'delta');
    assert.equal(res.sha256_verified, true);
    assert.equal(res.downloaded_bytes, patchBuf.length);
    assert.equal(res.saved_bytes, newBin.length - patchBuf.length);
    assert.equal(res.chain_length, 1);
    assert.match(res.message, /via delta patch/);
    assert.match(res.message, /saved/);
    assert.deepEqual(fs.readFileSync(binPath), newBin);
    assert.equal(requestedUrls.some((u) => u.endsWith('.gz')), false, 'should not pull .gz');
    assert.equal(fs.existsSync(`${binPath}.new`), false, 'no leftover .new file');
    if (fs.existsSync(cacheDir)) {
      assert.deepEqual(fs.readdirSync(cacheDir), [], 'patch cache should be cleared after upgrade');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runSelfUpdate falls back delta SHA mismatch -> .gz -> raw, and respects --full', async () => {
  const dir = makeTmpDir();
  const cacheDir = path.join(dir, 'patch-cache');
  const binPath = path.join(dir, 'mirrorgram-linux-x64');

  const oldBin = Buffer.alloc(64 * 1024, 0x41);
  const newBin = Buffer.alloc(64 * 1024, 0x42);
  const wrongTarget = Buffer.alloc(64 * 1024, 0x43);
  const newSha = sha256Hex(newBin);
  const newGz = zlib.gzipSync(newBin);
  const poisonedPatch = buildTrdiff10Patch(oldBin, wrongTarget);

  const makeMock = (opts: {
    corruptGz?: boolean;
    includePatch?: boolean;
    includeGz?: boolean;
    chainTooLong?: boolean;
    patchTooBig?: boolean;
    seen?: string[];
  }) => {
    const seen = opts.seen ?? [];
    const patchSize = opts.patchTooBig ? Math.ceil(newGz.length * 0.9) : poisonedPatch.length;
    return (async (input: string | URL) => {
      const url = String(input);
      seen.push(url);
      if (url.endsWith('/releases/latest')) {
        const assets: Array<Record<string, unknown>> = [
          {
            name: 'mirrorgram-linux-x64',
            browser_download_url: 'https://example.com/v2/mirrorgram-linux-x64',
            size: newBin.length,
          },
          {
            name: 'SHA256SUMS.txt',
            browser_download_url: 'https://example.com/v2/SHA256SUMS.txt',
          },
        ];
        if (opts.includeGz !== false) {
          assets.push({
            name: 'mirrorgram-linux-x64.gz',
            browser_download_url: 'https://example.com/v2/mirrorgram-linux-x64.gz',
            size: newGz.length,
          });
        }
        if (opts.includePatch !== false) {
          assets.push({
            name: 'mirrorgram-linux-x64.patch',
            browser_download_url: 'https://example.com/v2/mirrorgram-linux-x64.patch',
            size: patchSize,
          });
        }
        return new Response(
          JSON.stringify({ tag_name: 'v1.0.20', assets }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/releases?per_page=')) {
        const list = [];
        if (opts.chainTooLong) {
          for (let v = 20; v >= 20 - MAX_STABLE_CHAIN_DEPTH - 1; v--) {
            list.push({
              tag_name: `v1.0.${v}`,
              assets: [
                {
                  name: 'mirrorgram-linux-x64',
                  size: newBin.length,
                  digest: `sha256:${newSha}`,
                  browser_download_url: `https://example.com/v${v}/mirrorgram-linux-x64`,
                },
                {
                  name: 'mirrorgram-linux-x64.gz',
                  size: newGz.length,
                  browser_download_url: `https://example.com/v${v}/mirrorgram-linux-x64.gz`,
                },
                {
                  name: 'mirrorgram-linux-x64.patch',
                  size: 16,
                  browser_download_url: `https://example.com/v${v}/mirrorgram-linux-x64.patch`,
                },
              ],
            });
          }
        } else {
          list.push(
            {
              tag_name: 'v1.0.20',
              assets: [
                {
                  name: 'mirrorgram-linux-x64',
                  size: newBin.length,
                  digest: `sha256:${newSha}`,
                  browser_download_url: 'https://example.com/v20/mirrorgram-linux-x64',
                },
                {
                  name: 'mirrorgram-linux-x64.gz',
                  size: newGz.length,
                  browser_download_url: 'https://example.com/v20/mirrorgram-linux-x64.gz',
                },
                {
                  name: 'mirrorgram-linux-x64.patch',
                  size: patchSize,
                  browser_download_url: 'https://example.com/v20/mirrorgram-linux-x64.patch',
                },
              ],
            },
            {
              tag_name: 'v1.0.19',
              assets: [
                {
                  name: 'mirrorgram-linux-x64',
                  size: oldBin.length,
                  browser_download_url: 'https://example.com/v19/mirrorgram-linux-x64',
                },
              ],
            }
          );
        }
        return new Response(JSON.stringify(list), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('SHA256SUMS.txt')) {
        return new Response(`${newSha}  mirrorgram-linux-x64\n`, { status: 200 });
      }
      if (url.endsWith('.patch')) {
        return new Response(poisonedPatch, { status: 200 });
      }
      if (url.endsWith('.gz')) {
        return new Response(opts.corruptGz ? Buffer.from('not-gzip') : newGz, { status: 200 });
      }
      return new Response(newBin, { status: 200 });
    }) as typeof fetch;
  };

  try {
    // 1. Poisoned delta SHA-256 mismatch falls back cleanly to .gz
    fs.writeFileSync(binPath, oldBin);
    const res1 = await runSelfUpdate({
      currentVersion: '1.0.19',
      platform: 'linux',
      arch: 'x64',
      execPath: binPath,
      patchCacheDir: cacheDir,
      isCompiledBinary: true,
      fetchImpl: makeMock({}),
    });
    assert.equal(res1.method, 'gzip');
    assert.equal(res1.sha256_verified, true);
    assert.deepEqual(fs.readFileSync(binPath), newBin);

    // 2. Corrupt .gz falls back cleanly to raw binary
    fs.writeFileSync(binPath, oldBin);
    const res2 = await runSelfUpdate({
      currentVersion: '1.0.19',
      platform: 'linux',
      arch: 'x64',
      execPath: binPath,
      patchCacheDir: cacheDir,
      isCompiledBinary: true,
      fetchImpl: makeMock({ corruptGz: true, includePatch: false }),
    });
    assert.equal(res2.method, 'raw');
    assert.equal(res2.sha256_verified, true);
    assert.deepEqual(fs.readFileSync(binPath), newBin);

    // 3. --full skips delta patching completely
    fs.writeFileSync(binPath, oldBin);
    const fullSeen: string[] = [];
    const res3 = await runSelfUpdate({
      currentVersion: '1.0.19',
      full: true,
      platform: 'linux',
      arch: 'x64',
      execPath: binPath,
      patchCacheDir: cacheDir,
      isCompiledBinary: true,
      fetchImpl: makeMock({ seen: fullSeen }),
    });
    assert.equal(res3.method, 'gzip');
    assert.equal(fullSeen.some((u) => u.endsWith('.patch')), false, '--full must never fetch .patch');
    assert.equal(fullSeen.some((u) => u.includes('/releases?per_page=')), false);

    // 4. Chain depth > MAX_STABLE_CHAIN_DEPTH falls back to .gz
    fs.writeFileSync(binPath, oldBin);
    const res4 = await runSelfUpdate({
      currentVersion: '1.0.8',
      platform: 'linux',
      arch: 'x64',
      execPath: binPath,
      patchCacheDir: cacheDir,
      isCompiledBinary: true,
      fetchImpl: makeMock({ chainTooLong: true }),
    });
    assert.equal(res4.method, 'gzip');

    // 5. Patch exceeding SIZE_THRESHOLD_RATIO falls back to .gz
    fs.writeFileSync(binPath, oldBin);
    const tooBigSeen: string[] = [];
    const res5 = await runSelfUpdate({
      currentVersion: '1.0.19',
      platform: 'linux',
      arch: 'x64',
      execPath: binPath,
      patchCacheDir: cacheDir,
      isCompiledBinary: true,
      fetchImpl: makeMock({ patchTooBig: true, seen: tooBigSeen }),
    });
    assert.equal(res5.method, 'gzip');
    assert.equal(tooBigSeen.some((u) => u.endsWith('.patch')), false, 'over-budget patch must not download');

    // 6. Non-compiled dev runtime refuses in-place install cleanly
    await assert.rejects(
      () =>
        runSelfUpdate({
          currentVersion: '1.0.19',
          platform: 'linux',
          arch: 'x64',
          execPath: binPath,
          isCompiledBinary: false,
          fetchImpl: makeMock({}),
        }),
      /Running from source runtime/
    );

    // 7. Missing .gz falls back directly to raw
    fs.writeFileSync(binPath, oldBin);
    const res7 = await runSelfUpdate({
      currentVersion: '1.0.19',
      platform: 'linux',
      arch: 'x64',
      execPath: binPath,
      isCompiledBinary: true,
      fetchImpl: makeMock({ includePatch: false, includeGz: false }),
    });
    assert.equal(res7.method, 'raw');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('installPreparedBinaryAtomically performs safe Windows .exe -> .old rename swap', () => {
  const dir = makeTmpDir();
  try {
    const exePath = path.join(dir, 'mirrorgram.exe');
    const newPath = path.join(dir, 'mirrorgram.exe.new');
    fs.writeFileSync(exePath, 'OLD_EXE_CONTENT');
    fs.writeFileSync(newPath, 'NEW_EXE_CONTENT');

    installPreparedBinaryAtomically(exePath, newPath, 'win32');
    assert.equal(fs.readFileSync(exePath, 'utf8'), 'NEW_EXE_CONTENT');
    assert.equal(fs.readFileSync(`${exePath}.old`, 'utf8'), 'OLD_EXE_CONTENT');
    assert.equal(fs.existsSync(newPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
