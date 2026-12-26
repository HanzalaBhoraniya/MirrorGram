import * as p from '@clack/prompts';
import type { Command } from 'commander';
import {
  cacheTextModels,
  formatCooldownBadge,
  formatTokenLimit,
  getCachedOrFetchTextModels,
  isTextGenerationModel,
  listGeminiModelsWithMeta,
  maskSecret,
  rankModelsForAuto,
  resolveAiConfig,
  saveGeminiVerificationStatus,
  setActiveAutoModel,
  setAiModelMode,
  verifyGeminiConnection,
  type FetchLike,
  type GeminiModelInfo,
} from '../../core/ai_client.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  renderTable,
  resolveGlobalOptions,
  writeLog,
  type Colorizer,
  type GlobalCliOptions,
} from '../../core/output.ts';
import { MissingPrerequisiteError } from '../../core/prerequisites.ts';
import { withSpinner } from '../../core/progress.ts';
import { printConnectedCard } from './status.ts';

export const AUTO_MODEL_OPTION_VALUE = '__auto__';

interface AiModelCmdOptions {
  list?: boolean;
  all?: boolean;
  set?: string;
  auto?: boolean;
  refresh?: boolean;
  resetHealth?: boolean;
}

export interface RunChangeGeminiModelOptions {
  list?: boolean;
  all?: boolean;
  set?: string;
  auto?: boolean;
  refresh?: boolean;
  resetHealth?: boolean;
  globalOpts: GlobalCliOptions;
  interactive: boolean;
  c: Colorizer;
  fetchImpl?: FetchLike;
}

export function buildModelSelectOptions(
  models: GeminiModelInfo[],
  currentModelId: string,
  options: { includeAuto?: boolean; isAutoActive?: boolean } = {}
): Array<{ value: string; label: string; hint: string }> {
  const healthMap = new Map(
    db.listAiModelHealth().map((h) => [h.model_id, h])
  );
  const items: Array<{ value: string; label: string; hint: string }> = [];
  if (options.includeAuto) {
    items.push({
      value: AUTO_MODEL_OPTION_VALUE,
      label: options.isAutoActive
        ? '★ Auto (Recommended — auto-select & failover) (active)'
        : '★ Auto (Recommended — auto-select & failover)',
      hint: options.isAutoActive
        ? `active · fastest free model + failover`
        : 'fastest free model + automatic failover',
    });
  }
  for (const m of models) {
    const isCurrent = !options.isAutoActive && m.id === currentModelId;
    const baseLabel =
      m.displayName && m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id;
    const badge = formatCooldownBadge(healthMap.get(m.id));
    const contextHint = formatTokenLimit(m.inputTokenLimit);
    const labelParts = [baseLabel];
    if (isCurrent) labelParts.push('(current)');
    if (badge) labelParts.push(badge);
    items.push({
      value: m.id,
      label: labelParts.join(' '),
      hint: isCurrent ? `active · ${contextHint}` : contextHint,
    });
  }
  return items;
}

