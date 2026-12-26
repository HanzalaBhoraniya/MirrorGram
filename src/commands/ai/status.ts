import * as p from '@clack/prompts';
import type { Command } from 'commander';
import {
  DEFAULT_MAX_MODEL_SWITCHES,
  getCachedGeminiStatus,
  getCachedOrFetchTextModels,
  getModelHealthSummary,
  maskSecret,
  rankModelsForAuto,
  readCachedTextModels,
  resolveAiConfig,
  resolveDisplayNameForModel,
  saveGeminiVerificationStatus,
  setActiveAutoModel,
  verifyGeminiConnection,
  type AiModelMode,
  type CachedGeminiStatus,
  type FetchLike,
  type GeminiConnectionStatus,
} from '../../core/ai_client.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  CliExitError,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
  type Colorizer,
  type GlobalCliOptions,
} from '../../core/output.ts';
import { withSpinner } from '../../core/progress.ts';

export function formatGeminiHeaderBadge(cached: CachedGeminiStatus, c: Colorizer): string {
  switch (cached.state) {
    case 'connected':
      if (cached.modelMode === 'auto') {
        return `${c.green('●')} ${c.green('Gemini Auto')} ${c.dim('·')} ${c.cyan(cached.modelId)}`;
      }
      return `${c.green('●')} ${c.green('Gemini Live')} ${c.dim('·')} ${c.cyan(cached.modelId)}`;
    case 'configured':
      if (cached.modelMode === 'auto') {
        return `${c.cyan('●')} ${c.cyan('Gemini Auto (Saved)')} ${c.dim('·')} ${cached.modelId}`;
      }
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
  mode?: AiModelMode;
  c: Colorizer;
  showTip?: boolean;
}): string[] {
  const { status, maskedKey, c, mode } = params;
  const displayName = params.displayName || status.displayName || status.modelId;
  const modelLabel =
    displayName && displayName !== status.modelId
      ? `${displayName} (${status.modelId})`
      : status.modelId;
  const count = params.availableModelCount ?? status.availableModelCount;

  if (mode === 'auto') {
    const lines = [
      `${c.green('●')} ${c.bold(c.green('Connected & Live (Auto Mode)'))}`,
      `Key:           ${maskedKey}`,
      `Active model:  ${modelLabel}${status.latencyMs !== null ? c.dim(` (${status.latencyMs} ms)`) : ''}`,
    ];
    if (typeof count === 'number' && count >= 0) {
      lines.push(`Fallback pool: ${count} text model(s)`);
    }
    lines.push(`Token saver:   ON (minimal thinking + local fast-paths)`);
    if (params.showTip !== false) {
      lines.push(c.dim("Tip: Run 'mirrorgram ai model' anytime to pin or refresh models."));
    }
    return lines;
  }

  const lines = [
    `${c.green('●')} ${c.bold(c.green('Connected & Live'))}`,
    `Key:              ${maskedKey}`,
    `Model:            ${modelLabel}`,
    `Latency:          ${status.latencyMs !== null ? `${status.latencyMs} ms` : 'n/a'}`,
  ];
  if (typeof count === 'number' && count >= 0) {
    lines.push(`Available text models: ${count} found`);
  }
  if (params.showTip !== false) {
    lines.push(c.dim("Tip: Run 'mirrorgram ai model' anytime to switch models or enable Auto."));
  }
  return lines;
}

