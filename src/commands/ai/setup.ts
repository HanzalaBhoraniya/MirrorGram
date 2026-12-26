import * as p from '@clack/prompts';
import type { Command } from 'commander';
import {
  cacheTextModels,
  listGeminiModelsWithMeta,
  maskSecret,
  rankModelsForAuto,
  resolveAiConfig,
  saveGeminiVerificationStatus,
  setActiveAutoModel,
  setAiModelMode,
  verifyGeminiConnection,
  type FetchLike,
  type GeminiConnectionStatus,
  type GeminiModelInfo,
} from '../../core/ai_client.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
  type Colorizer,
  type GlobalCliOptions,
} from '../../core/output.ts';
import { withSpinner } from '../../core/progress.ts';
import {
  AUTO_MODEL_OPTION_VALUE,
  buildModelSelectOptions,
  runChangeGeminiModel,
} from './model.ts';
import { printConnectedCard, runGeminiStatusCheck } from './status.ts';

interface AiSetupCmdOptions {
  apiKey?: string;
  model?: string;
  status?: boolean;
  cached?: boolean;
  clear?: boolean;
  test?: boolean;
}

const GEMINI_PRIVACY_NOTE =
  'Google AI Studio free-tier prompts outside the EU/UK/EEA may be used by Google to improve products. ' +
  'Your Gemini API key is stored encrypted locally (enc:v1: when vault is enabled) and redacted from logs.';

