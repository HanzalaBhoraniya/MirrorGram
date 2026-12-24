import * as p from '@clack/prompts';
import type { Command } from 'commander';
import {
  getCachedGeminiStatus,
  maskSecret,
  resolveAiConfig,
  saveGeminiVerificationStatus,
  verifyGeminiConnection,
  type CachedGeminiStatus,
  type FetchLike,
  type GeminiConnectionStatus,
} from '../../core/ai_client.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
  type Colorizer,
  type GlobalCliOptions,
} from '../../core/output.ts';

export function formatGeminiHeaderBadge(cached: CachedGeminiStatus, c: Colorizer): string {
  switch (cached.state) {
    case 'connected':
      return `${c.green('●')} ${c.green('Gemini Live')} ${c.dim('·')} ${c.cyan(cached.modelId)}`;
    case 'configured':
      return `${c.cyan('●')} ${c.cyan('Gemini Key Saved')} ${c.dim('·')} ${cached.modelId}`;
    case 'error':
      return `${c.red('●')} ${c.red('Gemini Connection Error')} ${c.dim('·')} ${cached.modelId}`;
    case 'locked':
      return `${c.yellow('●')} ${c.yellow('Gemini Vault Locked')}`;
    case 'not_configured':
    default:
      return `${c.dim('○ Gemini Not Connected (optional)')}`;
  }
}

export function buildConnectedCardLines(params: {
  status: GeminiConnectionStatus;
  maskedKey: string;
  displayName?: string;
  availableModelCount?: number | null;
  c: Colorizer;
  showTip?: boolean;
}): string[] {
  const { status, maskedKey, c } = params;
  const displayName = params.displayName || status.displayName || status.modelId;
  const modelLabel =
    displayName && displayName !== status.modelId
      ? `${displayName} (${status.modelId})`
      : status.modelId;
  const lines = [
    `${c.green('●')} ${c.bold(c.green('Connected & Live'))}`,
    `Key:              ${maskedKey}`,
    `Model:            ${modelLabel}`,
    `Latency:          ${status.latencyMs !== null ? `${status.latencyMs} ms` : 'n/a'}`,
  ];
  const count = params.availableModelCount ?? status.availableModelCount;
  if (typeof count === 'number' && count >= 0) {
    lines.push(`Available models: ${count} found`);
  }
  if (params.showTip !== false) {
    lines.push(c.dim("Tip: Run 'mirrorgram ai model' anytime to switch models."));
  }
  return lines;
}

export function printConnectedCard(params: {
  status: GeminiConnectionStatus;
  maskedKey: string;
  displayName?: string;
  availableModelCount?: number | null;
  c: Colorizer;
  interactive: boolean;
  showTip?: boolean;
}): void {
  const lines = buildConnectedCardLines(params);
  if (params.interactive) {
    p.note(lines.join('\n'), 'Gemini Status');
  } else {
    process.stdout.write(`\n${lines.join('\n')}\n`);
  }
}

export interface RunGeminiStatusOptions {
  cached?: boolean;
  globalOpts: GlobalCliOptions;
  interactive: boolean;
  c: Colorizer;
  fetchImpl?: FetchLike;
}

