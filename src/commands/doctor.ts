import type { Command } from 'commander';
import fs from 'fs';
import os from 'os';
import { DB_PATH, DOWNLOADS_DIR, redactText } from '../../server/paths.ts';
import { getCachedGeminiStatus, readCachedTextModels } from '../core/ai_client.ts';
import { db, initializeCoreStorage } from '../core/db.ts';
import {
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  type GlobalCliOptions,
} from '../core/output.ts';
import { formatBytes, withSpinner } from '../core/progress.ts';
import { formatTerminalCapsSummary, getTerminalCaps } from '../core/terminal_caps.ts';
import { getMasterKeyFromEnv, isVaultEncrypted } from '../core/vault.ts';

export type DoctorStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: DoctorStatus;
  detail: string;
  fix?: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: DoctorCheckItem[];
  summary: { ok: number; warn: number; fail: number };
}

function detectRuntimeLabel(): string {
  const bunVer = (process.versions as Record<string, string | undefined>).bun;
  const engine = bunVer ? `Bun ${bunVer}` : `Node ${process.version}`;
  return `${engine} · ${process.platform}/${process.arch} (${os.type()} ${os.release()})`;
}

function probeFreeDiskBytes(targetDir: string): number | null {
  try {
    const statfs = (fs as unknown as {
      statfsSync?: (p: string) => { bavail: number | bigint; bsize: number | bigint };
    }).statfsSync;
    if (typeof statfs !== 'function') return null;
    const probePath = fs.existsSync(targetDir) ? targetDir : os.homedir();
    const s = statfs(probePath);
    return Number(s.bavail) * Number(s.bsize);
  } catch {
    return null;
  }
}

