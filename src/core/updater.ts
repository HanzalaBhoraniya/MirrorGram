import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import {
  SIZE_THRESHOLD_RATIO,
  githubReleaseSource,
  makeCache,
  resolveAndApply,
  type DeltaUnavailableReason,
  type GitHubRelease,
  type ProgressEvent,
} from 'binpatch';
import {
  createByteProgress,
  createStepTracker,
  formatBytes,
  withSpinner,
  type ByteProgressHandle,
  type ProgressBaseOptions,
} from './progress.ts';

export const UPDATE_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const UPDATE_CHECK_TIMEOUT_MS = 1500; // 1.5 seconds max network wait

export const GITHUB_REPO_OWNER = 'HanzalaBhoraniya';
export const GITHUB_REPO_NAME = 'MirrorGram';
export const GITHUB_RELEASES_API_URL = `https://api.github.com/repos/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases`;
export const GITHUB_RELEASES_LATEST_URL = `${GITHUB_RELEASES_API_URL}/latest`;

export type UpdateMethod = 'delta' | 'gzip' | 'raw' | 'none';

export interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
  digest?: string;
}

export interface GitHubReleasePayload {
  tag_name: string;
  name?: string;
  html_url?: string;
  published_at?: string;
  assets?: GitHubReleaseAsset[];
}

export interface UpdateResult {
  ok: boolean;
  current_version: string;
  latest_version: string;
  update_available: boolean;
  updated: boolean;
  check_only: boolean;
  dry_run: boolean;
  asset_name: string;
  download_url: string | null;
  release_url: string | null;
  sha256_verified: boolean;
  exec_path: string;
  message: string;
  method?: UpdateMethod;
  downloaded_bytes?: number;
  full_size_bytes?: number;
  saved_bytes?: number;
  chain_length?: number;
  fallback_reason?: string | null;
}

/**
 * Parses a semver version string (e.g. `v1.4.2`, `1.4.2-beta.1`) into numeric `[major, minor, patch]`.
 */
