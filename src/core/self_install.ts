import * as p from '@clack/prompts';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const RUNTIME_EXES = new Set([
  'node.exe',
  'bun.exe',
  'tsx.exe',
  'deno.exe',
  'powershell.exe',
  'pwsh.exe',
  'cmd.exe',
]);

/**
 * Returns true when running as a standalone compiled Windows executable
 * (i.e. ends with `.exe` and is not `node.exe`, `bun.exe`, etc.).
 */
export function isCompiledWindowsExecutable(
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform !== 'win32') return false;
  const trimmed = String(execPath || '').trim();
  if (!trimmed) return false;
  const base = path.win32.basename(trimmed).toLowerCase();
  if (!base.endsWith('.exe')) return false;
  return !RUNTIME_EXES.has(base);
}

/**
 * Returns the user-local Windows installation bin directory:
 * `%LOCALAPPDATA%\MirrorGram\bin`.
 */
export function getWindowsInstallBinDir(localAppData?: string): string {
  const base =
    (localAppData && localAppData.trim()) ||
    (process.env.LOCALAPPDATA && process.env.LOCALAPPDATA.trim()) ||
    path.win32.join(os.homedir(), 'AppData', 'Local');
  return path.win32.join(base, 'MirrorGram', 'bin');
}

/**
 * Silently removes any leftover `*.exe.old` files from the executable's directory
 * (created during Windows in-place self-updates). Never throws.
 */
export function cleanupOldWindowsBinaries(execPath: string = process.execPath): string[] {
  const removed: string[] = [];
  if (!execPath) return removed;

  const dir = path.dirname(path.resolve(execPath));
  try {
    const entries = fs.readdirSync(dir);
    for (const entry of entries) {
      if (!entry.toLowerCase().endsWith('.exe.old')) continue;
      const fullPath = path.join(dir, entry);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        fs.rmSync(fullPath, { force: true });
        removed.push(fullPath);
      } catch {
        // Silently ignore locked or inaccessible .exe.old files
      }
    }
  } catch {
    // Ignore directory read errors
  }
  return removed;
}

function normalizeWinPathForCompare(pStr: string): string {
  return String(pStr || '')
    .trim()
    .replace(/\//g, '\\')
    .replace(/\\+$/, '')
    .toLowerCase();
}

export function isPathInDownloads(execPath: string): boolean {
  const norm = normalizeWinPathForCompare(execPath);
  return norm.includes('\\downloads\\');
}

/**
 * Determines whether to prompt the user to self-install MirrorGram into
 * `%LOCALAPPDATA%\MirrorGram\bin` and User PATH.
 */
export function shouldOfferWindowsSelfInstall(options: {
  execPath?: string;
  platform?: NodeJS.Platform;
  localAppData?: string;
  isInteractiveTty?: boolean;
  argv?: string[];
} = {}): boolean {
  const execPath = options.execPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  if (!isCompiledWindowsExecutable(execPath, platform)) {
    return false;
  }

  const isTty =
    options.isInteractiveTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (!isTty) {
    return false;
  }

  const argv = options.argv ?? process.argv.slice(2);
  const skipFlags = new Set([
    '-y',
    '--yes',
    '--json',
    '--dry-run',
    '-v',
    '--version',
    '-h',
    '--help',
    '-U',
    '--update',
  ]);
  if (argv.some((arg) => skipFlags.has(arg))) {
    return false;
  }

  const execDir = normalizeWinPathForCompare(path.win32.dirname(execPath));
  const installDir = normalizeWinPathForCompare(getWindowsInstallBinDir(options.localAppData));
  if (execDir === installDir) {
    return false;
  }

  return true;
}

/**
 * Adds a directory to the Windows current User `Path` environment variable
 * without requiring Administrator UAC, passing the target path via an env var
 * to prevent shell injection.
 */
function addWindowsUserPathDefault(binDir: string): boolean {
  const psScript = [
    '$dir = $env:MIRRORGRAM_INSTALL_BIN_DIR',
    'if (-not $dir) { exit 1 }',
    '$norm = $dir.TrimEnd("\\")',
    '$cur = [Environment]::GetEnvironmentVariable("Path", "User")',
    'if (-not $cur) { $cur = "" }',
    '$parts = @($cur -split ";" | Where-Object { $_ -and $_.Trim() -ne "" })',
    '$exists = $false',
    'foreach ($item in $parts) {',
    '  if ($item.Trim().TrimEnd("\\").Equals($norm, [System.StringComparison]::OrdinalIgnoreCase)) { $exists = $true; break }',
    '}',
    'if (-not $exists) {',
    '  $next = if ($parts.Count -gt 0) { ($parts -join ";") + ";" + $norm } else { $norm }',
    '  [Environment]::SetEnvironmentVariable("Path", $next, "User")',
    '  Write-Output "ADDED"',
    '} else {',
    '  Write-Output "EXISTS"',
    '}',
  ].join('\n');

  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
    {
      env: { ...process.env, MIRRORGRAM_INSTALL_BIN_DIR: binDir },
      encoding: 'utf8',
      timeout: 10_000,
    }
  );

  if (res.status !== 0) {
    throw new Error(
      `Failed to update Windows User PATH: ${(res.stderr || res.stdout || 'PowerShell exited with error').trim()}`
    );
  }
  return (res.stdout || '').includes('ADDED');
}

