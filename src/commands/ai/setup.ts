import * as p from '@clack/prompts';
import type { Command } from 'commander';
import {
  listGeminiModelsWithMeta,
  maskSecret,
  resolveAiConfig,
  saveGeminiVerificationStatus,
  verifyGeminiConnection,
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
import { buildModelSelectOptions, runChangeGeminiModel } from './model.ts';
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

    // Inner loop lets the user pick a different model without re-pasting the key
    while (true) {
      const initialModel = models.some((m) => m.id === currentModelId)
        ? currentModelId
        : models[0].id;

      const selectedId = await p.select({
        message:
          hiddenCount > 0
            ? `Select a Gemini text model (${models.length} shown · ${hiddenCount} specialized hidden):`
            : 'Select a Gemini text model to activate:',
        initialValue: initialModel,
        options: buildModelSelectOptions(models, currentModelId),
      });
      if (p.isCancel(selectedId)) throw new CliCancelledError('Gemini setup cancelled.');
      const selectedModel = models.find((m) => m.id === String(selectedId)) || models[0];

      const verification = await withSpinner(
        `Testing live connection with ${selectedModel.id}...`,
        () =>
          verifyGeminiConnection(apiKey, selectedModel.id, {
            displayName: selectedModel.displayName,
            availableModelCount: models.length,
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
        c,
        interactive: true,
        showTip: true,
      });
      return;
    }
  }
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
              { value: 'change_model', label: 'Change active model', hint: `keeps saved key (current: ${currentModel})` },
              { value: 'replace_key', label: 'Replace Gemini API key', hint: 'connect & pick a live model' },
              { value: 'test', label: 'Test live connection', hint: 'check active model & latency' },
              { value: 'clear', label: 'Clear saved key', hint: 'remove Gemini settings from tele_manager.db' },
            ],
          });
          if (p.isCancel(action)) throw new CliCancelledError('Gemini setup cancelled.');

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
      const preview = resolveAiConfig({
        apiKey: apiKeyFlag,
        model: modelFlag,
        configPath: globalOpts.configPath,
        ignoreConfig: globalOpts.ignoreConfig,
      });

      if (globalOpts.dryRun) {
        const dryPayload = {
          ok: true,
          dry_run: true,
          provider: 'gemini',
          model: preview.chat.model,
          api_key_masked: maskSecret(preview.chat.apiKey),
        };
        if (globalOpts.json) emitJson(dryPayload);
        else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would save Gemini config: model=${preview.chat.model}, key=${maskSecret(preview.chat.apiKey)}`
          );
        }
        return;
      }

      db.setAiSetting('ai.provider', 'gemini');
      if (apiKeyFlag) db.setAiSetting('ai.api_key', apiKeyFlag, { secret: true });
      if (modelFlag) db.setAiSetting('ai.model', modelFlag);

      const saved = resolveAiConfig({
        configPath: globalOpts.configPath,
        ignoreConfig: globalOpts.ignoreConfig,
      });
      const maskedKey = maskSecret(saved.chat.apiKey);

      let verification = null;
      if (cmdOpts.test !== false && saved.configured) {
        verification = await withSpinner(
          `Testing live connection to ${saved.chat.model}...`,
          () =>
            verifyGeminiConnection(saved.chat.apiKey, saved.chat.model, {
              baseUrl: saved.chat.baseUrl,
            }),
          { json: globalOpts.json, color: globalOpts.color }
        );
        saveGeminiVerificationStatus(verification);
      }

      if (globalOpts.json) {
        emitJson({
          ok: true,
          saved: true,
          connected: verification ? verification.connected : null,
          provider: 'gemini',
          model: saved.chat.model,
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
          c,
          interactive: false,
          showTip: true,
        });
      } else if (verification && !verification.connected) {
        writeLog(
          globalOpts,
          'warn',
          `Saved Gemini config (${saved.chat.model} | ${maskedKey}), but live test failed: ${verification.errorMessage}`
        );
      } else {
        writeLog(
          globalOpts,
          'success',
          `Saved Gemini config: ${c.bold(saved.chat.model)} | Key: ${maskedKey}`
        );
      }
      writeLog(globalOpts, 'info', c.dim(GEMINI_PRIVACY_NOTE));
    });
}