export function parseSemver(raw: string): [number, number, number] {
  const cleaned = String(raw || '').trim().replace(/^v/i, '').split(/[-+]/)[0];
  const parts = cleaned.split('.').map((p) => Number(p));
  if (parts.length < 1 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Invalid semantic version string: "${raw}"`);
  }
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

/**
 * Compares two semantic version strings (`a` vs `b`).
 * Returns `-1` if `a < b`, `0` if equal, or `1` if `a > b`.
 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] < pb[i]) return -1;
    if (pa[i] > pb[i]) return 1;
  }
  return 0;
}

function normalizeTagV(version: string): string {
  const trimmed = String(version || '').trim();
  if (!trimmed) return '';
  return /^v/i.test(trimmed) ? `v${trimmed.slice(1)}` : `v${trimmed}`;
}

/**
 * Selects the release binary filename matching the host OS and CPU architecture.
 */
export function resolvePlatformAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  isTermux: boolean = Boolean(process.env.TERMUX_VERSION || process.env.PREFIX?.includes('com.termux'))
): string {
  if (platform === 'win32') {
    return 'mirrorgram-windows-x64.exe';
  }
  if (platform === 'darwin') {
    return 'mirrorgram-macos-arm64';
  }
  if (platform === 'android' || (platform === 'linux' && (isTermux || arch === 'arm64'))) {
    return 'mirrorgram-android-arm64';
  }
  if (platform === 'linux') {
    return 'mirrorgram-linux-x64';
  }
  throw new Error(`Unsupported platform for prebuilt binaries: ${platform}/${arch}`);
}

/**
 * Parses a standard `SHA256SUMS.txt` file (`<hex>  <filename>`) into a filename -> hex map.
 */
export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (match) {
      map.set(path.basename(match[2].trim()), match[1].toLowerCase());
    }
  }
  return map;
}

export function extractDigestHex(digest?: string | null): string | null {
  if (!digest) return null;
  const match = String(digest).trim().match(/^sha256:([a-fA-F0-9]{64})$/);
  return match ? match[1].toLowerCase() : null;
}

export function computeBufferSha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export async function computeFileSha256(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Detects whether the current process is executing from a `bun build --compile` virtual filesystem.
 */
export function isCompiledBunBinary(bunMain?: string): boolean {
  const mainPath =
    bunMain !== undefined
      ? bunMain
      : (globalThis as { Bun?: { main?: unknown } }).Bun?.main;
  if (typeof mainPath !== 'string' || !mainPath) return false;
  const norm = mainPath.replace(/\\/g, '/').toLowerCase();
  return norm.startsWith('/$bunfs/') || norm.startsWith('b:/~bun/');
}

export function isStandaloneCompiledBinary(execPath: string = process.execPath): boolean {
  if (isCompiledBunBinary()) return true;
  const base = path.basename(execPath).toLowerCase();
  if (['node', 'node.exe', 'bun', 'bun.exe', 'tsx', 'tsx.cmd', 'deno', 'deno.exe'].includes(base)) {
    return false;
  }
  return base.includes('mirrorgram');
}

function safeUnlink(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Atomically installs an already-written, SHA-256-verified temp binary (`.new`) over `execPath`.
 * On Windows, renames the active `.exe` to `.exe.old` first to bypass file-locking.
 */
export function installPreparedBinaryAtomically(
  execPath: string,
  preparedPath: string,
  platform: NodeJS.Platform = process.platform
): void {
  const target = path.resolve(execPath);
  const src = path.resolve(preparedPath);
  if (platform !== 'win32') {
    try {
      fs.chmodSync(src, 0o755);
    } catch {
      // ignore chmod errors on filesystems without POSIX permissions
    }
  }

  try {
    if (platform === 'win32') {
      const backupOld = `${target}.old`;
      let backupTarget = backupOld;
      if (fs.existsSync(backupOld)) {
        try {
          fs.rmSync(backupOld, { force: true });
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (code === 'ENOENT') {
            backupTarget = backupOld;
          } else if (
            code === 'EFAULT' ||
            code === 'EBUSY' ||
            code === 'EPERM' ||
            code === 'EACCES'
          ) {
            // Stale/locked .old file on Windows — keep updating using a unique fallback backup name
            backupTarget = `${target}.old.${Date.now()}`;
          } else {
            throw err;
          }
        }
      }
      if (fs.existsSync(target)) {
        try {
          fs.renameSync(target, backupTarget);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if (
            backupTarget === backupOld &&
            (code === 'EEXIST' ||
              code === 'EPERM' ||
              code === 'EBUSY' ||
              code === 'EFAULT' ||
              code === 'EACCES')
          ) {
            backupTarget = `${target}.old.${Date.now()}`;
            fs.renameSync(target, backupTarget);
          } else {
            throw err;
          }
        }
      }
      fs.renameSync(src, target);
    } else {
      fs.renameSync(src, target);
    }
  } catch (err) {
    safeUnlink(src);
    throw err;
  }
}

/**
 * Atomically replaces a binary on disk from an in-memory Buffer. On Windows, renames the active
 * `.exe` to `.exe.old` first to bypass Windows file-locking on running executables.
 */
export function replaceBinaryAtomically(
  execPath: string,
  newBinaryBytes: Buffer,
  platform: NodeJS.Platform = process.platform
): void {
  const target = path.resolve(execPath);
  const tmpNew = `${target}.new`;
  fs.writeFileSync(tmpNew, newBinaryBytes, { mode: 0o755 });
  installPreparedBinaryAtomically(target, tmpNew, platform);
}

export function getPatchCacheDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): string {
  return path.join(path.dirname(getUpdateCachePath(platform, env, homeDir)), 'patch-cache');
}

function writeFallbackNote(progressOpts: ProgressBaseOptions | null, text: string): void {
  if (!progressOpts || progressOpts.json) return;
  const stream = progressOpts.stream ?? process.stderr;
  try {
    stream.write(`  Note: ${text}\n`);
  } catch {
    // Cosmetic note must never fail an update
  }
}

async function streamDownloadToFile(params: {
  response: Response;
  destPath: string;
  decompressGzip: boolean;
  onCompressedBytes?: (bytes: number) => void;
}): Promise<{ downloadedBytes: number; writtenBytes: number; sha256: string }> {
  const { response, destPath, decompressGzip, onCompressedBytes } = params;
  const hash = crypto.createHash('sha256');
  let downloadedBytes = 0;
  let writtenBytes = 0;

  const reader =
    response.body && typeof response.body.getReader === 'function'
      ? response.body.getReader()
      : null;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const fileOut = fs.createWriteStream(destPath, { mode: 0o755 });
    const gunzip = decompressGzip ? zlib.createGunzip() : null;
    const sink: NodeJS.WritableStream = gunzip ?? fileOut;

    fileOut.on('error', fail);
    if (gunzip) {
      gunzip.on('error', (err) => {
        fileOut.destroy();
        fail(err);
      });
      gunzip.on('data', (chunk: Buffer) => {
        hash.update(chunk);
        writtenBytes += chunk.length;
      });
      gunzip.pipe(fileOut);
    }

    fileOut.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve();
    });

    const pump = async () => {
      try {
        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
            downloadedBytes += buf.length;
            onCompressedBytes?.(downloadedBytes);
            if (!gunzip) {
              hash.update(buf);
              writtenBytes += buf.length;
            }
            const ok = sink.write(buf);
            if (!ok) {
              await new Promise<void>((res) => sink.once('drain', () => res()));
            }
          }
        } else {
          const buf = Buffer.from(await response.arrayBuffer());
          downloadedBytes += buf.length;
          onCompressedBytes?.(downloadedBytes);
          if (buf.length > 0) {
            if (!gunzip) {
              hash.update(buf);
              writtenBytes += buf.length;
            }
            sink.write(buf);
          }
        }
        sink.end();
      } catch (err) {
        if (gunzip) gunzip.destroy();
        fileOut.destroy();
        fail(err);
      }
    };

    void pump();
  });

  return {
    downloadedBytes,
    writtenBytes,
    sha256: hash.digest('hex'),
  };
}

function makeDeltaFetchWrapper(params: {
  fetchFn: typeof fetch;
  targetTag: string;
  binaryName: string;
  expectedSha: string | null;
}): typeof fetch {
  const { fetchFn, targetTag, binaryName, expectedSha } = params;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const res = await fetchFn(input, init);
    const urlStr = String(input);
    if (!expectedSha || !res.ok || !urlStr.includes('/releases')) {
      return res;
    }
    const contentType = res.headers?.get?.('content-type') || '';
    if (!contentType.includes('json') && !urlStr.includes('per_page=')) {
      return res;
    }
    try {
      const payload = (await res.json()) as unknown;
      if (Array.isArray(payload)) {
        const patched = (payload as GitHubRelease[]).map((rel) => {
          if (rel?.tag_name !== targetTag || !Array.isArray(rel.assets)) return rel;
          return {
            ...rel,
            assets: rel.assets.map((asset) => {
              if (asset.name === binaryName && !asset.digest) {
                return { ...asset, digest: `sha256:${expectedSha}` };
              }
              return asset;
            }),
          };
        });
        return new Response(JSON.stringify(patched), {
          status: res.status,
          statusText: res.statusText,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(payload), {
        status: res.status,
        statusText: res.statusText,
        headers: { 'Content-Type': 'application/json' },
      });
    } catch {
      return res;
    }
  }) as typeof fetch;
}

function describeUnavailableReason(reason: DeltaUnavailableReason | string): string {
  switch (reason) {
    case 'no_patches':
      return 'No delta patch available for this version jump';
    case 'too_long':
      return 'Skipped delta patch (too many intermediate releases)';
    case 'over_budget':
      return 'Skipped delta patch (patch larger than compressed download)';
    case 'malformed_chain':
      return 'Delta patch chain incomplete or incompatible';
    case 'network':
      return 'Delta patch download failed';
    default:
      return String(reason);
  }
}

export async function runSelfUpdate(options: {
  currentVersion: string;
  checkOnly?: boolean;
  dryRun?: boolean;
  force?: boolean;
  /** Skip binary delta patching and download the full release (.gz fallback to raw). */
  full?: boolean;
  platform?: NodeJS.Platform;
  arch?: string;
  execPath?: string;
  fetchImpl?: typeof fetch;
  /** Override GitHub Releases listing API URL (for tests). */
  releasesUrl?: string;
  /** Override offline patch cache directory (for tests). */
  patchCacheDir?: string;
  /** Override standalone binary detection (for tests). */
  isCompiledBinary?: boolean;
  /** Optional live progress display options (strictly stderr, silenced when json: true). */
  progress?: ProgressBaseOptions | false;
}): Promise<UpdateResult> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const execPath = options.execPath ?? process.execPath;
  const assetName = resolvePlatformAssetName(platform, arch);
  const gzAssetName = `${assetName}.gz`;
  const patchAssetName = `${assetName}.patch`;
  const releasesApiUrl = options.releasesUrl ?? GITHUB_RELEASES_API_URL;
  const releasesLatestUrl = `${releasesApiUrl}/latest`;
  const compiled = options.isCompiledBinary ?? isStandaloneCompiledBinary(execPath);
  const progressOpts = options.progress && typeof options.progress === 'object' ? options.progress : null;
  const showFullSteps = Boolean(progressOpts) && !options.checkOnly && !options.dryRun;
  const tracker = showFullSteps
    ? createStepTracker(
        [
          'Checking latest GitHub release',
          `Downloading ${assetName}`,
          'Verifying SHA-256 & installing',
        ],
        progressOpts!
      )
    : null;

  const fetchRelease = async () => {
    const response = await fetchFn(releasesLatestUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `MirrorGram-CLI/${options.currentVersion}`,
      },
    });

    if (!response.ok) {
      throw new Error(
        `Failed to query GitHub Releases (${response.status} ${response.statusText}).`
      );
    }

    const payload = (await response.json()) as GitHubReleasePayload;
    if (!payload?.tag_name) {
      throw new Error('GitHub Releases API returned an invalid payload (missing tag_name).');
    }
    return payload;
  };

  const release = tracker
    ? await tracker.runSpinnerStep(0, 'Checking latest GitHub release...', fetchRelease)
    : progressOpts
      ? await withSpinner('Checking GitHub Releases...', fetchRelease, progressOpts)
      : await fetchRelease();

  const latestVersion = release.tag_name.replace(/^v/i, '');
  const updateAvailable = compareSemver(options.currentVersion, latestVersion) < 0;
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const binaryAsset = assets.find((a) => a.name === assetName);
  const gzAsset = assets.find((a) => a.name === gzAssetName);
  const patchAsset = assets.find((a) => a.name === patchAssetName);
  const checksumAsset = assets.find((a) => a.name === 'SHA256SUMS.txt');

  if (!updateAvailable && !options.force) {
    return {
      ok: true,
      current_version: options.currentVersion,
      latest_version: latestVersion,
      update_available: false,
      updated: false,
      check_only: Boolean(options.checkOnly),
      dry_run: Boolean(options.dryRun),
      asset_name: assetName,
      download_url: binaryAsset?.browser_download_url || null,
      release_url: release.html_url || null,
      sha256_verified: false,
      exec_path: execPath,
      method: 'none',
      message: `MirrorGram v${options.currentVersion} is already up to date (latest: v${latestVersion}).`,
    };
  }

  const rawSize = typeof binaryAsset?.size === 'number' && binaryAsset.size > 0 ? binaryAsset.size : 0;
  const gzSize = typeof gzAsset?.size === 'number' && gzAsset.size > 0 ? gzAsset.size : 0;
  const patchSize = typeof patchAsset?.size === 'number' && patchAsset.size > 0 ? patchAsset.size : 0;

  if (options.checkOnly || options.dryRun) {
    const canDelta =
      !options.full &&
      compiled &&
      Boolean(patchAsset?.browser_download_url) &&
      Boolean(gzAsset?.browser_download_url) &&
      (gzSize <= 0 || patchSize <= gzSize * SIZE_THRESHOLD_RATIO);

    const plannedMethod: UpdateMethod = canDelta
      ? 'delta'
      : gzAsset?.browser_download_url
        ? 'gzip'
        : 'raw';
    const estDownload =
      plannedMethod === 'delta'
        ? patchSize
        : plannedMethod === 'gzip'
          ? gzSize
          : rawSize;
    const sizeNote =
      plannedMethod === 'delta' && estDownload > 0
        ? `, delta ~${formatBytes(estDownload)}${rawSize > 0 ? ` vs ${formatBytes(rawSize)} full` : ''}`
        : plannedMethod === 'gzip' && estDownload > 0
          ? `, gzipped ${formatBytes(estDownload)}${rawSize > 0 ? ` vs ${formatBytes(rawSize)} raw` : ''}`
          : estDownload > 0
            ? `, ${formatBytes(estDownload)}`
            : '';

    return {
      ok: true,
      current_version: options.currentVersion,
      latest_version: latestVersion,
      update_available: updateAvailable,
      updated: false,
      check_only: Boolean(options.checkOnly),
      dry_run: Boolean(options.dryRun),
      asset_name: assetName,
      download_url:
        (plannedMethod === 'delta'
          ? patchAsset?.browser_download_url
          : plannedMethod === 'gzip'
            ? gzAsset?.browser_download_url
            : binaryAsset?.browser_download_url) ||
        binaryAsset?.browser_download_url ||
        null,
      release_url: release.html_url || null,
      sha256_verified: false,
      exec_path: execPath,
      method: plannedMethod,
      ...(estDownload > 0 ? { downloaded_bytes: estDownload } : {}),
      ...(rawSize > 0 ? { full_size_bytes: rawSize } : {}),
      ...(rawSize > 0 && estDownload > 0 ? { saved_bytes: Math.max(0, rawSize - estDownload) } : {}),
      message: updateAvailable
        ? `Update available: v${options.currentVersion} → v${latestVersion} (${assetName}${sizeNote}, via ${plannedMethod}).`
        : `Would force-reinstall v${latestVersion} (${assetName}${sizeNote}, via ${plannedMethod}).`,
    };
  }

  if (!binaryAsset?.browser_download_url && !gzAsset?.browser_download_url) {
    throw new Error(
      `Release v${latestVersion} does not contain a prebuilt asset named "${assetName}".`
    );
  }

  if (!compiled) {
    throw new Error(
      `Running from source runtime (${path.basename(execPath)}). ` +
        `Update via \`git pull && npm install\` or download ${binaryAsset?.browser_download_url || gzAsset?.browser_download_url}.`
    );
  }

  // Fetch expected SHA-256 checksums if published alongside the release
  let expectedSha: string | null = null;
  if (checksumAsset?.browser_download_url) {
    try {
      const sumRes = await fetchFn(checksumAsset.browser_download_url, {
        headers: { 'User-Agent': `MirrorGram-CLI/${options.currentVersion}` },
      });
      if (sumRes.ok) {
        const sums = parseSha256Sums(await sumRes.text());
        expectedSha = sums.get(assetName) || null;
      }
    } catch {
      // Fall back to GitHub asset digest below if available
    }
  }
  if (!expectedSha && binaryAsset?.digest) {
    expectedSha = extractDigestHex(binaryAsset.digest);
  }

  const targetPath = path.resolve(execPath);
  const tmpNewPath = `${targetPath}.new`;
  let fallbackReason: string | null = null;

  // --- Tier 1: Binary delta patching via binpatch (TRDIFF10 / bsdiff + zstd) ---
  const shouldTryDelta =
    !options.full &&
    updateAvailable &&
    fs.existsSync(targetPath) &&
    Boolean(patchAsset?.browser_download_url) &&
    Boolean(gzAsset?.browser_download_url);

  if (shouldTryDelta) {
    const cacheDir = options.patchCacheDir ?? getPatchCacheDir();
    const cache = makeCache(cacheDir);
    const applyBarRef: { current: ByteProgressHandle | null } = { current: null };
    let unavailableCode: DeltaUnavailableReason | null = null;

    try {
      safeUnlink(tmpNewPath);
      const source = githubReleaseSource({
        releasesUrl: releasesApiUrl,
        binaryName: assetName,
        userAgent: `MirrorGram-CLI/${options.currentVersion}`,
        fetch: makeDeltaFetchWrapper({
          fetchFn,
          targetTag: release.tag_name,
          binaryName: assetName,
          expectedSha,
        }),
      });

      const deltaResult = await resolveAndApply({
        source,
        currentVersion: normalizeTagV(options.currentVersion),
        targetVersion: release.tag_name,
        oldPath: targetPath,
        destPath: tmpNewPath,
        cache,
        telemetry: {
          onUnavailable: (reason) => {
            unavailableCode = reason;
          },
        },
        onProgress: (ev: ProgressEvent) => {
          if (!tracker) return;
          if (ev.type === 'phase' && ev.phase === 'apply') {
            applyBarRef.current = tracker.createByteStep(1, `Patching ${assetName}`, 0, {
              spotlight: true,
              headerLine: `[2/3] Applying delta patch for ${assetName}`,
            });
          } else if (ev.type === 'bytes' && ev.phase === 'apply') {
            if (applyBarRef.current) {
              if (ev.total && ev.total > 0) applyBarRef.current.setTotal(ev.total);
              applyBarRef.current.update(ev.written);
            }
          } else if (ev.type === 'done' && ev.phase === 'apply') {
            applyBarRef.current?.finish(`[2/3] Applied delta patch for ${assetName}`);
            applyBarRef.current = null;
          }
        },
      });

      if (deltaResult) {
        // Double-check against SHA256SUMS.txt if present (belt-and-suspenders)
        const verifyBar = tracker
          ? tracker.createByteStep(2, 'Verifying SHA-256 & installing', 1)
          : null;
        let actualSha = deltaResult.sha256;
        if (expectedSha) {
          actualSha = await computeFileSha256(tmpNewPath);
          if (actualSha !== expectedSha) {
            verifyBar?.fail('SHA-256 mismatch after delta patch');
            throw new Error(
              `SHA-256 mismatch after delta patch (expected ${expectedSha}, got ${actualSha}).`
            );
          }
        }
        const finalStatSize = fs.statSync(tmpNewPath).size;
        installPreparedBinaryAtomically(targetPath, tmpNewPath, platform);
        await cache.clear().catch(() => {});

        const fullSizeBytes = rawSize > 0 ? rawSize : finalStatSize;
        const savedBytes = Math.max(0, fullSizeBytes - deltaResult.patchBytes);
        verifyBar?.update(1);
        verifyBar?.finish(
          `[3/3] Updated v${options.currentVersion} → v${latestVersion} via delta patch (${formatBytes(deltaResult.patchBytes)} downloaded, saved ${formatBytes(savedBytes)})`
        );

        return {
          ok: true,
          current_version: options.currentVersion,
          latest_version: latestVersion,
          update_available: updateAvailable,
          updated: true,
          check_only: false,
          dry_run: false,
          asset_name: assetName,
          download_url: patchAsset!.browser_download_url,
          release_url: release.html_url || null,
          sha256_verified: true,
          exec_path: execPath,
          method: 'delta',
          downloaded_bytes: deltaResult.patchBytes,
          full_size_bytes: fullSizeBytes,
          saved_bytes: savedBytes,
          chain_length: deltaResult.chainLength,
          fallback_reason: null,
          message: `Updated v${options.currentVersion} → v${latestVersion} via delta patch (${formatBytes(deltaResult.patchBytes)} downloaded, saved ${formatBytes(savedBytes)}).`,
        };
      }

      fallbackReason = unavailableCode ?? 'no_patches';
      writeFallbackNote(
        progressOpts,
        `${describeUnavailableReason(fallbackReason)} — falling back to full download.`
      );
    } catch (err) {
      applyBarRef.current?.fail(err instanceof Error ? err.message : String(err));
      safeUnlink(tmpNewPath);
      await cache.clear().catch(() => {});
      fallbackReason = err instanceof Error ? err.message : String(err);
      writeFallbackNote(
        progressOpts,
        `Delta patch failed (${fallbackReason}) — falling back to full download.`
      );
    }
  } else if (options.full) {
    fallbackReason = 'full_flag';
  }

  // --- Tier 2: Compressed .gz full-download fallback ---
  if (gzAsset?.browser_download_url) {
    let dlBar: ByteProgressHandle | null = null;
    try {
      safeUnlink(tmpNewPath);
      const gzRes = await fetchFn(gzAsset.browser_download_url, {
        headers: { 'User-Agent': `MirrorGram-CLI/${options.currentVersion}` },
      });
      if (!gzRes.ok) {
        throw new Error(`HTTP ${gzRes.status} ${gzRes.statusText}`);
      }
      const contentLengthHeader =
        typeof gzRes.headers?.get === 'function' ? Number(gzRes.headers.get('content-length')) : NaN;
      const expectedGzBytes =
        Number.isFinite(contentLengthHeader) && contentLengthHeader > 0
          ? contentLengthHeader
          : gzSize;

      dlBar = tracker
        ? tracker.createByteStep(1, gzAssetName, expectedGzBytes, {
            spotlight: true,
            headerLine: `[2/3] Downloading ${gzAssetName}`,
          })
        : null;

      const { downloadedBytes, writtenBytes, sha256 } = await streamDownloadToFile({
        response: gzRes,
        destPath: tmpNewPath,
        decompressGzip: true,
        onCompressedBytes: (n) => dlBar?.update(n),
      });

      if (writtenBytes === 0) {
        throw new Error(`Decompressed binary ${assetName} was empty.`);
      }
      dlBar?.finish(`[2/3] Downloaded ${gzAssetName} (${formatBytes(downloadedBytes)})`);
      dlBar = null;

      let sha256Verified = false;
      const verifyBar = tracker
        ? tracker.createByteStep(2, 'Verifying SHA-256 & installing', writtenBytes)
        : null;
      if (expectedSha) {
        if (sha256 !== expectedSha) {
          verifyBar?.fail('SHA-256 mismatch');
          throw new Error(
            `SHA-256 verification failed for ${assetName} from ${gzAssetName} (expected ${expectedSha}, got ${sha256}).`
          );
        }
        sha256Verified = true;
      }

      installPreparedBinaryAtomically(targetPath, tmpNewPath, platform);
      const fullSizeBytes = rawSize > 0 ? rawSize : writtenBytes;
      const savedBytes = Math.max(0, fullSizeBytes - downloadedBytes);
      verifyBar?.update(writtenBytes);
      verifyBar?.finish(
        `[3/3] Updated v${options.currentVersion} -> v${latestVersion} via gzip (${formatBytes(downloadedBytes)} downloaded${savedBytes > 0 ? `, saved ${formatBytes(savedBytes)}` : ''})${sha256Verified ? ' (SHA-256 verified)' : ''}`
      );

      return {
        ok: true,
        current_version: options.currentVersion,
        latest_version: latestVersion,
        update_available: updateAvailable,
        updated: true,
        check_only: false,
        dry_run: false,
        asset_name: assetName,
        download_url: gzAsset.browser_download_url,
        release_url: release.html_url || null,
        sha256_verified: sha256Verified,
        exec_path: execPath,
        method: 'gzip',
        downloaded_bytes: downloadedBytes,
        full_size_bytes: fullSizeBytes,
        saved_bytes: savedBytes,
        fallback_reason: fallbackReason,
        message: `Updated MirrorGram v${options.currentVersion} → v${latestVersion} via compressed download (${formatBytes(downloadedBytes)}${savedBytes > 0 ? `, saved ${formatBytes(savedBytes)}` : ''})${sha256Verified ? ' (SHA-256 verified)' : ''}.`,
      };
    } catch (err) {
      dlBar?.fail(err instanceof Error ? err.message : String(err));
      safeUnlink(tmpNewPath);
      const gzErrMsg = err instanceof Error ? err.message : String(err);
      if (!binaryAsset?.browser_download_url) {
        throw new Error(`Failed to install from ${gzAssetName}: ${gzErrMsg}`);
      }
      fallbackReason = gzErrMsg;
      writeFallbackNote(
        progressOpts,
        `Compressed download failed (${gzErrMsg}) — falling back to raw binary.`
      );
    }
  }

  // --- Tier 3: Raw uncompressed binary download fallback ---
  if (!binaryAsset?.browser_download_url) {
    throw new Error(`Release v${latestVersion} does not contain a usable asset for "${assetName}".`);
  }

  const binRes = await fetchFn(binaryAsset.browser_download_url, {
    headers: { 'User-Agent': `MirrorGram-CLI/${options.currentVersion}` },
  });
  if (!binRes.ok) {
    throw new Error(
      `Failed to download release binary ${assetName} (${binRes.status} ${binRes.statusText}).`
    );
  }

  const contentLengthHeader =
    typeof binRes.headers?.get === 'function' ? Number(binRes.headers.get('content-length')) : NaN;
  const expectedTotalBytes =
    Number.isFinite(contentLengthHeader) && contentLengthHeader > 0
      ? contentLengthHeader
      : rawSize;

  const dlBar = tracker
    ? tracker.createByteStep(1, assetName, expectedTotalBytes, {
        spotlight: true,
        headerLine: `[2/3] Downloading ${assetName}`,
      })
    : null;

  let binBuf: Buffer;
  try {
    const reader =
      binRes.body && typeof binRes.body.getReader === 'function'
        ? binRes.body.getReader()
        : null;
    if (reader) {
      const chunks: Uint8Array[] = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength > 0) {
          chunks.push(value);
          received += value.byteLength;
          dlBar?.update(received);
        }
      }
      binBuf = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
    } else {
      binBuf = Buffer.from(await binRes.arrayBuffer());
      dlBar?.update(binBuf.length);
    }

    if (binBuf.length === 0) {
      throw new Error(`Downloaded binary ${assetName} was empty.`);
    }
    dlBar?.finish(`[2/3] Downloaded ${assetName} (${formatBytes(binBuf.length)})`);
  } catch (err) {
    dlBar?.fail(err instanceof Error ? err.message : String(err));
    throw err;
  }

  let sha256Verified = false;
  const verifyBar = tracker
    ? tracker.createByteStep(2, 'Verifying SHA-256 & installing', binBuf.length)
    : null;
  try {
    if (expectedSha) {
      const hasher = crypto.createHash('sha256');
      const chunkSize = 256 * 1024;
      for (let offset = 0; offset < binBuf.length; offset += chunkSize) {
        const slice = binBuf.subarray(offset, Math.min(offset + chunkSize, binBuf.length));
        hasher.update(slice);
        verifyBar?.update(Math.min(offset + chunkSize, binBuf.length));
      }
      const actualSha = hasher.digest('hex');
      if (actualSha !== expectedSha) {
        throw new Error(
          `SHA-256 verification failed for ${assetName} (expected ${expectedSha}, got ${actualSha}). Aborting update.`
        );
      }
      sha256Verified = true;
    } else {
      verifyBar?.update(binBuf.length);
    }

    replaceBinaryAtomically(execPath, binBuf, platform);
    verifyBar?.finish(
      `[3/3] Updated v${options.currentVersion} -> v${latestVersion}${
        sha256Verified ? ' (SHA-256 verified)' : ''
      }`
    );
  } catch (err) {
    verifyBar?.fail(err instanceof Error ? err.message : String(err));
    throw err;
  }

  return {
    ok: true,
    current_version: options.currentVersion,
    latest_version: latestVersion,
    update_available: updateAvailable,
    updated: true,
    check_only: false,
    dry_run: false,
    asset_name: assetName,
    download_url: binaryAsset.browser_download_url,
    release_url: release.html_url || null,
    sha256_verified: sha256Verified,
    exec_path: execPath,
    method: 'raw',
    downloaded_bytes: binBuf.length,
    full_size_bytes: binBuf.length,
    saved_bytes: 0,
    fallback_reason: fallbackReason,
    message: `Updated MirrorGram v${options.currentVersion} → v${latestVersion}${
      sha256Verified ? ' (SHA-256 verified)' : ''
    }.`,
  };
}