export async function runDoctorChecks(opts: {
  online?: boolean;
  globalOpts?: Partial<GlobalCliOptions>;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<DoctorReport> {
  const env = opts.env ?? process.env;
  const checks: DoctorCheckItem[] = [];

  // 1. Runtime & platform
  checks.push({
    id: 'runtime',
    label: 'Runtime & Platform',
    status: 'ok',
    detail: detectRuntimeLabel(),
  });

  // 2. SQLite database
  try {
    await initializeCoreStorage();
    const stats = db.getStats();
    checks.push({
      id: 'database',
      label: 'SQLite Database',
      status: stats.integrity === 'ok' ? 'ok' : 'warn',
      detail: `${stats.path} (${formatBytes(stats.size_bytes)}, ${stats.channels} channels, ${stats.accounts} accounts, integrity: ${stats.integrity})`,
      ...(stats.integrity === 'ok' ? {} : { fix: 'mirrorgram audit db' }),
    });
  } catch (err) {
    checks.push({
      id: 'database',
      label: 'SQLite Database',
      status: 'fail',
      detail: redactText(err instanceof Error ? err.message : String(err)).slice(0, 140),
      fix: 'mirrorgram audit db',
    });
  }

  // 3. Telegram Session & Vault
  try {
    const accounts = db.listAccountsRaw();
    const hasEnvMaster = Boolean(getMasterKeyFromEnv());
    let encryptedCount = 0;
    for (const acc of accounts) {
      if (isVaultEncrypted(acc.session_string || '')) {
        encryptedCount++;
      }
    }
    if (accounts.length === 0) {
      checks.push({
        id: 'telegram',
        label: 'Telegram Session & Vault',
        status: 'warn',
        detail: 'No Telegram accounts connected yet',
        fix: 'mirrorgram auth login',
      });
    } else {
      const vaultNote = encryptedCount > 0
        ? hasEnvMaster
          ? `vault encrypted (env key active)`
          : `vault encrypted (${encryptedCount}/${accounts.length})`
        : 'session ready';
      checks.push({
        id: 'telegram',
        label: 'Telegram Session & Vault',
        status: 'ok',
        detail: `${accounts.length} account${accounts.length === 1 ? '' : 's'} · ${vaultNote}`,
      });
    }
  } catch (err) {
    checks.push({
      id: 'telegram',
      label: 'Telegram Session & Vault',
      status: 'warn',
      detail: redactText(err instanceof Error ? err.message : String(err)).slice(0, 140),
      fix: 'mirrorgram auth status',
    });
  }

  // 4. Gemini AI Pool (offline snapshot)
  try {
    const gemini = getCachedGeminiStatus();
    if (gemini.state === 'not_configured') {
      checks.push({
        id: 'gemini',
        label: 'Gemini AI Pool',
        status: 'warn',
        detail: 'Not configured (optional — all core Telegram commands work offline)',
        fix: 'mirrorgram ai setup',
      });
    } else {
      const healthRows = db.listAiModelHealth();
      const nowIso = new Date().toISOString();
      const cooling = healthRows.filter((r) => r.cooldown_until && r.cooldown_until > nowIso).length;
      const cachedCount = readCachedTextModels().models.length;
      const usage = db.getAiUsageSummary();
      const modeLabel = gemini.modelMode === 'auto' ? 'Auto' : 'Manual';
      checks.push({
        id: 'gemini',
        label: 'Gemini AI Pool',
        status: cooling > 0 && cachedCount > 0 && cooling >= cachedCount ? 'warn' : 'ok',
        detail: `${modeLabel} · ${gemini.modelId || 'unselected'} · ${cachedCount} cached, ${cooling} cooling down · ${usage.local_saved_requests} local-saved today`,
        ...(cooling > 0 ? { fix: 'mirrorgram ai status' } : {}),
      });
    }
  } catch (err) {
    checks.push({
      id: 'gemini',
      label: 'Gemini AI Pool',
      status: 'warn',
      detail: redactText(err instanceof Error ? err.message : String(err)).slice(0, 120),
      fix: 'mirrorgram ai setup',
    });
  }

  // 5. Terminal capabilities
  const caps = getTerminalCaps(process.stdout, {
    env,
    color: opts.globalOpts?.color,
    noAnim: opts.globalOpts?.noAnim,
    json: opts.globalOpts?.json,
  });
  checks.push({
    id: 'terminal',
    label: 'Terminal Capabilities',
    status: 'ok',
    detail: formatTerminalCapsSummary(caps),
  });

  // 6. Free disk space
  const freeBytes = probeFreeDiskBytes(DOWNLOADS_DIR);
  if (freeBytes === null) {
    checks.push({
      id: 'disk',
      label: 'Free Disk Space',
      status: 'warn',
      detail: 'Unable to query free disk space on this runtime',
    });
  } else {
    const lowDisk = freeBytes < 1024 * 1024 * 1024; // < 1 GB
    checks.push({
      id: 'disk',
      label: 'Free Disk Space',
      status: lowDisk ? 'warn' : 'ok',
      detail: `${formatBytes(freeBytes)} free near ${DOWNLOADS_DIR}`,
      ...(lowDisk ? { fix: 'Free disk space or choose another folder via --dir' } : {}),
    });
  }

  // Optional online checks (--online only)
  if (opts.online) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      const res = await fetch('https://api.github.com/repos/HanzalaBhoraniya/MirrorGram/releases/latest', {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'MirrorGram-Doctor' },
      });
      clearTimeout(timer);
      checks.push({
        id: 'online_github',
        label: 'GitHub Releases (online)',
        status: res.ok ? 'ok' : 'warn',
        detail: res.ok ? 'Reachable (HTTP 200)' : `HTTP ${res.status}`,
        ...(res.ok ? {} : { fix: 'mirrorgram update --check' }),
      });
    } catch {
      checks.push({
        id: 'online_github',
        label: 'GitHub Releases (online)',
        status: 'warn',
        detail: 'Unreachable or timed out (5s)',
      });
    }
  }

  let okCount = 0;
  let warnCount = 0;
  let failCount = 0;
  for (const item of checks) {
    if (item.status === 'ok') okCount++;
    else if (item.status === 'warn') warnCount++;
    else failCount++;
  }

  return {
    ok: failCount === 0,
    checks,
    summary: { ok: okCount, warn: warnCount, fail: failCount },
  };
}

export function registerDoctorCommand(program: Command): void {
  program
    .command('doctor')
    .description('Run a fast local environment, DB, Telegram, Gemini AI, terminal, and disk health check')
    .option('--online', 'Also check reachability of GitHub Releases')
    .action(async (opts: { online?: boolean }, cmd: Command) => {
      const globalOpts = resolveGlobalOptions(cmd);
      const c = createColorizer(globalOpts.color && !globalOpts.json);

      const report = opts.online && !globalOpts.json
        ? await withSpinner(
            'Running MirrorGram diagnostics...',
            () => runDoctorChecks({ online: true, globalOpts }),
            { json: globalOpts.json, color: globalOpts.color, noAnim: globalOpts.noAnim }
          )
        : await runDoctorChecks({ online: Boolean(opts.online), globalOpts });

      if (globalOpts.json) {
        emitJson(report);
        return;
      }

      const lines: string[] = ['', c.bold('MirrorGram Doctor')];
      for (const item of report.checks) {
        const icon =
          item.status === 'ok'
            ? c.green('✓')
            : item.status === 'warn'
              ? c.yellow('!')
              : c.red('✗');
        lines.push(`  ${icon} ${c.bold(item.label.padEnd(26))} ${redactText(item.detail)}`);
        if (item.fix) {
          lines.push(`    ${c.dim(`Fix: ${item.fix}`)}`);
        }
      }
      lines.push('');
      lines.push(
        c.dim(
          `Summary: ${report.summary.ok} ok · ${report.summary.warn} warning(s) · ${report.summary.fail} failure(s)`
        )
      );
      process.stdout.write(`${lines.join('\n')}\n`);
    });
}
