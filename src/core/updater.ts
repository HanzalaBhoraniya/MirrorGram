import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  createStepTracker,
  formatBytes,
  withSpinner,
  type ProgressBaseOptions,
} from './progress.ts';

export const UPDATE_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const UPDATE_CHECK_TIMEOUT_MS = 1500; // 1.5 seconds max network wait

export const GITHUB_REPO_OWNER = 'HanzalaBhoraniya';
export const GITHUB_REPO_NAME = 'MirrorGram';
export const GITHUB_RELEASES_LATEST_URL = `https://api.github.com/repos/${GITHUB_REPO_OWNER}/${GITHUB_REPO_NAME}/releases/latest`;

export interface GitHubReleaseAsset {
  name: string;
  browser_download_url: string;
  size?: number;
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

export function computeBufferSha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function isStandaloneCompiledBinary(execPath: string = process.execPath): boolean {
  const base = path.basename(execPath).toLowerCase();
  if (['node', 'node.exe', 'bun', 'bun.exe', 'tsx', 'tsx.cmd', 'deno', 'deno.exe'].includes(base)) {
    return false;
  }
  return base.includes('mirrorgram');
}

/**
 * Atomically replaces a binary on disk. On Windows, renames the active `.exe` to `.exe.old`
 * first to bypass Windows file-locking on running executables.
 */
export function replaceBinaryAtomically(
  execPath: string,
  newBinaryBytes: Buffer,
  platform: NodeJS.Platform = process.platform
): void {
  const target = path.resolve(execPath);
  const tmpNew = `${target}.new`;
  fs.writeFileSync(tmpNew, newBinaryBytes, { mode: 0o755 });
  if (platform !== 'win32') {
    try {
      fs.chmodSync(tmpNew, 0o755);
    } catch {
      // ignore chmod errors on filesystems without POSIX permissions
    }
  }

  if (platform === 'win32') {
    const backupOld = `${target}.old`;
    if (fs.existsSync(backupOld)) {
      fs.rmSync(backupOld, { force: true });
    }
    if (fs.existsSync(target)) {
      fs.renameSync(target, backupOld);
    }
    fs.renameSync(tmpNew, target);
  } else {
    fs.renameSync(tmpNew, target);
  }
}

export async function runSelfUpdate(options: {
  currentVersion: string;
  checkOnly?: boolean;
  dryRun?: boolean;
  force?: boolean;
  platform?: NodeJS.Platform;
  arch?: string;
  execPath?: string;
  fetchImpl?: typeof fetch;
  /** Optional live progress display options (strictly stderr, silenced when json: true). */
  progress?: ProgressBaseOptions | false;
}): Promise<UpdateResult> {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const execPath = options.execPath ?? process.execPath;
  const assetName = resolvePlatformAssetName(platform, arch);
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
    const response = await fetchFn(GITHUB_RELEASES_LATEST_URL, {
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
      message: `MirrorGram v${options.currentVersion} is already up to date (latest: v${latestVersion}).`,
    };
  }

  if (options.checkOnly || options.dryRun) {
    return {
      ok: true,
      current_version: options.currentVersion,
      latest_version: latestVersion,
      update_available: updateAvailable,
      updated: false,
      check_only: Boolean(options.checkOnly),
      dry_run: Boolean(options.dryRun),
      asset_name: assetName,
      download_url: binaryAsset?.browser_download_url || null,
      release_url: release.html_url || null,
      sha256_verified: false,
      exec_path: execPath,
      message: updateAvailable
        ? `Update available: v${options.currentVersion} → v${latestVersion} (${assetName}).`
        : `Would force-reinstall v${latestVersion} (${assetName}).`,
    };
  }

  if (!binaryAsset?.browser_download_url) {
    throw new Error(
      `Release v${latestVersion} does not contain a prebuilt asset named "${assetName}".`
    );
  }

  if (!isStandaloneCompiledBinary(execPath)) {
    throw new Error(
      `Running from source runtime (${path.basename(execPath)}). ` +
        `Update via \`git pull && npm install\` or download ${binaryAsset.browser_download_url}.`
    );
  }

  // Fetch expected SHA-256 checksums if published alongside the release
  let expectedSha: string | null = null;
  if (checksumAsset?.browser_download_url) {
    const sumRes = await fetchFn(checksumAsset.browser_download_url, {
      headers: { 'User-Agent': `MirrorGram-CLI/${options.currentVersion}` },
    });
    if (sumRes.ok) {
      const sums = parseSha256Sums(await sumRes.text());
      expectedSha = sums.get(assetName) || null;
    }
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
      : typeof binaryAsset.size === 'number' && binaryAsset.size > 0
        ? binaryAsset.size
        : 0;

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