export interface UpdateCacheEntry {
  checked_at: number;
  latest_version: string;
  release_url?: string | null;
}

export interface CachedUpdateNotice {
  current_version: string;
  latest_version: string;
  update_available: boolean;
  release_url: string | null;
  from_cache: boolean;
}

/**
 * Returns the platform-appropriate update check cache path:
 * - Windows: `%LOCALAPPDATA%\MirrorGram\update-cache.json`
 * - Linux/macOS/Termux: `~/.mirrorgram/update-cache.json`
 */
export function getUpdateCachePath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): string {
  if (platform === 'win32') {
    const localAppData =
      (env.LOCALAPPDATA && env.LOCALAPPDATA.trim()) ||
      path.win32.join(homeDir, 'AppData', 'Local');
    return path.win32.join(localAppData, 'MirrorGram', 'update-cache.json');
  }
  return path.join(homeDir, '.mirrorgram', 'update-cache.json');
}

export function readUpdateCache(cachePath: string = getUpdateCachePath()): UpdateCacheEntry | null {
  try {
    if (!fs.existsSync(cachePath)) return null;
    const raw = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Partial<UpdateCacheEntry>;
    if (
      typeof raw?.checked_at !== 'number' ||
      !Number.isFinite(raw.checked_at) ||
      typeof raw?.latest_version !== 'string' ||
      !raw.latest_version.trim()
    ) {
      return null;
    }
    return {
      checked_at: raw.checked_at,
      latest_version: raw.latest_version.trim().replace(/^v/i, ''),
      release_url: typeof raw.release_url === 'string' ? raw.release_url : null,
    };
  } catch {
    return null;
  }
}

