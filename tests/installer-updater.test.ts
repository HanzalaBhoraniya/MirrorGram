import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildLauncherDomainOptions, runInteractiveUpdateFlow } from '../src/cli.ts';
import {
  cleanupOldWindowsBinaries,
  getWindowsInstallBinDir,
  installExecutableToWindowsPath,
  isCompiledWindowsExecutable,
  shouldOfferWindowsSelfInstall,
} from '../src/core/self_install.ts';
import {
  checkForCachedUpdate,
  getUpdateCachePath,
  readUpdateCache,
  UPDATE_CACHE_TTL_MS,
  writeUpdateCache,
} from '../src/core/updater.ts';

const REPO_ROOT = process.cwd();

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('landing/install.sh passes bash syntax check and maps Linux, macOS, and Termux assets with SHA-256 verification', () => {
  const shPath = path.join(REPO_ROOT, 'landing', 'install.sh');
  assert.equal(fs.existsSync(shPath), true, 'landing/install.sh must exist');

  // Verify bash syntax using `bash -n`
  const syntax = spawnSync('bash', ['-n', shPath], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, `install.sh syntax error: ${syntax.stderr}`);

  const script = fs.readFileSync(shPath, 'utf8');
  assert.match(script, /https:\/\/api\.github\.com\/repos\/\$\{REPO_OWNER\}\/\$\{REPO_NAME\}\/releases\/latest/);
  assert.match(script, /HanzalaBhoraniya/);
  assert.match(script, /MirrorGram/);
  assert.match(script, /com\.termux/);
  assert.match(script, /mirrorgram-linux-x64/);
  assert.match(script, /mirrorgram-macos-arm64/);
  assert.match(script, /mirrorgram-android-arm64/);
  assert.match(script, /SHA256SUMS\.txt/);
  assert.match(script, /sha256sum/);
  assert.match(script, /shasum -a 256/);
  assert.match(script, /chmod \+x/);
  assert.match(script, /\.bashrc/);
  assert.match(script, /\.zshrc/);
  assert.match(script, /--version/);
  // Clear HTTP error handling (no silent curl -f exits)
  assert.match(script, /%\{http_code\}/);
  assert.match(script, /HTTP 404/);
  assert.match(script, /rate limit/i);
  assert.match(script, /does not contain a matching binary asset/);
});

