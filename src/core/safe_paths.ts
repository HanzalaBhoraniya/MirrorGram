import fs from 'fs';
import os from 'os';
import path from 'path';
import { CliExitError } from './output.ts';

export const MAX_INSPECTED_SUBFOLDERS = 50;

export const SKIPPED_DIR_NAMES: ReadonlySet<string> = new Set([
  '$recycle.bin',
  'system volume information',
  'node_modules',
  '.git',
  '.svn',
  '.hg',
  '__pycache__',
  '.ds_store',
  'thumbs.db',
  'recovery',
  'msocache',
]);

const WINDOWS_RESERVED_BASENAME_RE =
  /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

const WINDOWS_ILLEGAL_CHARS_RE = /[<>"|?*]/;

export type SafePathErrorCode =
  | 'INVALID_PATH'
  | 'NULL_BYTE'
  | 'RESERVED_NAME'
  | 'TRAVERSAL'
  | 'PROTECTED_PATH'
  | 'FILE_COLLISION'
  | 'NOT_WRITABLE';

export interface QuickFolderRoot {
  label: string;
  path: string;
  exists: boolean;
  writable: boolean;
  freeSpaceGB: number | null;
}

export interface SafeFolderRootsResult {
  mode: 'roots';
  roots: QuickFolderRoot[];
  note: string;
}

export interface SafeFolderInspectionResult {
  mode: 'folder';
  ok: boolean;
  path: string;
  exists: boolean;
  writable: boolean;
  freeBytes: number | null;
  freeSpaceGB: number | null;
  freeSizeHuman: string;
  protected: boolean;
  fileCount: number;
  subfolderCount: number;
  subfolders: string[];
  subfoldersTruncated: boolean;
  error?: string;
  code?: SafePathErrorCode;
}

export type InspectSafeFolderOutput = SafeFolderRootsResult | SafeFolderInspectionResult;

export interface EnsureOutputDirResult {
  ok: boolean;
  dryRun?: boolean;
  path: string;
  exists: boolean;
  created: boolean;
  wouldCreate: boolean;
  writable: boolean;
  freeBytes: number | null;
  freeSpaceGB: number | null;
  freeSizeHuman: string;
  error?: string;
  code?: SafePathErrorCode;
}

export type ValidateOutputDirResult =
  | { ok: true; resolvedPath: string; isWindowsStyle: boolean }
  | { ok: false; code: SafePathErrorCode; error: string };

function formatSizeHuman(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let unit = 0;
  while (val >= 1024 && unit < units.length - 1) {
    val /= 1024;
    unit++;
  }
  return `${val >= 10 || unit === 0 ? val.toFixed(1) : val.toFixed(2)} ${units[unit]}`;
}

function bytesToFreeSpaceGB(bytes: number | null): number | null {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return null;
  return Math.round((bytes / (1024 * 1024 * 1024)) * 100) / 100;
}

export function isWindowsPathLike(rawPath: string): boolean {
  return /^[A-Za-z]:(?:[\\/]|$)/.test(rawPath.trim()) || rawPath.trim().startsWith('\\\\');
}

export function expandHomePath(rawPath: string, homeDir: string = os.homedir()): string {
  const trimmed = String(rawPath || '').trim();
  if (trimmed === '~') return homeDir;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(homeDir, trimmed.slice(2));
  }
  return trimmed;
}

function hasNullOrControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 0 || (code < 0x20 && code !== 0x09)) return true;
  }
  return false;
}

const PROTECTED_POSIX_EXACT: ReadonlySet<string> = new Set([
  '/',
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/system',
  '/library',
  '/proc',
  '/sys',
  '/dev',
  '/boot',
  '/root',
]);

const PROTECTED_POSIX_PREFIXES: readonly string[] = [
  '/etc/',
  '/usr/',
  '/bin/',
  '/sbin/',
  '/system/',
  '/library/',
  '/proc/',
  '/sys/',
  '/dev/',
  '/boot/',
];

const PROTECTED_WIN_PREFIXES: readonly string[] = [
  '\\windows',
  '\\program files',
  '\\program files (x86)',
  '\\programdata',
  '\\system volume information',
  '\\$recycle.bin',
  '\\boot',
  '\\recovery',
];

/**
 * Checks whether a normalized path targets a filesystem root or protected OS directory.
 * Evaluates both Windows-style paths (even when running on Linux/macOS CI) and POSIX paths.
 */