export function writeUpdateCache(
  entry: UpdateCacheEntry,
  cachePath: string = getUpdateCachePath()
): void {
  try {
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, `${JSON.stringify(entry, null, 2)}\n`, 'utf8');
  } catch {
    // Never fail CLI startup on read-only filesystems
  }
}

/**
 * Non-blocking 24-hour cached GitHub Release update check with a strict 1.5-second
 * network timeout. Never throws — returns `null` when offline or timed out.
 */
export async function checkForCachedUpdate(options: {
  currentVersion: string;
  cachePath?: string;
  ttlMs?: number;
  timeoutMs?: number;
  now?: number;
  fetchImpl?: typeof fetch;
}): Promise<CachedUpdateNotice | null> {
  const cachePath = options.cachePath ?? getUpdateCachePath();
  const ttlMs = options.ttlMs ?? UPDATE_CACHE_TTL_MS;
  const timeoutMs = options.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS;
  const now = options.now ?? Date.now();
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  const cached = readUpdateCache(cachePath);
  if (cached && now - cached.checked_at >= 0 && now - cached.checked_at < ttlMs) {
    try {
      const updateAvailable = compareSemver(options.currentVersion, cached.latest_version) < 0;
      return {
        current_version: options.currentVersion,
        latest_version: cached.latest_version,
        update_available: updateAvailable,
        release_url: cached.release_url ?? null,
        from_cache: true,
      };
    } catch {
      // Fall through to refresh corrupt semver cache
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchFn(GITHUB_RELEASES_LATEST_URL, {
      signal: controller.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `MirrorGram-CLI/${options.currentVersion}`,
      },
    });
    if (!response.ok) return null;

    const release = (await response.json()) as GitHubReleasePayload;
    if (!release?.tag_name) return null;

    const latestVersion = release.tag_name.replace(/^v/i, '').trim();
    const updateAvailable = compareSemver(options.currentVersion, latestVersion) < 0;

    writeUpdateCache(
      {
        checked_at: now,
        latest_version: latestVersion,
        release_url: release.html_url || null,
      },
      cachePath
    );

    return {
      current_version: options.currentVersion,
      latest_version: latestVersion,
      update_available: updateAvailable,
      release_url: release.html_url || null,
      from_cache: false,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