export async function runChangeGeminiModel(opts: RunChangeGeminiModelOptions): Promise<void> {
  const { globalOpts, interactive, c } = opts;

  const resolved = resolveAiConfig({
    configPath: globalOpts.configPath,
    ignoreConfig: globalOpts.ignoreConfig,
  });

  if (!resolved.configured) {
    const msg = "No Gemini API key is configured yet. Run 'mirrorgram ai setup' to connect Gemini.";
    if (globalOpts.json) {
      emitJson({ ok: false, configured: false, error: msg });
      throw new MissingPrerequisiteError('gemini_key', {
        message: msg,
        actionLabel: 'configure Gemini model',
      });
    }
    writeLog(globalOpts, 'warn', msg);
    return;
  }

  if (opts.resetHealth) {
    if (globalOpts.dryRun) {
      if (globalOpts.json) emitJson({ ok: true, dry_run: true, action: 'reset_health' });
      else writeLog(globalOpts, 'info', '[dry-run] Would clear all Gemini model cooldown/health records.');
      return;
    }
    const cleared = db.resetAiModelHealth();
    if (globalOpts.json) {
      emitJson({ ok: true, reset_health: true, cleared });
      return;
    }
    writeLog(globalOpts, 'success', `Cleared ${cleared} model cooldown/health record(s).`);
    if (!opts.auto && !opts.list && !opts.set && !opts.refresh) return;
  }

  const maskedKey = maskSecret(resolved.chat.apiKey);
  const includeAll = Boolean(opts.list && opts.all);

  let models: GeminiModelInfo[];
  let allModels: GeminiModelInfo[];
  let textModelCount = 0;
  let hiddenCount = 0;
  try {
    if (opts.refresh || includeAll || opts.set) {
      const meta = await withSpinner(
        'Connecting to Gemini & fetching available models...',
        () =>
          listGeminiModelsWithMeta(resolved.chat.apiKey, {
            fetchImpl: opts.fetchImpl,
            baseUrl: resolved.chat.baseUrl,
            includeAll,
          }),
        { json: globalOpts.json, color: globalOpts.color }
      );
      models = meta.models;
      allModels = meta.allModels;
      hiddenCount = meta.hiddenCount;
      textModelCount = meta.totalGenerateContent - meta.hiddenCount;
      if (!includeAll) {
        cacheTextModels(models, new Date().toISOString(), resolved.chat.apiKey);
      } else {
        cacheTextModels(allModels.filter(isTextGenerationModel), new Date().toISOString(), resolved.chat.apiKey);
      }
    } else {
      models = await withSpinner(
        'Loading available Gemini text models...',
        () =>
          getCachedOrFetchTextModels(resolved.chat.apiKey, {
            fetchImpl: opts.fetchImpl,
            baseUrl: resolved.chat.baseUrl,
          }),
        { json: globalOpts.json, color: globalOpts.color }
      );
      allModels = models;
      textModelCount = models.length;
    }
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (globalOpts.json) {
      emitJson({
        ok: false,
        configured: true,
        connected: false,
        api_key_masked: maskedKey,
        error: reason,
      });
    }
    throw new CliExitError(`● Connection Failed — ${reason}`, 1, {
      alreadyEmittedJson: globalOpts.json,
    });
  }

  const effectivePool = opts.set ? allModels : models;
  if (effectivePool.length === 0) {
    throw new CliExitError(
      'No Gemini models supporting generateContent were returned for this API key.',
      1
    );
  }

  const activateAutoMode = async () => {
    const ranked = rankModelsForAuto(models, 'routing');
    if (ranked.length === 0) {
      throw new CliExitError('No healthy text Gemini models found for Auto mode.', 1);
    }
    if (globalOpts.dryRun) {
      const payload = {
        ok: true,
        dry_run: true,
        mode: 'auto',
        provider: 'gemini',
        candidate_model: ranked[0].id,
        fallback_pool_size: ranked.length,
      };
      if (globalOpts.json) emitJson(payload);
      else writeLog(globalOpts, 'info', `[dry-run] Would enable Auto mode (first candidate: ${ranked[0].id}).`);
      return;
    }

    let winner: GeminiModelInfo | null = null;
    let verification = null;
    for (let i = 0; i < Math.min(ranked.length, 4); i++) {
      const candidate = ranked[i];
      const v = await withSpinner(
        i === 0
          ? `Testing fastest candidate ${candidate.id}...`
          : `Auto: trying next candidate ${candidate.id}...`,
        () =>
          verifyGeminiConnection(resolved.chat.apiKey, candidate.id, {
            fetchImpl: opts.fetchImpl,
            baseUrl: resolved.chat.baseUrl,
            displayName: candidate.displayName,
            availableModelCount: models.length,
            isAutoMode: true,
          }),
        { json: globalOpts.json, color: globalOpts.color }
      );
      if (v.connected) {
        winner = candidate;
        verification = v;
        break;
      }
    }

    if (!winner || !verification) {
      throw new CliExitError('● Connection Failed — None of the top Gemini Auto candidates responded.', 1);
    }

    db.setAiSetting('ai.provider', 'gemini');
    setAiModelMode('auto');
    setActiveAutoModel(winner.id);
    db.setAiSetting('ai.model', winner.id);
    saveGeminiVerificationStatus(verification, {
      displayName: winner.displayName,
      availableModelCount: models.length,
    });

    if (globalOpts.json) {
      emitJson({
        ok: true,
        connected: true,
        mode: 'auto',
        provider: 'gemini',
        api_key_masked: maskedKey,
        model: winner.id,
        display_name: winner.displayName,
        latency_ms: verification.latencyMs,
        fallback_pool_size: models.length,
      });
      return;
    }

    printConnectedCard({
      status: verification,
      maskedKey,
      displayName: winner.displayName,
      availableModelCount: models.length,
      mode: 'auto',
      c,
      interactive,
      showTip: false,
    });
  };

  if (opts.auto) {
    await activateAutoMode();
    return;
  }

  if (opts.list) {
    if (globalOpts.json) {
      emitJson({
        ok: true,
        provider: 'gemini',
        api_key_masked: maskedKey,
        current_model: resolved.chat.model,
        include_all: includeAll,
        count: models.length,
        hidden_count: includeAll ? 0 : hiddenCount,
        models: models.map((m) => ({
          id: m.id,
          display_name: m.displayName,
          description: m.description,
          input_token_limit: m.inputTokenLimit,
          output_token_limit: m.outputTokenLimit,
          current: m.id === resolved.chat.model,
          text_model: isTextGenerationModel(m),
        })),
      });
      return;
    }

    const table = renderTable(
      ['Model ID', 'Display Name', 'Context', 'Status'],
      models.map((m) => [
        m.id === resolved.chat.model ? c.cyan(c.bold(m.id)) : m.id,
        m.displayName,
        formatTokenLimit(m.inputTokenLimit),
        m.id === resolved.chat.model ? c.green('● current') : '',
      ]),
      c
    );
    const summaryLine = includeAll
      ? `Showing all ${models.length} generateContent model(s) for ${maskedKey}.`
      : `Showing ${models.length} text model(s)${
          hiddenCount > 0 ? ` (${hiddenCount} non-text/specialized models hidden)` : ''
        } for ${maskedKey}.`;
    process.stdout.write(`\n${table}\n\n${c.dim(summaryLine)}\n`);
    return;
  }

  let selectedModel: GeminiModelInfo | undefined;

  if (opts.set) {
    const normalizedTarget = opts.set.trim().replace(/^models\//, '');
    selectedModel = allModels.find(
      (m) => m.id.toLowerCase() === normalizedTarget.toLowerCase()
    );
    if (!selectedModel) {
      const sample = models
        .slice(0, 8)
        .map((m) => m.id)
        .join(', ');
      throw new CliExitError(
        `Model "${normalizedTarget}" is not available for this Gemini API key. Available examples: ${sample}`,
        2
      );
    }
    if (!isTextGenerationModel(selectedModel) && !globalOpts.json) {
      writeLog(
        globalOpts,
        'warn',
        `"${selectedModel.id}" appears to be a specialized/non-text model and may not work reliably with AI Assistant chat.`
      );
    }
  } else {
    if (!interactive) {
      throw new CliExitError(
        "Pass '--list' to inspect models, '--set <model_id>' to switch non-interactively, or run in an interactive terminal.",
        2
      );
    }

    if (models.length === 0) {
      throw new CliExitError(
        'No general-purpose text Gemini models supporting generateContent were returned for this API key.',
        1
      );
    }

    if (hiddenCount > 0) {
      p.log.message(
        c.dim(`Showing ${models.length} text models (${hiddenCount} non-text/specialized models hidden)`)
      );
    }

    const pickedId = await p.select({
      message: 'Select active Gemini mode or text model:',
      initialValue:
        resolved.modelMode === 'auto'
          ? AUTO_MODEL_OPTION_VALUE
          : models.some((m) => m.id === resolved.chat.model)
            ? resolved.chat.model
            : AUTO_MODEL_OPTION_VALUE,
      options: buildModelSelectOptions(models, resolved.chat.model, {
        includeAuto: true,
        isAutoActive: resolved.modelMode === 'auto',
      }),
    });
    if (p.isCancel(pickedId)) throw new CliCancelledError('Model selection cancelled.');
    if (String(pickedId) === AUTO_MODEL_OPTION_VALUE) {
      await activateAutoMode();
      return;
    }
    selectedModel = models.find((m) => m.id === String(pickedId));
  }

  if (!selectedModel) {
    throw new CliExitError('Selected Gemini model could not be resolved.', 1);
  }

  if (globalOpts.dryRun) {
    const payload = {
      ok: true,
      dry_run: true,
      provider: 'gemini',
      api_key_masked: maskedKey,
      previous_model: resolved.chat.model,
      next_model: selectedModel.id,
      display_name: selectedModel.displayName,
      available_model_count: textModelCount,
    };
    if (globalOpts.json) {
      emitJson(payload);
    } else {
      writeLog(
        globalOpts,
        'info',
        `[dry-run] Would switch Gemini model from ${resolved.chat.model} to ${c.bold(selectedModel.id)} (${selectedModel.displayName}).`
      );
    }
    return;
  }

  const verification = await withSpinner(
    `Testing live connection with ${selectedModel.id}...`,
    () =>
      verifyGeminiConnection(resolved.chat.apiKey, selectedModel.id, {
        fetchImpl: opts.fetchImpl,
        baseUrl: resolved.chat.baseUrl,
        displayName: selectedModel.displayName,
        availableModelCount: textModelCount,
      }),
    { json: globalOpts.json, color: globalOpts.color }
  );

  if (!verification.connected) {
    saveGeminiVerificationStatus(verification, {
      displayName: selectedModel.displayName,
      availableModelCount: textModelCount,
    });
    if (globalOpts.json) {
      emitJson({
        ok: false,
        connected: false,
        provider: 'gemini',
        api_key_masked: maskedKey,
        model: selectedModel.id,
        display_name: selectedModel.displayName,
        latency_ms: verification.latencyMs,
        error_code: verification.errorCode ?? null,
        error: verification.errorMessage ?? 'Connection failed.',
      });
    }
    throw new CliExitError(
      `● Connection Failed — ${verification.errorMessage || 'Unable to verify selected Gemini model.'}`,
      1,
      { alreadyEmittedJson: globalOpts.json }
    );
  }

  db.setAiSetting('ai.provider', 'gemini');
  setAiModelMode('manual');
  db.setAiSetting('ai.model', selectedModel.id);
  saveGeminiVerificationStatus(verification, {
    displayName: selectedModel.displayName,
    availableModelCount: textModelCount,
  });

  if (globalOpts.json) {
    emitJson({
      ok: true,
      connected: true,
      provider: 'gemini',
      api_key_masked: maskedKey,
      previous_model: resolved.chat.model,
      model: selectedModel.id,
      display_name: selectedModel.displayName,
      latency_ms: verification.latencyMs,
      checked_at: verification.checkedAt,
      available_model_count: textModelCount,
    });
    return;
  }

  printConnectedCard({
    status: verification,
    maskedKey,
    displayName: selectedModel.displayName,
    availableModelCount: textModelCount,
    c,
    interactive,
    showTip: false,
  });
}

export function registerAiModelCommand(aiCmd: Command): void {
  aiCmd
    .command('model')
    .description('Switch or list live Gemini models, enable Auto mode, or reset cooldown health')
    .option('--auto', 'Enable Auto mode (fastest healthy free model + automatic failover)')
    .option('--list', 'List general-purpose text Gemini models available to your API key')
    .option('--all', 'With --list, include specialized/non-text generateContent models for debugging')
    .option('--refresh', 'Force re-fetch the live model list from Gemini (bypass 12h cache)')
    .option('--reset-health', 'Clear stored model cooldown and failure history')
    .option('--set <model_id>', 'Validate and pin directly to the given Gemini model ID (manual mode)')
    .action(async (cmdOpts: AiModelCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      await initializeCoreStorage();
      await runChangeGeminiModel({
        auto: Boolean(cmdOpts.auto),
        list: Boolean(cmdOpts.list),
        all: Boolean(cmdOpts.all),
        refresh: Boolean(cmdOpts.refresh),
        resetHealth: Boolean(cmdOpts.resetHealth),
        set: cmdOpts.set,
        globalOpts,
        interactive,
        c,
      });
    });
}