export function checkProtectedSystemPath(
  resolvedPath: string,
  platform: NodeJS.Platform = process.platform
): string | null {
  const trimmed = String(resolvedPath || '').trim();
  if (!trimmed) return 'Path is empty.';

  if (isWindowsPathLike(trimmed) || platform === 'win32') {
    const winNorm = path.win32.normalize(trimmed.replace(/\//g, '\\'));
    // Drive root itself (e.g. C:\ or D:\)
    if (/^[A-Za-z]:\\?$/.test(winNorm)) {
      return `Refusing to use drive root "${winNorm}" directly as an output folder.`;
    }
    const withoutDrive = winNorm.replace(/^[A-Za-z]:/, '').replace(/\\+$/, '').toLowerCase();
    for (const prefix of PROTECTED_WIN_PREFIXES) {
      if (withoutDrive === prefix || withoutDrive.startsWith(`${prefix}\\`)) {
        return `Refusing protected Windows system directory "${winNorm}".`;
      }
    }
    return null;
  }

  const posixNorm = path.posix.normalize(trimmed.replace(/\\/g, '/'));
  const cleanPosix = posixNorm.length > 1 ? posixNorm.replace(/\/+$/, '') : posixNorm;
  const lower = cleanPosix.toLowerCase();

  if (PROTECTED_POSIX_EXACT.has(lower)) {
    return `Refusing protected system directory "${posixNorm}".`;
  }
  for (const prefix of PROTECTED_POSIX_PREFIXES) {
    if (lower.startsWith(prefix)) {
      return `Refusing protected system directory "${posixNorm}".`;
    }
  }
  return null;
}

/**
 * Validates and normalizes an output directory path across Windows, macOS/Linux, and Termux.
 * Blocks null bytes, control chars, Windows reserved device names, baseDir escapes, and OS dirs.
 */
export function validateOutputDirectoryPath(
  rawPath: string,
  options: {
    baseDir?: string;
    cwd?: string;
    homeDir?: string;
    platform?: NodeJS.Platform;
  } = {}
): ValidateOutputDirResult {
  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? os.homedir();

  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, code: 'INVALID_PATH', error: 'Folder path must be a non-empty string.' };
  }
  if (rawPath.includes('\0') || hasNullOrControlChars(rawPath)) {
    return { ok: false, code: 'NULL_BYTE', error: 'Folder path contains invalid null or control characters.' };
  }

  const expanded = expandHomePath(rawPath, homeDir);
  const windowsStyle = isWindowsPathLike(expanded) || platform === 'win32';

  if (windowsStyle) {
    const winRaw = expanded.replace(/\//g, '\\');
    // Check malformed drive prefix or illegal chars after drive letter
    const driveBody = /^[A-Za-z]:/.test(winRaw) ? winRaw.slice(2) : winRaw;
    if (WINDOWS_ILLEGAL_CHARS_RE.test(driveBody) || driveBody.includes(':')) {
      return {
        ok: false,
        code: 'INVALID_PATH',
        error: `Folder path "${rawPath}" contains characters disallowed on Windows.`,
      };
    }
    const segments = driveBody.split('\\').filter(Boolean);
    for (const seg of segments) {
      if (seg === '.' || seg === '..') continue;
      const trimmedSeg = seg.trim();
      if (!trimmedSeg || WINDOWS_RESERVED_BASENAME_RE.test(trimmedSeg)) {
        return {
          ok: false,
          code: 'RESERVED_NAME',
          error: `Folder path segment "${seg}" is a reserved Windows device name.`,
        };
      }
      if (/[. ]$/.test(seg)) {
        return {
          ok: false,
          code: 'INVALID_PATH',
          error: `Folder path segment "${seg}" ends with a trailing dot or space.`,
        };
      }
    }

    const resolvedWin = /^[A-Za-z]:\\/.test(winRaw)
      ? path.win32.normalize(winRaw)
      : /^[A-Za-z]:$/.test(winRaw)
        ? `${winRaw}\\`
        : path.win32.resolve(cwd.replace(/\//g, '\\'), winRaw);

    if (options.baseDir) {
      const baseNorm = path.win32.resolve(options.baseDir.replace(/\//g, '\\'));
      const rel = path.win32.relative(baseNorm, resolvedWin);
      if (rel.startsWith('..') || path.win32.isAbsolute(rel)) {
        return {
          ok: false,
          code: 'TRAVERSAL',
          error: `Folder path "${rawPath}" escapes allowed base directory "${baseNorm}".`,
        };
      }
    }

    const protectedReason = checkProtectedSystemPath(resolvedWin, 'win32');
    if (protectedReason) {
      return { ok: false, code: 'PROTECTED_PATH', error: protectedReason };
    }

    return { ok: true, resolvedPath: resolvedWin, isWindowsStyle: true };
  }

  // POSIX path handling (macOS, Linux, Termux)
  const resolved = path.resolve(cwd, expanded);

  if (options.baseDir) {
    const baseNorm = path.resolve(cwd, expandHomePath(options.baseDir, homeDir));
    const rel = path.relative(baseNorm, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return {
        ok: false,
        code: 'TRAVERSAL',
        error: `Folder path "${rawPath}" escapes allowed base directory "${baseNorm}".`,
      };
    }
  }

  const protectedReason = checkProtectedSystemPath(resolved, platform);
  if (protectedReason) {
    return { ok: false, code: 'PROTECTED_PATH', error: protectedReason };
  }

  return { ok: true, resolvedPath: resolved, isWindowsStyle: false };
}

function findNearestExistingParent(targetPath: string): string {
  let current = path.resolve(targetPath);
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return current;
    current = parent;
  }
  return path.resolve('.');
}

function getFreeBytesForExistingPath(existingPath: string): number | null {
  if (typeof fs.statfsSync !== 'function') return null;
  try {
    const stats = fs.statfsSync(existingPath);
    const bavail = Number(stats.bavail);
    const bsize = Number(stats.bsize);
    if (Number.isFinite(bavail) && Number.isFinite(bsize) && bavail >= 0 && bsize > 0) {
      return bavail * bsize;
    }
  } catch {
    return null;
  }
  return null;
}

function probeSingleRoot(label: string, rootPath: string): QuickFolderRoot | null {
  try {
    if (!fs.existsSync(rootPath)) return null;
    const st = fs.statSync(rootPath);
    if (!st.isDirectory()) return null;
    let writable = false;
    try {
      fs.accessSync(rootPath, fs.constants.W_OK);
      writable = true;
    } catch {
      writable = false;
    }
    const freeBytes = getFreeBytesForExistingPath(rootPath);
    return {
      label,
      path: rootPath,
      exists: true,
      writable,
      freeSpaceGB: bytesToFreeSpaceGB(freeBytes),
    };
  } catch {
    return null;
  }
}

/**
 * Returns quick destination roots (`cwd`, `Desktop`, `Downloads`, `Documents`,
 * available Windows drive roots, or Termux shared storage if present).
 */
export function getQuickFolderRoots(
  options: {
    cwd?: string;
    homeDir?: string;
    platform?: NodeJS.Platform;
  } = {}
): QuickFolderRoot[] {
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const roots: QuickFolderRoot[] = [];
  const seen = new Set<string>();

  const pushIfValid = (label: string, candidate: string) => {
    const key = platform === 'win32' ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) return;
    const probed = probeSingleRoot(label, candidate);
    if (probed) {
      seen.add(key);
      roots.push(probed);
    }
  };

  pushIfValid('cwd', path.resolve(cwd));
  pushIfValid('Desktop', path.join(homeDir, 'Desktop'));
  pushIfValid('Downloads', path.join(homeDir, 'Downloads'));
  pushIfValid('Documents', path.join(homeDir, 'Documents'));

  if (platform === 'win32') {
    for (let code = 65; code <= 90; code++) {
      const letter = String.fromCharCode(code);
      pushIfValid(`Drive ${letter}:`, `${letter}:\\`);
    }
  } else {
    // Termux / Android shared storage when present
    pushIfValid('Termux Shared Storage', path.join(homeDir, 'storage', 'shared'));
    if (process.env.TERMUX_VERSION || fs.existsSync('/data/data/com.termux')) {
      pushIfValid('Android Storage', '/sdcard');
    }
  }

  return roots;
}

/**
 * Tier-1 read-only folder inspection. STRICTLY metadata only:
 * - Omitted / "roots" / "shortcuts" returns quick roots.
 * - Provided path returns existence, writable status, freeSpaceGB, counts, and
 *   non-hidden subdirectory names ONLY (NEVER reads file contents or returns filenames/dotfiles).
 */
export function inspectSafeFolder(
  rawPath?: string,
  options: {
    listSubfolders?: boolean;
    maxSubfolders?: number;
    cwd?: string;
    homeDir?: string;
    platform?: NodeJS.Platform;
  } = {}
): InspectSafeFolderOutput {
  const cleaned = String(rawPath ?? '').trim();
  if (!cleaned || /^(?:roots?|shortcuts?)$/i.test(cleaned)) {
    return {
      mode: 'roots',
      roots: getQuickFolderRoots({
        cwd: options.cwd,
        homeDir: options.homeDir,
        platform: options.platform,
      }),
      note: 'Metadata only. Pass a specific path to inspect subfolders, writable status, and free space.',
    };
  }

  if (cleaned.includes('\0') || hasNullOrControlChars(cleaned)) {
    return {
      mode: 'folder',
      ok: false,
      path: cleaned,
      exists: false,
      writable: false,
      freeBytes: null,
      freeSpaceGB: null,
      freeSizeHuman: 'unknown',
      protected: false,
      fileCount: 0,
      subfolderCount: 0,
      subfolders: [],
      subfoldersTruncated: false,
      code: 'NULL_BYTE',
      error: 'Folder path contains invalid null or control characters.',
    };
  }

  const platform = options.platform ?? process.platform;
  const cwd = options.cwd ?? process.cwd();
  const homeDir = options.homeDir ?? os.homedir();
  const expanded = expandHomePath(cleaned, homeDir);
  const resolved = path.resolve(cwd, expanded);
  const protectedReason = checkProtectedSystemPath(cleaned, platform) || checkProtectedSystemPath(resolved, platform);

  let exists = false;
  let isFileCollision = false;
  try {
    if (fs.existsSync(resolved)) {
      const st = fs.statSync(resolved);
      exists = st.isDirectory();
      isFileCollision = !st.isDirectory();
    }
  } catch {
    exists = false;
  }

  const checkedPath = exists ? resolved : findNearestExistingParent(resolved);
  let writable = false;
  let error: string | undefined;
  let code: SafePathErrorCode | undefined;

  if (protectedReason) {
    writable = false;
    error = protectedReason;
    code = 'PROTECTED_PATH';
  } else if (isFileCollision) {
    writable = false;
    error = `Path "${resolved}" already exists and is a file, not a directory.`;
    code = 'FILE_COLLISION';
  } else {
    try {
      fs.accessSync(checkedPath, fs.constants.W_OK);
      writable = true;
    } catch (err) {
      writable = false;
      const errCode = (err as { code?: string })?.code;
      error = errCode
        ? `Folder parent "${checkedPath}" is not writable (${errCode}).`
        : `Folder parent "${checkedPath}" is not writable.`;
      code = 'NOT_WRITABLE';
    }
  }

  const freeBytes = getFreeBytesForExistingPath(checkedPath);
  const freeSpaceGB = bytesToFreeSpaceGB(freeBytes);

  const listSubfolders = options.listSubfolders !== false;
  const maxSubfolders = Math.max(
    1,
    Math.min(MAX_INSPECTED_SUBFOLDERS, options.maxSubfolders ?? MAX_INSPECTED_SUBFOLDERS)
  );
  let fileCount = 0;
  let subfolderCount = 0;
  const subfolders: string[] = [];
  let subfoldersTruncated = false;

  if (exists && !protectedReason) {
    try {
      const entries = fs.readdirSync(resolved, { withFileTypes: true });
      for (const entry of entries) {
        const name = entry.name;
        const lower = name.toLowerCase();
        if (entry.isDirectory()) {
          if (name.startsWith('.') || SKIPPED_DIR_NAMES.has(lower)) continue;
          subfolderCount++;
          if (listSubfolders) {
            if (subfolders.length < maxSubfolders) {
              subfolders.push(name);
            } else {
              subfoldersTruncated = true;
            }
          }
        } else {
          // Count files strictly as an integer — NEVER store or return filenames
          fileCount++;
        }
      }
      subfolders.sort((a, b) => a.localeCompare(b));
    } catch {
      // Unreadable directory: keep metadata we already gathered safely
    }
  }

  return {
    mode: 'folder',
    ok: !protectedReason && !isFileCollision,
    path: resolved,
    exists,
    writable,
    freeBytes,
    freeSpaceGB,
    freeSizeHuman: freeBytes !== null ? formatSizeHuman(freeBytes) : 'unknown',
    protected: Boolean(protectedReason),
    fileCount,
    subfolderCount,
    subfolders,
    subfoldersTruncated,
    ...(error ? { error } : {}),
    ...(code ? { code } : {}),
  };
}

/**
 * Tier-2 safe directory creator strictly intended for MirrorGram output folders.
 * Rejects protected system paths, null bytes, reserved names, baseDir escapes, and file collisions.
 * Respects `dryRun` without touching disk.
 */
export function ensureSafeOutputDir(
  rawPath: string,
  options: {
    dryRun?: boolean;
    baseDir?: string;
    cwd?: string;
    homeDir?: string;
    platform?: NodeJS.Platform;
  } = {}
): EnsureOutputDirResult {
  const validation = validateOutputDirectoryPath(rawPath, options);
  if (!validation.ok) {
    return {
      ok: false,
      ...(options.dryRun ? { dryRun: true } : {}),
      path: String(rawPath || ''),
      exists: false,
      created: false,
      wouldCreate: false,
      writable: false,
      freeBytes: null,
      freeSpaceGB: null,
      freeSizeHuman: 'unknown',
      code: validation.code,
      error: validation.error,
    };
  }

  const resolvedPath = validation.resolvedPath;
  const isCrossPlatformWinPath =
    validation.isWindowsStyle && process.platform !== 'win32';

  if (isCrossPlatformWinPath) {
    // Valid Windows path inspected/dry-run on non-Windows host (e.g. unit test / dry-run preview)
    return {
      ok: true,
      ...(options.dryRun ? { dryRun: true } : {}),
      path: resolvedPath,
      exists: false,
      created: false,
      wouldCreate: true,
      writable: true,
      freeBytes: null,
      freeSpaceGB: null,
      freeSizeHuman: 'unknown',
    };
  }

  let exists = false;
  let isFileCollision = false;
  try {
    if (fs.existsSync(resolvedPath)) {
      const st = fs.statSync(resolvedPath);
      exists = st.isDirectory();
      isFileCollision = !st.isDirectory();
    }
  } catch {
    exists = false;
  }

  if (isFileCollision) {
    return {
      ok: false,
      ...(options.dryRun ? { dryRun: true } : {}),
      path: resolvedPath,
      exists: false,
      created: false,
      wouldCreate: false,
      writable: false,
      freeBytes: null,
      freeSpaceGB: null,
      freeSizeHuman: 'unknown',
      code: 'FILE_COLLISION',
      error: `Path "${resolvedPath}" already exists and is a file, not a directory.`,
    };
  }

  const checkedPath = exists ? resolvedPath : findNearestExistingParent(resolvedPath);
  let writable = false;
  try {
    fs.accessSync(checkedPath, fs.constants.W_OK);
    writable = true;
  } catch (err) {
    const errCode = (err as { code?: string })?.code;
    return {
      ok: false,
      ...(options.dryRun ? { dryRun: true } : {}),
      path: resolvedPath,
      exists,
      created: false,
      wouldCreate: false,
      writable: false,
      freeBytes: getFreeBytesForExistingPath(checkedPath),
      freeSpaceGB: bytesToFreeSpaceGB(getFreeBytesForExistingPath(checkedPath)),
      freeSizeHuman: 'unknown',
      code: 'NOT_WRITABLE',
      error: errCode
        ? `Destination parent "${checkedPath}" is not writable (${errCode}).`
        : `Destination parent "${checkedPath}" is not writable.`,
    };
  }

  let created = false;
  if (!exists && !options.dryRun) {
    fs.mkdirSync(resolvedPath, { recursive: true });
    exists = true;
    created = true;
  }

  const finalCheckPath = exists ? resolvedPath : checkedPath;
  const freeBytes = getFreeBytesForExistingPath(finalCheckPath);
  const freeSpaceGB = bytesToFreeSpaceGB(freeBytes);

  return {
    ok: true,
    ...(options.dryRun ? { dryRun: true } : {}),
    path: resolvedPath,
    exists,
    created,
    wouldCreate: !exists && Boolean(options.dryRun),
    writable,
    freeBytes,
    freeSpaceGB,
    freeSizeHuman: freeBytes !== null ? formatSizeHuman(freeBytes) : 'unknown',
  };
}

/**
 * Validates and ensures an output directory exists (respecting dry-run),
 * throwing `CliExitError` with exit code 2 on unsafe/unwritable paths.
 */
export function ensureOutputDirOrThrow(
  rawPath: string,
  options: {
    dryRun?: boolean;
    baseDir?: string;
    cwd?: string;
    homeDir?: string;
    platform?: NodeJS.Platform;
  } = {}
): EnsureOutputDirResult {
  const res = ensureSafeOutputDir(rawPath, options);
  if (!res.ok) {
    throw new CliExitError(res.error || `Invalid output directory "${rawPath}".`, 2);
  }
  return res;
}
