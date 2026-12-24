import * as p from '@clack/prompts';
import type { Command } from 'commander';
import {
  formatTokenLimit,
  listGeminiModels,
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
import { printConnectedCard } from './status.ts';

interface AiModelCmdOptions {
  list?: boolean;
  set?: string;
}

export interface RunChangeGeminiModelOptions {
  list?: boolean;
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
  let spinner: ReturnType<typeof p.spinner> | null = null;
  if (interactive && !globalOpts.json) {
    spinner = p.spinner();
    spinner.start('Connecting to Gemini & fetching available models...');
  }

  let models: GeminiModelInfo[];
  try {
    models = await listGeminiModels(resolved.chat.apiKey, {
      fetchImpl: opts.fetchImpl,
      baseUrl: resolved.chat.baseUrl,
    });
    if (spinner) spinner.stop(`Found ${models.length} live Gemini model(s).`);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (spinner) spinner.stop('Connection Failed');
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

  if (models.length === 0) {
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
        count: models.length,
        models: models.map((m) => ({
          id: m.id,
          display_name: m.displayName,
          description: m.description,
          input_token_limit: m.inputTokenLimit,
          output_token_limit: m.outputTokenLimit,
          current: m.id === resolved.chat.model,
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
    process.stdout.write(`\n${table}\n\n${c.dim(`${models.length} model(s) available for ${maskedKey}.`)}\n`);
    return;
  }

  let selectedModel: GeminiModelInfo | undefined;

  if (opts.set) {
    const normalizedTarget = opts.set.trim().replace(/^models\//, '');
    selectedModel = models.find(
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
  } else {
    if (!interactive) {
      throw new CliExitError(
        "Pass '--list' to inspect models, '--set <model_id>' to switch non-interactively, or run in an interactive terminal.",
        2
      );
    }

    const pickedId = await p.select({
      message: 'Select active Gemini model:',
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
      available_model_count: models.length,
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

  let testSpinner: ReturnType<typeof p.spinner> | null = null;
  if (interactive && !globalOpts.json) {
    testSpinner = p.spinner();
    testSpinner.start(`Testing live connection with ${selectedModel.id}...`);
  }

  const verification = await verifyGeminiConnection(resolved.chat.apiKey, selectedModel.id, {
    fetchImpl: opts.fetchImpl,
    baseUrl: resolved.chat.baseUrl,
    displayName: selectedModel.displayName,
    availableModelCount: models.length,
  });

  if (testSpinner) {
    testSpinner.stop(verification.connected ? 'Live connection verified.' : 'Connection Failed');
  }

  if (!verification.connected) {
    saveGeminiVerificationStatus(verification, {
      displayName: selectedModel.displayName,
      availableModelCount: models.length,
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
    availableModelCount: models.length,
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
      available_model_count: models.length,
    });
    return;
  }

  printConnectedCard({
    status: verification,
    maskedKey,
    displayName: selectedModel.displayName,
    availableModelCount: models.length,
    c,
    interactive,
    showTip: false,
  });
}

export function registerAiModelCommand(aiCmd: Command): void {
  aiCmd
    .command('model')
    .description('Switch or list live Gemini models using your saved API key (no re-entry needed)')
    .option('--list', 'List all live generateContent models available to your Gemini API key')
    .option('--set <model_id>', 'Validate and switch directly to the given Gemini model ID')
    .action(async (cmdOpts: AiModelCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      await initializeCoreStorage();
      await runChangeGeminiModel({
        list: Boolean(cmdOpts.list),
        set: cmdOpts.set,
        globalOpts,
        interactive,
        c,
      });
    });
}