async function runInteractiveNewKeyWizard(
  globalOpts: GlobalCliOptions,
  c: Colorizer,
  currentModelId: string
): Promise<void> {
  p.note(GEMINI_PRIVACY_NOTE, 'Gemini Privacy Note');

  while (true) {
    const keyInput = await p.password({
      message: 'Paste your Gemini API key (stored encrypted locally):',
      validate: (val) => {
        if (!val || !String(val).trim()) return 'Please paste your Gemini API key.';
      },
    });
    if (p.isCancel(keyInput)) throw new CliCancelledError('Gemini setup cancelled.');
    const apiKey = String(keyInput || '').trim();
    const maskedKey = maskSecret(apiKey);

    let models: GeminiModelInfo[];
    let hiddenCount = 0;
    try {
      const meta = await withSpinner(
        'Connecting to Gemini & fetching available text models...',
        () => listGeminiModelsWithMeta(apiKey),
        { json: globalOpts.json, color: globalOpts.color }
      );
      models = meta.models;
      hiddenCount = meta.hiddenCount;
      const hiddenNote =
        hiddenCount > 0 ? ` (${hiddenCount} non-text/specialized models hidden)` : '';
      p.log.success(`Showing ${models.length} text model(s)${c.dim(hiddenNote)}.`);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      p.log.error(`${c.red('●')} ${c.bold(c.red('Connection Failed'))} — ${reason}`);
      const retry = await p.confirm({
        message: 'Try pasting a different Gemini API key?',
        initialValue: true,
      });
      if (p.isCancel(retry) || !retry) {
        throw new CliCancelledError('Gemini setup cancelled.');
      }
      continue;
    }

    if (models.length === 0) {
      p.log.error(
        `${c.red('●')} ${c.bold(c.red('Connection Failed'))} — No general-purpose text Gemini models supporting generateContent were returned.`
      );
      const retry = await p.confirm({
        message: 'Try pasting a different Gemini API key?',
        initialValue: true,
      });
      if (p.isCancel(retry) || !retry) {
        throw new CliCancelledError('Gemini setup cancelled.');
      }
      continue;
    }

    // Cache filtered text models for 12h so Auto mode avoids repeated models.list calls
    cacheTextModels(models, new Date().toISOString(), apiKey);

    // Inner loop lets the user pick Auto or a pinned model without re-pasting the key
    while (true) {
      const selectedId = await p.select({
        message:
          hiddenCount > 0
            ? `Select Gemini mode or text model (${models.length} shown · ${hiddenCount} specialized hidden):`
            : 'Select Gemini mode or text model to activate:',
        initialValue: AUTO_MODEL_OPTION_VALUE,
        options: buildModelSelectOptions(models, currentModelId, {
          includeAuto: true,
          isAutoActive: false,
        }),
      });
      if (p.isCancel(selectedId)) throw new CliCancelledError('Gemini setup cancelled.');

      if (String(selectedId) === AUTO_MODEL_OPTION_VALUE) {
        const ranked = rankModelsForAuto(models, 'routing');
        let winner: GeminiModelInfo | null = null;
        let verification = null;
        const maxProbes = Math.min(ranked.length, 4);
        for (let i = 0; i < maxProbes; i++) {
          const candidate = ranked[i];
          const v = await withSpinner(
            i === 0
              ? `Testing fastest candidate ${candidate.id}...`
              : `Auto: ${ranked[i - 1].id} unavailable → trying ${candidate.id}...`,
            () =>
              verifyGeminiConnection(apiKey, candidate.id, {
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
          p.log.error(
            `${c.red('●')} ${c.bold(c.red('Connection Failed'))} — None of the top Auto candidates responded.`
          );
          const nextAction = await p.select({
            message: 'How would you like to proceed?',
            options: [
              { value: 'pick_model', label: 'Pick a specific model manually', hint: 'Keep this API key' },
              { value: 'retry_key', label: 'Paste a different Gemini API key' },
              { value: 'cancel', label: 'Cancel setup' },
            ],
          });
          if (p.isCancel(nextAction) || nextAction === 'cancel') {
            throw new CliCancelledError('Gemini setup cancelled.');
          }
          if (nextAction === 'pick_model') continue;
          break;
        }

        if (globalOpts.dryRun) {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Verified Auto winner ${winner.id} (${verification.latencyMs ?? 0} ms) for ${maskedKey}; skipping database write.`
          );
          return;
        }

        db.setAiSetting('ai.provider', 'gemini');
        db.setAiSetting('ai.api_key', apiKey, { secret: true });
        setAiModelMode('auto');
        setActiveAutoModel(winner.id);
        db.setAiSetting('ai.model', winner.id);
        saveGeminiVerificationStatus(verification, {
          displayName: winner.displayName,
          availableModelCount: models.length,
        });

        printConnectedCard({
          status: verification,
          maskedKey,
          displayName: winner.displayName,
          availableModelCount: models.length,
          mode: 'auto',
          c,
          interactive: true,
          showTip: true,
        });
        return;
      }

      const selectedModel = models.find((m) => m.id === String(selectedId)) || models[0];

      const verification = await withSpinner(
        `Testing live connection with ${selectedModel.id}...`,
        () =>
          verifyGeminiConnection(apiKey, selectedModel.id, {
            displayName: selectedModel.displayName,
            availableModelCount: models.length,
            isAutoMode: false,
          }),
        { json: globalOpts.json, color: globalOpts.color }
      );

      if (!verification.connected) {
        p.log.error(
          `${c.red('●')} ${c.bold(c.red('Connection Failed'))} — ${
            verification.errorMessage || 'Unable to verify selected model.'
          }`
        );
        const nextAction = await p.select({
          message: 'How would you like to proceed?',
          options: [
            { value: 'pick_model', label: 'Pick a different model', hint: 'Keep this API key' },
            { value: 'retry_key', label: 'Paste a different Gemini API key' },
            { value: 'cancel', label: 'Cancel setup' },
          ],
        });
        if (p.isCancel(nextAction) || nextAction === 'cancel') {
          throw new CliCancelledError('Gemini setup cancelled.');
        }
        if (nextAction === 'pick_model') continue;
        break;
      }

      if (globalOpts.dryRun) {
        writeLog(
          globalOpts,
          'info',
          `[dry-run] Verified ${selectedModel.id} (${verification.latencyMs ?? 0} ms) for ${maskedKey}; skipping database write.`
        );
        return;
      }

      db.setAiSetting('ai.provider', 'gemini');
      db.setAiSetting('ai.api_key', apiKey, { secret: true });
      setAiModelMode('manual');
      db.setAiSetting('ai.model', selectedModel.id);
      saveGeminiVerificationStatus(verification, {
        displayName: selectedModel.displayName,
        availableModelCount: models.length,
      });

      printConnectedCard({
        status: verification,
        maskedKey,
        displayName: selectedModel.displayName,
        availableModelCount: models.length,
        mode: 'manual',
        c,
        interactive: true,
        showTip: true,
      });
      return;
    }
  }
}

export interface RunScriptedAiSetupOptions {
  apiKey?: string;
  model?: string;
  skipTest?: boolean;
  globalOpts: GlobalCliOptions;
  c: Colorizer;
  fetchImpl?: FetchLike;
}

export async function runScriptedAiSetup(opts: RunScriptedAiSetupOptions): Promise<void> {
  const { globalOpts, c } = opts;
  const apiKeyFlag = opts.apiKey?.trim();
  const modelFlag = opts.model?.trim().replace(/^models\//, '');

  const preview = resolveAiConfig({
    apiKey: apiKeyFlag,
    model: modelFlag,
    configPath: globalOpts.configPath,
    ignoreConfig: globalOpts.ignoreConfig,
  });

  const effectiveKey = apiKeyFlag || preview.chat.apiKey;
  const maskedKey = maskSecret(effectiveKey);

  if (globalOpts.dryRun) {
    const dryPayload = {
      ok: true,
      dry_run: true,
      provider: 'gemini',
      mode: modelFlag ? 'manual' : 'auto',
      model: modelFlag || preview.chat.model,
      api_key_masked: maskedKey,
    };
    if (globalOpts.json) emitJson(dryPayload);
    else {
      writeLog(
        globalOpts,
        'info',
        `[dry-run] Would save Gemini config: mode=${modelFlag ? 'manual' : 'auto'}, model=${modelFlag || preview.chat.model}, key=${maskedKey}`
      );
    }
    return;
  }

  let selectedMode: 'auto' | 'manual' = modelFlag ? 'manual' : 'auto';
  let selectedModelId = modelFlag || preview.chat.model;
  let selectedDisplayName: string | undefined;
  let availableModelCount: number | null = null;
  let verification: GeminiConnectionStatus | null = null;

  if (!opts.skipTest && effectiveKey) {
    if (!modelFlag) {
      let models: GeminiModelInfo[];
      try {
        const meta = await withSpinner(
          'Connecting to Gemini & fetching available text models...',
          () =>
            listGeminiModelsWithMeta(effectiveKey, {
              fetchImpl: opts.fetchImpl,
              baseUrl: preview.chat.baseUrl,
            }),
          { json: globalOpts.json, color: globalOpts.color }
        );
        models = meta.models;
        availableModelCount = models.length;
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (globalOpts.json) {
          emitJson({
            ok: false,
            saved: false,
            connected: false,
            provider: 'gemini',
            mode: 'auto',
            api_key_masked: maskedKey,
            error: reason,
          });
        }
        throw new CliExitError(
          `● Connection Failed — ${reason} (API key was not saved.)`,
          1,
          { alreadyEmittedJson: globalOpts.json }
        );
      }

      if (models.length === 0) {
        const reason =
          'No general-purpose text Gemini models supporting generateContent were returned for this API key.';
        if (globalOpts.json) {
          emitJson({
            ok: false,
            saved: false,
            connected: false,
            provider: 'gemini',
            mode: 'auto',
            api_key_masked: maskedKey,
            error: reason,
          });
        }
        throw new CliExitError(
          `● Connection Failed — ${reason} (API key was not saved.)`,
          1,
          { alreadyEmittedJson: globalOpts.json }
        );
      }

      const ranked = rankModelsForAuto(models, 'routing');
      const maxProbes = Math.min(ranked.length, 4);
      let winner: GeminiModelInfo | null = null;
      let lastFailure: GeminiConnectionStatus | null = null;

      for (let i = 0; i < maxProbes; i++) {
        const candidate = ranked[i];
        const v = await withSpinner(
          i === 0
            ? `Testing fastest candidate ${candidate.id}...`
            : `Auto: ${ranked[i - 1].id} unavailable → trying ${candidate.id}...`,
          () =>
            verifyGeminiConnection(effectiveKey, candidate.id, {
              fetchImpl: opts.fetchImpl,
              baseUrl: preview.chat.baseUrl,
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
        lastFailure = v;
      }

      if (!winner || !verification) {
        const reason =
          lastFailure?.errorMessage ||
          'None of the top Gemini Auto candidates responded to a live test.';
        if (globalOpts.json) {
          emitJson({
            ok: false,
            saved: false,
            connected: false,
            provider: 'gemini',
            mode: 'auto',
            api_key_masked: maskedKey,
            error_code: lastFailure?.errorCode ?? null,
            error: reason,
          });
        }
        throw new CliExitError(
          `● Connection Failed — ${reason} (API key was not saved.)`,
          1,
          { alreadyEmittedJson: globalOpts.json }
        );
      }

      selectedMode = 'auto';
      selectedModelId = winner.id;
      selectedDisplayName = winner.displayName;
      cacheTextModels(models, new Date().toISOString(), effectiveKey);
    } else {
      verification = await withSpinner(
        `Testing live connection to ${modelFlag}...`,
        () =>
          verifyGeminiConnection(effectiveKey, modelFlag, {
            fetchImpl: opts.fetchImpl,
            baseUrl: preview.chat.baseUrl,
          }),
        { json: globalOpts.json, color: globalOpts.color }
      );

      if (!verification.connected) {
        const reason = verification.errorMessage || 'Unable to verify Gemini API key and model.';
        if (globalOpts.json) {
          emitJson({
            ok: false,
            saved: false,
            connected: false,
            provider: 'gemini',
            mode: 'manual',
            model: modelFlag,
            api_key_masked: maskedKey,
            latency_ms: verification.latencyMs,
            error_code: verification.errorCode ?? null,
            error: reason,
          });
        }
        throw new CliExitError(
          `● Connection Failed — ${reason} (API key was not saved.)`,
          1,
          { alreadyEmittedJson: globalOpts.json }
        );
      }

      selectedMode = 'manual';
      selectedModelId = modelFlag;
    }
  }

  db.setAiSetting('ai.provider', 'gemini');
  if (apiKeyFlag) db.setAiSetting('ai.api_key', apiKeyFlag, { secret: true });
  setAiModelMode(selectedMode);
  if (selectedMode === 'auto' && verification?.connected) {
    setActiveAutoModel(selectedModelId);
  }
  db.setAiSetting('ai.model', selectedModelId);
  if (verification) {
    saveGeminiVerificationStatus(verification, {
      displayName: selectedDisplayName,
      availableModelCount: availableModelCount ?? undefined,
    });
  }

  if (globalOpts.json) {
    emitJson({
      ok: true,
      saved: true,
      connected: verification ? verification.connected : null,
      provider: 'gemini',
      mode: selectedMode,
      model: selectedModelId,
      display_name: selectedDisplayName ?? selectedModelId,
      available_model_count: availableModelCount,
      api_key_masked: maskedKey,
      latency_ms: verification?.latencyMs ?? null,
      checked_at: verification?.checkedAt ?? null,
      error: verification?.errorMessage ?? null,
      privacy_note: GEMINI_PRIVACY_NOTE,
    });
    return;
  }

  if (verification && verification.connected) {
    printConnectedCard({
      status: verification,
      maskedKey,
      displayName: selectedDisplayName,
      availableModelCount,
      mode: selectedMode,
      c,
      interactive: false,
      showTip: true,
    });
  } else {
    writeLog(
      globalOpts,
      'success',
      `Saved Gemini config: ${c.bold(selectedModelId)} (${selectedMode}) | Key: ${maskedKey}`
    );
  }
  writeLog(globalOpts, 'info', c.dim(GEMINI_PRIVACY_NOTE));
}

export function registerAiSetupCommand(aiCmd: Command): void {
  aiCmd
    .command('setup')
    .description('Connect your Gemini API key with live model selection, check status, or clear saved key')
    .option('--api-key <key>', 'Gemini API key from Google AI Studio (scripted setup)')
    .option('--model <model>', 'Gemini model ID override (scripted setup)')
    .option('--status', 'Show live Gemini connection status without modifying settings')
    .option('--cached', 'With --status, show the cached status without a network call')
    .option('--clear', 'Remove all saved Gemini AI settings and key from tele_manager.db')
    .option('--no-test', 'Skip the live connectivity check when saving via flags')
    .action(async (cmdOpts: AiSetupCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      await initializeCoreStorage();

      if (cmdOpts.clear) {
        if (globalOpts.dryRun) {
          const payload = { ok: true, dry_run: true, action: 'clear_ai_settings' };
          if (globalOpts.json) emitJson(payload);
          else writeLog(globalOpts, 'info', '[dry-run] Would clear all saved Gemini AI settings from tele_manager.db.');
          return;
        }
        const cleared = db.clearAiSettings();
        const payload = { ok: true, cleared_keys: cleared };
        if (globalOpts.json) emitJson(payload);
        else writeLog(globalOpts, 'success', `Cleared ${cleared} saved Gemini setting(s) from tele_manager.db.`);
        return;
      }

      if (cmdOpts.status) {
        await runGeminiStatusCheck({
          cached: Boolean(cmdOpts.cached),
          globalOpts,
          interactive,
          c,
        });
        return;
      }

      const apiKeyFlag = cmdOpts.apiKey?.trim();
      const modelFlag = cmdOpts.model?.trim().replace(/^models\//, '');
      const hasExplicitFlag = Boolean(apiKeyFlag || modelFlag);

      if (!hasExplicitFlag) {
        if (!interactive) {
          throw new CliExitError(
            "Provide '--api-key <key>' (and optional '--model <id>'), '--status', '--clear', or run in an interactive terminal.",
            2
          );
        }

        const hasRawSavedKey = Boolean(db.getAiSettingRaw('ai.api_key'));
        let currentModel = 'gemini-2.5-flash';
        try {
          const resolved = resolveAiConfig({
            configPath: globalOpts.configPath,
            ignoreConfig: globalOpts.ignoreConfig,
          });
          currentModel = resolved.chat.model;
        } catch {
          // Vault may be locked; user can still replace/clear key
        }

        if (hasRawSavedKey) {
          const action = await p.select({
            message: 'A Gemini API key is already saved. What would you like to do?',
            options: [
              { value: 'auto_mode', label: 'Enable Auto mode (Recommended)', hint: 'fastest free model + automatic failover' },
              { value: 'change_model', label: 'Change active model', hint: `keeps saved key (current: ${currentModel})` },
              { value: 'replace_key', label: 'Replace Gemini API key', hint: 'connect & pick a live model' },
              { value: 'test', label: 'Test live connection', hint: 'check active model & latency' },
              { value: 'clear', label: 'Clear saved key', hint: 'remove Gemini settings from tele_manager.db' },
            ],
          });
          if (p.isCancel(action)) throw new CliCancelledError('Gemini setup cancelled.');

          if (action === 'auto_mode') {
            await runChangeGeminiModel({ auto: true, globalOpts, interactive, c });
            return;
          }
          if (action === 'change_model') {
            await runChangeGeminiModel({ globalOpts, interactive, c });
            return;
          }
          if (action === 'test') {
            await runGeminiStatusCheck({ cached: false, globalOpts, interactive, c });
            return;
          }
          if (action === 'clear') {
            const confirmClear = await p.confirm({
              message: 'Remove your saved Gemini API key and settings from tele_manager.db?',
              initialValue: false,
            });
            if (p.isCancel(confirmClear) || !confirmClear) {
              throw new CliCancelledError('Clear cancelled.');
            }
            const cleared = db.clearAiSettings();
            writeLog(globalOpts, 'success', `Cleared ${cleared} saved Gemini setting(s).`);
            return;
          }
        }

        await runInteractiveNewKeyWizard(globalOpts, c, currentModel);
        return;
      }

      // Scripted flag path (`--api-key` and/or `--model`)
      await runScriptedAiSetup({
        apiKey: apiKeyFlag,
        model: modelFlag,
        skipTest: cmdOpts.test === false,
        globalOpts,
        c,
      });
    });
}
