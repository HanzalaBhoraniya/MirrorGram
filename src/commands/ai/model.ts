import * as p from '@clack/prompts';
import type { Command } from 'commander';
import {
  formatTokenLimit,
  isTextGenerationModel,
  listGeminiModelsWithMeta,
  maskSecret,
  resolveAiConfig,
  saveGeminiVerificationStatus,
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
import { withSpinner } from '../../core/progress.ts';
import { printConnectedCard } from './status.ts';

interface AiModelCmdOptions {
  list?: boolean;
  all?: boolean;
  set?: string;
}

export interface RunChangeGeminiModelOptions {
  list?: boolean;
  all?: boolean;
  set?: string;
  globalOpts: GlobalCliOptions;
  interactive: boolean;
  c: Colorizer;
  fetchImpl?: FetchLike;
}

export function buildModelSelectOptions(
  models: GeminiModelInfo[],
  currentModelId: string
): Array<{ value: string; label: string; hint: string }> {
  return models.map((m) => {
    const isCurrent = m.id === currentModelId;
    const baseLabel =
      m.displayName && m.displayName !== m.id ? `${m.displayName} (${m.id})` : m.id;
    const contextHint = formatTokenLimit(m.inputTokenLimit);
    return {
      value: m.id,
      label: isCurrent ? `${baseLabel} (current)` : baseLabel,
      hint: isCurrent ? `active · ${contextHint}` : contextHint,
    };
  });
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
      throw new CliExitError(msg, 1);
    }
    writeLog(globalOpts, 'warn', msg);
    return;
  }

  const maskedKey = maskSecret(resolved.chat.apiKey);
  const includeAll = Boolean(opts.list && opts.all);

  let models: GeminiModelInfo[];
  let allModels: GeminiModelInfo[];
  let textModelCount = 0;
  let hiddenCount = 0;
  try {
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
    throw new CliExitError(`● Connection Failed — ${reason}`, 1);
  }

  const effectivePool = opts.set ? allModels : models;
  if (effectivePool.length === 0) {
    throw new CliExitError(
      'No Gemini models supporting generateContent were returned for this API key.',
      1
    );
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
      message: 'Select active Gemini text model:',
      initialValue: models.some((m) => m.id === resolved.chat.model)
        ? resolved.chat.model
        : models[0].id,
      options: buildModelSelectOptions(models, resolved.chat.model),
    });
    if (p.isCancel(pickedId)) throw new CliCancelledError('Model selection cancelled.');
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
      1
    );
  }

  db.setAiSetting('ai.provider', 'gemini');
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
    .description('Switch or list live Gemini models using your saved API key (no re-entry needed)')
    .option('--list', 'List live general-purpose text Gemini models available to your API key')
    .option('--all', 'With --list, include specialized/non-text generateContent models for debugging')
    .option('--set <model_id>', 'Validate and switch directly to the given Gemini model ID')
    .action(async (cmdOpts: AiModelCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      await initializeCoreStorage();
      await runChangeGeminiModel({
        list: Boolean(cmdOpts.list),
        all: Boolean(cmdOpts.all),
        set: cmdOpts.set,
        globalOpts,
        interactive,
        c,
      });
    });
}