export function printConnectedCard(params: {
  status: GeminiConnectionStatus;
  maskedKey: string;
  displayName?: string;
  availableModelCount?: number | null;
  mode?: AiModelMode;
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

function formatHealthAndUsageLines(c: Colorizer): {
  healthLine: string;
  usageLine: string;
  health: ReturnType<typeof getModelHealthSummary>;
  usage: ReturnType<typeof db.getAiUsageSummary>;
} {
  const cachedModels = readCachedTextModels()?.models;
  const healthRows = db.listAiModelHealth();
  const modelUniverse =
    cachedModels && cachedModels.length > 0
      ? cachedModels
      : healthRows.map((h) => ({ id: h.model_id }));
  const health = getModelHealthSummary(modelUniverse, healthRows);
  const usage = db.getAiUsageSummary();
  const healthLine = `Model Health:  ${health.healthy} healthy · ${health.coolingDown} cooling down · ${health.unavailable} unavailable`;
  const usageLine =
    `Today Usage:   ${usage.total_tokens} tok (${usage.prompt_tokens} in / ${usage.output_tokens} out / ${usage.thought_tokens} think) · ` +
    `${usage.requests} req · ${usage.local_saved_requests} local (0 tok)`;
  return {
    healthLine: c.dim(healthLine),
    usageLine: c.dim(usageLine),
    health,
    usage,
  };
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

  const { healthLine, usageLine, health, usage } = formatHealthAndUsageLines(c);

  if (opts.cached) {
    const cached = getCachedGeminiStatus({
      configPath: globalOpts.configPath,
      ignoreConfig: globalOpts.ignoreConfig,
    });
    const modeLabel = cached.modelMode === 'auto' ? 'Auto' : 'Manual';
    const payload = {
      ok: true,
      cached: true,
      configured: cached.state !== 'not_configured',
      connected: cached.state === 'connected',
      state: cached.state,
      provider: 'gemini' as const,
      mode: cached.modelMode,
      model: cached.modelId,
      display_name: cached.displayName,
      api_key_masked: cached.maskedKey,
      api_key_source: cached.keySource,
      latency_ms: cached.lastLatencyMs,
      checked_at: cached.lastCheckedAt,
      last_connected_at: cached.lastConnectedAt,
      available_model_count: cached.availableModelCount,
      error: cached.lastError,
      health,
      usage_today: usage,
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
        `${c.green('● Gemini Connected & Live')} ${c.dim('(cached)')} | Mode: ${c.bold(modeLabel)} | Active: ${c.bold(cached.modelId)} | Key: ${cached.maskedKey} [${cached.keySource}]${
          cached.lastLatencyMs !== null ? ` | Latency: ${cached.lastLatencyMs} ms` : ''
        }${cached.lastCheckedAt ? ` | Checked: ${cached.lastCheckedAt}` : ''}`
      );
    } else if (cached.state === 'error') {
      writeLog(
        globalOpts,
        'error',
        `${c.red('● Gemini Connection Error')} ${c.dim('(cached)')} | Mode: ${modeLabel} | Model: ${c.bold(cached.modelId)} | Key: ${cached.maskedKey} — ${cached.lastError || 'Check your API key or network.'}`
      );
    } else {
      writeLog(
        globalOpts,
        'info',
        `${c.cyan('● Gemini Key Saved')} (not yet tested) | Mode: ${modeLabel} | Model: ${c.bold(cached.modelId)} | Key: ${cached.maskedKey} [${cached.keySource}] — run ${c.cyan('mirrorgram ai status')} to test live.`
      );
    }
    writeLog(globalOpts, 'info', healthLine);
    writeLog(globalOpts, 'info', usageLine);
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
      throw new CliExitError(msg, 1, { alreadyEmittedJson: true });
    }
    writeLog(globalOpts, 'warn', `${c.yellow('● Gemini Vault Locked')} — ${msg}`);
    throw new CliExitError(`Gemini Vault Locked — ${msg}`, 1);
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

  const isTransientStatusFailure = (status: GeminiConnectionStatus): boolean => {
    if (status.connected) return false;
    const code = status.errorCode;
    if (code === 'MISSING_KEY' || code === 401 || code === 403) return false;
    const msg = String(status.errorMessage || '').toLowerCase();
    if (/invalid api key|api key not valid|unauthorized|permission denied/.test(msg)) return false;
    return true;
  };

  let winnerDisplayName = resolveDisplayNameForModel(resolved.chat.model, {
    apiKey: resolved.chat.apiKey,
  });
  let availableModelCount = cachedMeta.availableModelCount ?? undefined;
  const failoverFrom: string[] = [];

  let live = await withSpinner(
    `Testing live connection to ${resolved.chat.model}...`,
    async () => {
      const first = await verifyGeminiConnection(resolved.chat.apiKey, resolved.chat.model, {
        fetchImpl: opts.fetchImpl,
        baseUrl: resolved.chat.baseUrl,
        displayName: winnerDisplayName,
        availableModelCount,
        isAutoMode: resolved.modelMode === 'auto',
      });
      if (first.connected || resolved.modelMode !== 'auto' || !isTransientStatusFailure(first)) {
        return first;
      }

      failoverFrom.push(first.modelId);
      let candidates: Array<{ id: string; displayName?: string }> = [];
      try {
        const models = await getCachedOrFetchTextModels(resolved.chat.apiKey, {
          fetchImpl: opts.fetchImpl,
          baseUrl: resolved.chat.baseUrl,
        });
        if (models.length > 0) {
          availableModelCount = models.length;
        }
        candidates = rankModelsForAuto(models, 'routing')
          .filter((m) => m.id !== first.modelId)
          .slice(0, Math.max(1, DEFAULT_MAX_MODEL_SWITCHES - 1));
      } catch {
        candidates = [];
      }

      let bestFailure = first;
      for (const candidate of candidates) {
        const candDisplay = candidate.displayName?.trim() || candidate.id;
        const attempt = await verifyGeminiConnection(resolved.chat.apiKey, candidate.id, {
          fetchImpl: opts.fetchImpl,
          baseUrl: resolved.chat.baseUrl,
          displayName: candDisplay,
          availableModelCount,
          isAutoMode: true,
        });
        if (attempt.connected) {
          winnerDisplayName = candDisplay;
          return attempt;
        }
        failoverFrom.push(candidate.id);
        bestFailure = attempt;
        if (!isTransientStatusFailure(attempt)) break;
      }
      return bestFailure;
    },
    { json: globalOpts.json, color: globalOpts.color }
  );

  winnerDisplayName = live.displayName || resolveDisplayNameForModel(live.modelId, {
    apiKey: resolved.chat.apiKey,
  });

  if (!globalOpts.dryRun) {
    try {
      if (live.connected && resolved.modelMode === 'auto') {
        setActiveAutoModel(live.modelId);
      }
      saveGeminiVerificationStatus(live, {
        displayName: winnerDisplayName,
        availableModelCount,
      });
    } catch {
      // Never block status display if DB is read-only or vault-locked
    }
  }

  const maskedKey = maskSecret(resolved.chat.apiKey);

  if (globalOpts.json) {
    emitJson({
      ok: live.connected,
      cached: false,
      configured: true,
      connected: live.connected,
      state: live.connected ? 'connected' : 'error',
      provider: 'gemini',
      mode: resolved.modelMode,
      model: live.modelId,
      display_name: winnerDisplayName,
      ...(failoverFrom.length > 0 ? { failover_from: failoverFrom } : {}),
      api_key_masked: maskedKey,
      api_key_source: resolved.sources.apiKey,
      latency_ms: live.latencyMs,
      checked_at: live.checkedAt,
      available_model_count: availableModelCount ?? null,
      error_code: live.errorCode ?? null,
      error: live.errorMessage ?? null,
      health,
      usage_today: usage,
      archive: stats,
    });
    if (!live.connected) {
      throw new CliExitError(live.errorMessage || 'Unable to connect to Gemini API.', 1, {
        alreadyEmittedJson: true,
      });
    }
    return;
  }

  const modeLabel = resolved.modelMode === 'auto' ? 'Auto' : 'Manual';
  if (live.connected) {
    const modelLabel =
      winnerDisplayName && winnerDisplayName !== live.modelId
        ? `${winnerDisplayName} (${live.modelId})`
        : live.modelId;
    process.stdout.write(
      [
        `${c.green('●')} ${c.bold(c.green(`Gemini Connected & Live (${modeLabel} Mode)`))}`,
        `  Key:     ${maskedKey} ${c.dim(`[${resolved.sources.apiKey}]`)}`,
        `  Mode:    ${modeLabel}`,
        `  Active:  ${modelLabel}`,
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
        `  Mode:   ${modeLabel}`,
        `  Model:  ${live.modelId}`,
        `  Reason: ${live.errorMessage || 'Unable to connect to Gemini API.'}`,
        `  Fix:    Run ${c.cyan('mirrorgram ai setup')} to replace the key or ${c.cyan('mirrorgram ai model')} to switch models.`,
        '',
      ].join('\n')
    );
  }

  writeLog(globalOpts, 'info', healthLine);
  writeLog(globalOpts, 'info', usageLine);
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