export async function runGeminiStatusCheck(opts: RunGeminiStatusOptions): Promise<void> {
  const { globalOpts, interactive, c } = opts;
  const stats = db.getAiArchiveStats();

  if (opts.cached) {
    const cached = getCachedGeminiStatus({
      configPath: globalOpts.configPath,
      ignoreConfig: globalOpts.ignoreConfig,
    });
    const payload = {
      ok: true,
      cached: true,
      configured: cached.state !== 'not_configured',
      connected: cached.state === 'connected',
      state: cached.state,
      provider: 'gemini' as const,
      model: cached.modelId,
      display_name: cached.displayName,
      api_key_masked: cached.maskedKey,
      api_key_source: cached.keySource,
      latency_ms: cached.lastLatencyMs,
      checked_at: cached.lastCheckedAt,
      last_connected_at: cached.lastConnectedAt,
      available_model_count: cached.availableModelCount,
      error: cached.lastError,
      archive: stats,
    };
    if (globalOpts.json) {
      emitJson(payload);
      return;
    }

    if (cached.state === 'not_configured') {
      writeLog(
        globalOpts,
        'info',
        `${c.dim('○ Gemini Not Configured')} — optional. Run ${c.cyan('mirrorgram ai setup')} to connect.`
      );
    } else if (cached.state === 'locked') {
      writeLog(
        globalOpts,
        'warn',
        `${c.yellow('● Gemini Vault Locked')} — set ${c.bold('MIRRORGRAM_MASTER_KEY')} to unlock your saved key.`
      );
    } else if (cached.state === 'connected') {
      writeLog(
        globalOpts,
        'info',
        `${c.green('● Gemini Connected & Live')} ${c.dim('(cached)')} | Model: ${c.bold(cached.modelId)} | Key: ${cached.maskedKey} [${cached.keySource}]${
          cached.lastLatencyMs !== null ? ` | Latency: ${cached.lastLatencyMs} ms` : ''
        }${cached.lastCheckedAt ? ` | Checked: ${cached.lastCheckedAt}` : ''}`
      );
    } else if (cached.state === 'error') {
      writeLog(
        globalOpts,
        'error',
        `${c.red('● Gemini Connection Error')} ${c.dim('(cached)')} | Model: ${c.bold(cached.modelId)} | Key: ${cached.maskedKey} — ${cached.lastError || 'Check your API key or network.'}`
      );
    } else {
      writeLog(
        globalOpts,
        'info',
        `${c.cyan('● Gemini Key Saved')} (not yet tested) | Model: ${c.bold(cached.modelId)} | Key: ${cached.maskedKey} [${cached.keySource}] — run ${c.cyan('mirrorgram ai status')} to test live.`
      );
    }
    writeLog(
      globalOpts,
      'info',
      c.dim(
        `Local Archive: ${stats.indexed_messages} indexed message(s), ${stats.transcripts} transcript(s), FTS5: ${
          stats.fts5_enabled ? 'enabled' : 'keyword fallback'
        }`
      )
    );
    return;
  }

  let resolved;
  try {
    resolved = resolveAiConfig({
      configPath: globalOpts.configPath,
      ignoreConfig: globalOpts.ignoreConfig,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (globalOpts.json) {
      emitJson({
        ok: false,
        cached: false,
        configured: true,
        connected: false,
        state: 'locked',
        provider: 'gemini',
        error: msg,
        archive: stats,
      });
      return;
    }
    writeLog(globalOpts, 'warn', `${c.yellow('● Gemini Vault Locked')} — ${msg}`);
    return;
  }

  if (!resolved.configured) {
    const payload = {
      ok: true,
      cached: false,
      configured: false,
      connected: false,
      state: 'not_configured' as const,
      provider: 'gemini' as const,
      model: resolved.chat.model,
      api_key_masked: '(not set)',
      api_key_source: resolved.sources.apiKey,
      archive: stats,
    };
    if (globalOpts.json) {
      emitJson(payload);
      return;
    }
    writeLog(
      globalOpts,
      'info',
      `${c.dim('○ Gemini Not Configured')} — optional. Run ${c.cyan('mirrorgram ai setup')} to connect your Gemini API key.`
    );
    writeLog(
      globalOpts,
      'info',
      c.dim(
        `Local Archive: ${stats.indexed_messages} indexed message(s), ${stats.transcripts} transcript(s), FTS5: ${
          stats.fts5_enabled ? 'enabled' : 'keyword fallback'
        }`
      )
    );
    return;
  }

  const cachedMeta = getCachedGeminiStatus({
    configPath: globalOpts.configPath,
    ignoreConfig: globalOpts.ignoreConfig,
  });

  let spinner: ReturnType<typeof p.spinner> | null = null;
  if (interactive && !globalOpts.json) {
    spinner = p.spinner();
    spinner.start(`Testing live connection to ${resolved.chat.model}...`);
  }

  const live = await verifyGeminiConnection(resolved.chat.apiKey, resolved.chat.model, {
    fetchImpl: opts.fetchImpl,
    baseUrl: resolved.chat.baseUrl,
    displayName: cachedMeta.displayName || resolved.chat.model,
    availableModelCount: cachedMeta.availableModelCount ?? undefined,
  });

  if (!globalOpts.dryRun) {
    try {
      saveGeminiVerificationStatus(live);
    } catch {
      // Never block status display if DB is read-only or vault-locked
    }
  }

  const maskedKey = maskSecret(resolved.chat.apiKey);

  if (spinner) {
    if (live.connected) {
      spinner.stop(`Gemini Connected & Live (${live.latencyMs ?? 0} ms)`);
    } else {
      spinner.stop('Gemini Connection Error');
    }
  }

  if (globalOpts.json) {
    emitJson({
      ok: live.connected,
      cached: false,
      configured: true,
      connected: live.connected,
      state: live.connected ? 'connected' : 'error',
      provider: 'gemini',
      model: live.modelId,
      display_name: cachedMeta.displayName || live.modelId,
      api_key_masked: maskedKey,
      api_key_source: resolved.sources.apiKey,
      latency_ms: live.latencyMs,
      checked_at: live.checkedAt,
      available_model_count: cachedMeta.availableModelCount,
      error_code: live.errorCode ?? null,
      error: live.errorMessage ?? null,
      archive: stats,
    });
    return;
  }

  if (live.connected) {
    const modelLabel =
      cachedMeta.displayName && cachedMeta.displayName !== live.modelId
        ? `${cachedMeta.displayName} (${live.modelId})`
        : live.modelId;
    process.stdout.write(
      [
        `${c.green('●')} ${c.bold(c.green('Gemini Connected & Live'))}`,
        `  Key:     ${maskedKey} ${c.dim(`[${resolved.sources.apiKey}]`)}`,
        `  Model:   ${modelLabel}`,
        `  Latency: ${live.latencyMs !== null ? `${live.latencyMs} ms` : 'n/a'}`,
        `  Checked: ${live.checkedAt}`,
        '',
      ].join('\n')
    );
  } else {
    process.stderr.write(
      [
        `${c.red('●')} ${c.bold(c.red('Gemini Connection Error'))}`,
        `  Key:    ${maskedKey} ${c.dim(`[${resolved.sources.apiKey}]`)}`,
        `  Model:  ${live.modelId}`,
        `  Reason: ${live.errorMessage || 'Unable to connect to Gemini API.'}`,
        `  Fix:    Run ${c.cyan('mirrorgram ai setup')} to replace the key or ${c.cyan('mirrorgram ai model')} to switch models.`,
        '',
      ].join('\n')
    );
  }

  writeLog(
    globalOpts,
    'info',
    c.dim(
      `Local Archive: ${stats.indexed_messages} indexed message(s), ${stats.transcripts} transcript(s), FTS5: ${
        stats.fts5_enabled ? 'enabled' : 'keyword fallback'
      }`
    )
  );
}

export function registerAiStatusCommand(aiCmd: Command): void {
  aiCmd
    .command('status')
    .description('Check live Gemini API connection status, active model, latency, and masked key')
    .option('--cached', 'Show the last cached connection status without making a network call')
    .action(async (cmdOpts: { cached?: boolean }, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive =
        !globalOpts.yes && !globalOpts.json && Boolean(process.stdin.isTTY && process.stdout.isTTY);

      await initializeCoreStorage();
      await runGeminiStatusCheck({
        cached: Boolean(cmdOpts.cached),
        globalOpts,
        interactive,
        c,
      });
    });
}