test('landing/install.ps1 has valid structure, verifies SHA-256, installs to LOCALAPPDATA without Admin UAC, and updates User PATH', () => {
  const ps1Path = path.join(REPO_ROOT, 'landing', 'install.ps1');
  assert.equal(fs.existsSync(ps1Path), true, 'landing/install.ps1 must exist');

  const script = fs.readFileSync(ps1Path, 'utf8');

  // Basic structural brace balance check
  const openBraces = (script.match(/\{/g) || []).length;
  const closeBraces = (script.match(/\}/g) || []).length;
  assert.equal(openBraces, closeBraces, 'install.ps1 curly braces must be balanced');

  assert.match(script, /https:\/\/api\.github\.com\/repos\/\$RepoOwner\/\$RepoName\/releases\/latest/);
  assert.match(script, /mirrorgram-windows-x64\.exe/);
  assert.match(script, /SHA256SUMS\.txt/);
  assert.match(script, /Get-FileHash[\s\S]*-Algorithm\s+SHA256/);
  assert.match(script, /\$env:LOCALAPPDATA/);
  assert.match(script, /MirrorGram\\bin/);
  assert.match(script, /\[Environment\]::SetEnvironmentVariable\('Path',\s*\$NewUserPath,\s*'User'\)/);
  assert.match(script, /\$env:Path\s*=/);
  assert.match(script, /--version/);
  // Clear red HTTP error handling
  assert.match(script, /HTTP 404/);
  assert.match(script, /rate limit/i);
  assert.match(script, /does not contain a matching binary asset/);
  assert.match(script, /-ForegroundColor Red/);
  // Must NOT request Admin elevation / UAC
  assert.doesNotMatch(script, /#Requires\s+-RunAsAdministrator/i);
  assert.doesNotMatch(script, /'Machine'/);
});

test('Windows self-install detects compiled .exe, cleans *.exe.old files, gates prompts, and installs to target bin dir', () => {
  // Executable detection
  assert.equal(
    isCompiledWindowsExecutable('C:\\Users\\Demo\\Downloads\\mirrorgram-windows-x64.exe', 'win32'),
    true
  );
  assert.equal(isCompiledWindowsExecutable('C:\\Program Files\\nodejs\\node.exe', 'win32'), false);
  assert.equal(isCompiledWindowsExecutable('C:\\Users\\Demo\\.bun\\bin\\bun.exe', 'win32'), false);
  assert.equal(isCompiledWindowsExecutable('/usr/local/bin/mirrorgram', 'linux'), false);

  // Target bin dir resolution
  assert.equal(
    getWindowsInstallBinDir('C:\\Users\\Demo\\AppData\\Local'),
    'C:\\Users\\Demo\\AppData\\Local\\MirrorGram\\bin'
  );

  // Prompt gating
  assert.equal(
    shouldOfferWindowsSelfInstall({
      execPath: 'C:\\Users\\Demo\\Downloads\\mirrorgram-windows-x64.exe',
      platform: 'win32',
      localAppData: 'C:\\Users\\Demo\\AppData\\Local',
      isInteractiveTty: true,
      argv: [],
    }),
    true
  );
  // Already installed in %LOCALAPPDATA%\MirrorGram\bin -> do not prompt
  assert.equal(
    shouldOfferWindowsSelfInstall({
      execPath: 'C:\\Users\\Demo\\AppData\\Local\\MirrorGram\\bin\\mirrorgram.exe',
      platform: 'win32',
      localAppData: 'C:\\Users\\Demo\\AppData\\Local',
      isInteractiveTty: true,
      argv: [],
    }),
    false
  );
  // Suppressed by --yes, --json, or non-TTY
  assert.equal(
    shouldOfferWindowsSelfInstall({
      execPath: 'C:\\Users\\Demo\\Downloads\\mirrorgram.exe',
      platform: 'win32',
      localAppData: 'C:\\Users\\Demo\\AppData\\Local',
      isInteractiveTty: true,
      argv: ['--yes'],
    }),
    false
  );
  assert.equal(
    shouldOfferWindowsSelfInstall({
      execPath: 'C:\\Users\\Demo\\Downloads\\mirrorgram.exe',
      platform: 'win32',
      localAppData: 'C:\\Users\\Demo\\AppData\\Local',
      isInteractiveTty: true,
      argv: ['--json'],
    }),
    false
  );
  assert.equal(
    shouldOfferWindowsSelfInstall({
      execPath: 'C:\\Users\\Demo\\Downloads\\mirrorgram.exe',
      platform: 'win32',
      localAppData: 'C:\\Users\\Demo\\AppData\\Local',
      isInteractiveTty: false,
      argv: [],
    }),
    false
  );

  // .exe.old cleanup and self-install copy
  const workDir = createTempDir('mirrorgram-self-install-');
  try {
    const downloadsDir = path.join(workDir, 'Downloads');
    const installBinDir = path.join(workDir, 'LocalAppData', 'MirrorGram', 'bin');
    fs.mkdirSync(downloadsDir, { recursive: true });

    const runningExe = path.join(downloadsDir, 'mirrorgram.exe');
    const staleOld1 = path.join(downloadsDir, 'mirrorgram.exe.old');
    const staleOld2 = path.join(downloadsDir, 'mirrorgram-windows-x64.EXE.OLD');
    const keepFile = path.join(downloadsDir, 'readme.txt');

    fs.writeFileSync(runningExe, 'binary-payload-v2');
    fs.writeFileSync(staleOld1, 'old-1');
    fs.writeFileSync(staleOld2, 'old-2');
    fs.writeFileSync(keepFile, 'keep-me');

    const removed = cleanupOldWindowsBinaries(runningExe);
    assert.equal(removed.length, 2);
    assert.equal(fs.existsSync(staleOld1), false);
    assert.equal(fs.existsSync(staleOld2), false);
    assert.equal(fs.existsSync(runningExe), true);
    assert.equal(fs.existsSync(keepFile), true);

    // Self-install copies binary to target bin dir and triggers PATH registration
    let registeredDir = '';
    const installed = installExecutableToWindowsPath({
      execPath: runningExe,
      targetBinDir: installBinDir,
      addPathRunner: (dir) => {
        registeredDir = dir;
        return true;
      },
    });
    assert.equal(installed.pathAdded, true);
    assert.equal(registeredDir, installBinDir);
    assert.equal(installed.targetExe, path.join(installBinDir, 'mirrorgram.exe'));
    assert.equal(fs.readFileSync(installed.targetExe, 'utf8'), 'binary-payload-v2');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('24-hour update cache respects TTL, strict timeout on slow/offline networks, and top interactive launcher option', async () => {
  // Platform cache path resolution
  assert.equal(
    getUpdateCachePath('win32', { LOCALAPPDATA: 'C:\\Users\\Demo\\AppData\\Local' }, 'C:\\Users\\Demo'),
    'C:\\Users\\Demo\\AppData\\Local\\MirrorGram\\update-cache.json'
  );
  assert.equal(
    getUpdateCachePath('linux', {}, '/home/demo'),
    path.join('/home/demo', '.mirrorgram', 'update-cache.json')
  );

  const workDir = createTempDir('mirrorgram-update-cache-');
  const cachePath = path.join(workDir, 'update-cache.json');
  try {
    let fetchCalls = 0;
    let remoteTag = 'v2.1.0';
    const mockFetch: typeof fetch = (async () => {
      fetchCalls++;
      return new Response(
        JSON.stringify({
          tag_name: remoteTag,
          html_url: `https://github.com/HanzalaBhoraniya/MirrorGram/releases/tag/${remoteTag}`,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const t0 = 1_750_000_000_000;

    // 1. Cache miss -> hits network once and writes cache
    const first = await checkForCachedUpdate({
      currentVersion: '1.0.0',
      cachePath,
      now: t0,
      fetchImpl: mockFetch,
    });
    assert.ok(first);
    assert.equal(first.update_available, true);
    assert.equal(first.latest_version, '2.1.0');
    assert.equal(first.from_cache, false);
    assert.equal(fetchCalls, 1);

    const diskEntry = readUpdateCache(cachePath);
    assert.ok(diskEntry);
    assert.equal(diskEntry.latest_version, '2.1.0');
    assert.equal(diskEntry.checked_at, t0);

    // 2. Within 24h TTL (23 hours later) -> served from cache, 0 extra network calls
    const second = await checkForCachedUpdate({
      currentVersion: '1.0.0',
      cachePath,
      now: t0 + UPDATE_CACHE_TTL_MS - 60_000,
      fetchImpl: mockFetch,
    });
    assert.ok(second);
    assert.equal(second.from_cache, true);
    assert.equal(second.update_available, true);
    assert.equal(fetchCalls, 1);

    // 3. Past 24h TTL -> refreshes from network
    remoteTag = 'v2.2.0';
    const third = await checkForCachedUpdate({
      currentVersion: '1.0.0',
      cachePath,
      now: t0 + UPDATE_CACHE_TTL_MS + 1000,
      fetchImpl: mockFetch,
    });
    assert.ok(third);
    assert.equal(third.from_cache, false);
    assert.equal(third.latest_version, '2.2.0');
    assert.equal(fetchCalls, 2);

    // 4. Slow / hung network aborts within strict timeout and returns null without throwing
    writeUpdateCache({ checked_at: 0, latest_version: '1.0.0' }, cachePath); // expired
    const hangingFetch: typeof fetch = ((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    }) as typeof fetch;

    const startMs = Date.now();
    const timedOut = await checkForCachedUpdate({
      currentVersion: '1.0.0',
      cachePath,
      timeoutMs: 40,
      now: t0 + UPDATE_CACHE_TTL_MS * 2,
      fetchImpl: hangingFetch,
    });
    const elapsedMs = Date.now() - startMs;
    assert.equal(timedOut, null);
    assert.ok(elapsedMs < 1000, `Expected fast abort on slow network, took ${elapsedMs}ms`);

    // 5. Interactive launcher dynamically puts Update MirrorGram as the first option
    const optsWithUpdate = buildLauncherDomainOptions('1.0.0', {
      update_available: true,
      latest_version: '2.2.0',
    });
    assert.equal(optsWithUpdate[0].value, '__self_update__');
    assert.equal(optsWithUpdate[0].label, 'Update MirrorGram (v1.0.0 -> v2.2.0)');

    const optsUpToDate = buildLauncherDomainOptions('2.2.0', {
      update_available: false,
      latest_version: '2.2.0',
    });
    assert.equal(optsUpToDate[0].value, 'auth');

    // 6. Interactive update menu offers install confirmation when update is available
    const cacheWrites: Array<{ latest_version: string }> = [];
    const calls: Array<boolean> = [];
    const mockRunUpdate = async (opts: { currentVersion: string; checkOnly?: boolean }) => {
      calls.push(Boolean(opts.checkOnly));
      return {
        ok: true,
        current_version: opts.currentVersion,
        latest_version: '1.0.4',
        update_available: true,
        updated: !opts.checkOnly,
        check_only: Boolean(opts.checkOnly),
        dry_run: false,
        asset_name: 'mirrorgram-windows-x64.exe',
        download_url: 'https://example.com/mirrorgram-windows-x64.exe',
        release_url: 'https://github.com/HanzalaBhoraniya/MirrorGram/releases/tag/v1.0.4',
        sha256_verified: !opts.checkOnly,
        exec_path: 'mirrorgram.exe',
        message: opts.checkOnly
          ? 'Update available: v1.0.3 → v1.0.4 (mirrorgram-windows-x64.exe).'
          : 'Updated MirrorGram v1.0.3 → v1.0.4 (SHA-256 verified).',
      };
    };

    // Declining keeps updateNotice active so top-level "Update MirrorGram" appears
    const declined = await runInteractiveUpdateFlow({
      version: '1.0.3',
      runUpdate: mockRunUpdate,
      onCacheWrite: (entry) => cacheWrites.push(entry),
      confirmInstall: async () => false,
    });
    assert.equal(declined.updated, false);
    assert.equal(declined.updateNotice?.update_available, true);
    assert.equal(declined.updateNotice?.latest_version, '1.0.4');
    assert.deepEqual(calls, [true]);
    assert.equal(buildLauncherDomainOptions('1.0.3', declined.updateNotice)[0].value, '__self_update__');

    // Confirming downloads and installs in-place, clearing updateNotice
    calls.length = 0;
    const accepted = await runInteractiveUpdateFlow({
      version: '1.0.3',
      runUpdate: mockRunUpdate,
      onCacheWrite: (entry) => cacheWrites.push(entry),
      confirmInstall: async () => true,
    });
    assert.equal(accepted.updated, true);
    assert.equal(accepted.updateNotice, null);
    assert.equal(accepted.latestVersion, '1.0.4');
    assert.deepEqual(calls, [true, false]);
    assert.equal(cacheWrites.length, 3);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('Production launch readiness: /i and /w rewrites, /releases fallback, bun:sqlite adapter, and clean-machine cold start', () => {
  // 1. Short installer rewrites in landing/vercel.json
  const vercelCfg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'landing', 'vercel.json'), 'utf8')
  ) as {
    cleanUrls?: boolean;
    trailingSlash?: boolean;
    rewrites?: Array<{ source: string; destination: string }>;
    headers?: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
  };
  assert.equal(vercelCfg.cleanUrls, true);
  assert.equal(vercelCfg.trailingSlash, false);
  assert.ok(
    vercelCfg.rewrites?.some((r) => r.source === '/i' && r.destination === '/install.sh'),
    'vercel.json must rewrite /i -> /install.sh'
  );
  assert.ok(
    vercelCfg.rewrites?.some((r) => r.source === '/w' && r.destination === '/install.ps1'),
    'vercel.json must rewrite /w -> /install.ps1'
  );
  for (const scriptPath of ['/install.ps1', '/install.sh', '/w', '/i']) {
    const entry = vercelCfg.headers?.find((h) => h.source === scriptPath);
    assert.ok(entry, `vercel.json must define headers for ${scriptPath}`);
    assert.ok(
      entry.headers.some((h) => h.key === 'Content-Type' && h.value === 'text/plain; charset=utf-8'),
      `${scriptPath} must serve Content-Type: text/plain; charset=utf-8`
    );
    assert.ok(
      entry.headers.some((h) => h.key === 'Cache-Control' && h.value === 'no-cache'),
      `${scriptPath} must serve Cache-Control: no-cache`
    );
  }

  // 2. /releases fallback in both installer scripts + https:// install commands in landing pages
  const shScript = fs.readFileSync(path.join(REPO_ROOT, 'landing', 'install.sh'), 'utf8');
  const ps1Script = fs.readFileSync(path.join(REPO_ROOT, 'landing', 'install.ps1'), 'utf8');
  assert.match(shScript, /releases\?per_page=/);
  assert.match(ps1Script, /releases\?per_page=/);

  const landingHtml = fs.readFileSync(path.join(REPO_ROOT, 'landing', 'index.html'), 'utf8');
  const docsHtml = fs.readFileSync(path.join(REPO_ROOT, 'landing', 'docs', 'index.html'), 'utf8');
  assert.match(landingHtml, /irm https:\/\/mirrorgram\.vercel\.app\/w \| iex/);
  assert.match(landingHtml, /curl -fsSL https:\/\/mirrorgram\.vercel\.app\/i \| bash/);
  assert.match(landingHtml, /Inspect script \(\/install\.ps1\)/);
  assert.match(docsHtml, /irm https:\/\/mirrorgram\.vercel\.app\/w \| iex/);
  assert.match(docsHtml, /curl -fsSL https:\/\/mirrorgram\.vercel\.app\/i \| bash/);
  assert.match(docsHtml, /Invoke-WebRequest https:\/\/mirrorgram\.vercel\.app\/install\.ps1 -OutFile install\.ps1/);

  // 3. bun:sqlite runtime detection in SQLite adapter + #!/usr/bin/env bun shebang & package.json bin
  const sqliteAdapterSrc = fs.readFileSync(path.join(REPO_ROOT, 'server', 'sqliteAdapter.ts'), 'utf8');
  assert.match(sqliteAdapterSrc, /bun:sqlite/);
  assert.match(sqliteAdapterSrc, /typeof \(globalThis as \{ Bun\?: unknown \}\)\.Bun !== 'undefined'/);

  const cliSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'cli.ts'), 'utf8');
  assert.ok(cliSrc.startsWith('#!/usr/bin/env bun\n'), 'src/cli.ts must start with #!/usr/bin/env bun');

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
    bin?: Record<string, string>;
  };
  assert.equal(pkg.bin?.mirrorgram, './src/cli.ts');

  // 4. Clean-machine cold start in an empty directory (no tele_manager.db, rebrand_rules.json, or mirrorgram.conf)
  const coldDir = createTempDir('mirrorgram-cold-start-');
  const dataDir = path.join(coldDir, 'TelegramBackup');
  try {
    const tsxBin = path.join(
      REPO_ROOT,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
    );
    const cliEntry = path.join(REPO_ROOT, 'src', 'cli.ts');

    const zeroArg = spawnSync(tsxBin, [cliEntry], {
      cwd: coldDir,
      env: { ...process.env, TELEGRAM_STUDIO_DATA_DIR: dataDir },
      encoding: 'utf8',
    });
    assert.equal(zeroArg.status, 0, `Cold-start zero-arg failed: ${zeroArg.stderr}`);
    assert.equal(fs.existsSync(path.join(dataDir, 'tele_manager.db')), true, 'tele_manager.db should auto-initialize');
    assert.equal(
      fs.existsSync(path.join(dataDir, 'Resources', 'rebrand_rules.json')),
      true,
      'rebrand_rules.json should auto-initialize'
    );
    assert.equal(fs.existsSync(path.join(dataDir, 'db_backups')), true, 'db_backups/ should auto-create');
    assert.equal(fs.existsSync(path.join(dataDir, 'Resources', 'PDFs')), true, 'Resources/PDFs/ should auto-create');
    assert.equal(fs.existsSync(path.join(dataDir, 'Downloads')), true, 'Downloads/ should auto-create');
    assert.equal(fs.existsSync(path.join(dataDir, 'Exports')), true, 'Exports/ should auto-create');

    // Verify --version, --help, and audit db --json on cold start
    const verRes = spawnSync(tsxBin, [cliEntry, '--version'], {
      cwd: coldDir,
      env: { ...process.env, TELEGRAM_STUDIO_DATA_DIR: dataDir },
      encoding: 'utf8',
    });
    assert.equal(verRes.status, 0, verRes.stderr);
    assert.match(verRes.stdout.trim(), /^\d+\.\d+\.\d+/);

    const auditRes = spawnSync(tsxBin, [cliEntry, 'audit', 'db', '--json'], {
      cwd: coldDir,
      env: { ...process.env, TELEGRAM_STUDIO_DATA_DIR: dataDir },
      encoding: 'utf8',
    });
    assert.equal(auditRes.status, 0, auditRes.stderr);
    const auditJson = JSON.parse(auditRes.stdout);
    assert.equal(auditJson.ok, true);
  } finally {
    fs.rmSync(coldDir, { recursive: true, force: true });
  }
});