/**
 * Copies the running executable into `%LOCALAPPDATA%\MirrorGram\bin\mirrorgram.exe`
 * and registers that directory in the current User's Windows PATH.
 */
export function installExecutableToWindowsPath(options: {
  execPath?: string;
  localAppData?: string;
  targetBinDir?: string;
  addPathRunner?: (binDir: string) => boolean;
} = {}): { targetExe: string; binDir: string; pathAdded: boolean } {
  const execPath = path.resolve(options.execPath ?? process.execPath);
  const binDir = options.targetBinDir
    ? path.resolve(options.targetBinDir)
    : getWindowsInstallBinDir(options.localAppData);

  fs.mkdirSync(binDir, { recursive: true });

  const targetExe = path.join(binDir, 'mirrorgram.exe');
  const tmpCopy = `${targetExe}.new`;

  if (path.resolve(targetExe).toLowerCase() !== execPath.toLowerCase()) {
    fs.copyFileSync(execPath, tmpCopy);
    if (fs.existsSync(targetExe)) {
      const oldExe = `${targetExe}.old`;
      try {
        fs.rmSync(oldExe, { force: true });
      } catch {
        // ignore
      }
      try {
        fs.renameSync(targetExe, oldExe);
      } catch {
        fs.rmSync(targetExe, { force: true });
      }
    }
    fs.renameSync(tmpCopy, targetExe);
  }

  const addPath = options.addPathRunner ?? addWindowsUserPathDefault;
  const pathAdded = addPath(binDir);

  // Also append to the current process PATH so child processes immediately see it
  const currentPath = process.env.PATH || process.env.Path || '';
  const alreadyPresent = currentPath
    .split(path.delimiter)
    .some((entry) => normalizeWinPathForCompare(entry) === normalizeWinPathForCompare(binDir));
  if (!alreadyPresent) {
    const nextEnvPath = currentPath ? `${binDir}${path.delimiter}${currentPath}` : binDir;
    process.env.PATH = nextEnvPath;
    if (process.platform === 'win32') {
      process.env.Path = nextEnvPath;
    }
  }

  return { targetExe, binDir, pathAdded };
}

/**
 * Runs on CLI startup:
 * 1. On compiled Windows executables, silently removes leftover `*.exe.old` files.
 * 2. If double-clicked / run from outside `%LOCALAPPDATA%\MirrorGram\bin` in an
 *    interactive TTY without `--yes` / `--json`, offers one-click PATH installation.
 */
export async function runWindowsStartupSelfInstallCheck(
  argv: string[] = process.argv.slice(2)
): Promise<void> {
  if (!isCompiledWindowsExecutable()) {
    return;
  }

  // Always clean up stale .exe.old artifacts from previous self-updates
  cleanupOldWindowsBinaries(process.execPath);

  if (!shouldOfferWindowsSelfInstall({ argv })) {
    return;
  }

  const locationHint = isPathInDownloads(process.execPath)
    ? 'Detected MirrorGram running from your Downloads folder.'
    : 'MirrorGram is not yet installed in your User PATH.';

  p.log.info(locationHint);
  const confirmed = await p.confirm({
    message:
      "Install MirrorGram to your PC PATH so you can run 'mirrorgram' from any terminal?",
    initialValue: true,
  });

  if (p.isCancel(confirmed) || !confirmed) {
    return;
  }

  try {
    const result = installExecutableToWindowsPath();
    p.log.success(
      `Installed MirrorGram to ${result.targetExe}${
        result.pathAdded ? ` and added ${result.binDir} to your User PATH.` : '.'
      }`
    );
    p.log.info("Open a new terminal anytime and run 'mirrorgram'.");
  } catch (err) {
    p.log.warn(
      `Self-install skipped: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}
