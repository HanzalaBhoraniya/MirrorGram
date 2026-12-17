import * as p from '@clack/prompts';
import type { Command } from 'commander';
import {
  maskSecret,
  normalizeAiProvider,
  normalizeSttProvider,
  PROVIDER_DEFAULTS,
  resolveAiConfig,
  STT_DEFAULTS,
  testAiConnection,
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
} from '../../core/output.ts';

interface AiSetupCmdOptions {
  provider?: string;
  apiKey?: string;
  model?: string;
  baseUrl?: string;
  sttProvider?: string;
  sttKey?: string;
  sttModel?: string;
  sttBaseUrl?: string;
  localSttCmd?: string;
  fallbackProvider?: string;
  fallbackModel?: string;
  status?: boolean;
  clear?: boolean;
  test?: boolean;
}

const AI_PRIVACY_NOTE =
  'Privacy note: Gemini API free tier prompts/media may be reviewed by Google under its free-tier terms. ' +
  'Groq, OpenRouter, or custom endpoints send selected text/audio to those third-party APIs. ' +
  'Use Ollama + local Whisper CLI (`--stt-provider local`) to keep 100% of processing offline.';

export function registerAiSetupCommand(aiCmd: Command): void {
  aiCmd
    .command('setup')
    .description('Configure BYOK AI & Speech-to-Text providers, inspect status, or clear saved keys')
    .option('--provider <name>', 'Chat/reasoning provider: gemini, groq, openrouter, ollama, custom')
    .option('--api-key <key>', 'API key for the chat/reasoning provider')
    .option('--model <model>', 'Model ID override (e.g. gemini-2.5-flash, llama-3.3-70b-versatile)')
    .option('--base-url <url>', 'Custom OpenAI-compatible or Gemini base URL')
    .option('--stt-provider <name>', 'Voice transcription provider: groq, custom, local')
    .option('--stt-key <key>', 'API key for Whisper speech-to-text')
    .option('--stt-model <model>', 'STT model ID (default: whisper-large-v3-turbo)')
    .option('--stt-base-url <url>', 'Custom OpenAI-compatible /audio/transcriptions base URL')
    .option('--local-stt-cmd <cmd>', 'Local CLI template for offline STT (e.g. "whisper {file} --output_format txt")')
    .option('--fallback-provider <name>', 'Optional fallback chat provider on HTTP 429/5xx')
    .option('--fallback-model <model>', 'Optional fallback chat model ID')
    .option('--status', 'Show current resolved AI/STT profile status without modifying anything')
    .option('--clear', 'Remove all saved AI settings and keys from tele_manager.db')
    .option('--no-test', 'Skip the live connectivity check after saving')
    .action(async (cmdOpts: AiSetupCmdOptions, command: Command) => {
      const globalOpts = resolveGlobalOptions(command);
      const c = createColorizer(globalOpts.color);
      const interactive = canPromptInteractively(globalOpts);

      await initializeCoreStorage();

      if (cmdOpts.clear) {
        if (globalOpts.dryRun) {
          const payload = { ok: true, dry_run: true, action: 'clear_ai_settings' };
          if (globalOpts.json) emitJson(payload);
          else writeLog(globalOpts, 'info', '[dry-run] Would clear all saved AI settings from tele_manager.db.');
          return;
        }
        const cleared = db.clearAiSettings();
        const payload = { ok: true, cleared_keys: cleared };
        if (globalOpts.json) emitJson(payload);
        else writeLog(globalOpts, 'success', `Cleared ${cleared} saved AI setting(s) from tele_manager.db.`);
        return;
      }

      if (cmdOpts.status) {
        const resolved = resolveAiConfig({
          configPath: globalOpts.configPath,
          ignoreConfig: globalOpts.ignoreConfig,
        });
        const stats = db.getAiArchiveStats();
        const statusPayload = {
          ok: true,
          configured: resolved.configured,
          stt_configured: resolved.sttConfigured,
          chat: {
            provider: resolved.chat.provider,
            model: resolved.chat.model,
            base_url: resolved.chat.baseUrl,
            api_key_masked: maskSecret(resolved.chat.apiKey),
            provider_source: resolved.sources.provider,
            api_key_source: resolved.sources.apiKey,
          },
          fallback: resolved.fallback
            ? {
                provider: resolved.fallback.provider,
                model: resolved.fallback.model,
                base_url: resolved.fallback.baseUrl,
                api_key_masked: maskSecret(resolved.fallback.apiKey),
              }
            : null,
          stt: {
            provider: resolved.stt.provider,
            model: resolved.stt.model,
            base_url: resolved.stt.baseUrl,
            api_key_masked: maskSecret(resolved.stt.apiKey),
            local_cmd: resolved.stt.localCmd || null,
            provider_source: resolved.sources.sttProvider,
            key_source: resolved.sources.sttKey,
          },
          archive: stats,
        };
        if (globalOpts.json) {
          emitJson(statusPayload);
        } else {
          writeLog(
            globalOpts,
            'info',
            `AI Chat: ${c.cyan(resolved.chat.provider)} (${c.bold(resolved.chat.model)}) | Key: ${maskSecret(
              resolved.chat.apiKey
            )} [${resolved.sources.apiKey}]`
          );
          if (resolved.fallback) {
            writeLog(
              globalOpts,
              'info',
              `AI Fallback: ${c.cyan(resolved.fallback.provider)} (${resolved.fallback.model})`
            );
          }
          writeLog(
            globalOpts,
            'info',
            `STT: ${c.cyan(resolved.stt.provider)} (${resolved.stt.model}) | ${
              resolved.stt.provider === 'local'
                ? `cmd: ${resolved.stt.localCmd || '(not set)'}`
                : `Key: ${maskSecret(resolved.stt.apiKey)} [${resolved.sources.sttKey}]`
            }`
          );
          writeLog(
            globalOpts,
            'info',
            `Local Archive: ${stats.indexed_messages} indexed message(s), ${stats.transcripts} transcript(s), FTS5: ${
              stats.fts5_enabled ? 'enabled' : 'keyword fallback'
            }`
          );
        }
        return;
      }

      let providerRaw = cmdOpts.provider;
      let apiKey = cmdOpts.apiKey;
      let model = cmdOpts.model;
      let baseUrl = cmdOpts.baseUrl;
      let sttProviderRaw = cmdOpts.sttProvider;
      let sttKey = cmdOpts.sttKey;
      let sttModel = cmdOpts.sttModel;
      let sttBaseUrl = cmdOpts.sttBaseUrl;
      let localSttCmd = cmdOpts.localSttCmd;
      let fallbackProviderRaw = cmdOpts.fallbackProvider;
      let fallbackModel = cmdOpts.fallbackModel;

      const hasAnyExplicitFlag = Boolean(
        providerRaw ||
          apiKey ||
          model ||
          baseUrl ||
          sttProviderRaw ||
          sttKey ||
          sttModel ||
          sttBaseUrl ||
          localSttCmd ||
          fallbackProviderRaw ||
          fallbackModel
      );

      if (!hasAnyExplicitFlag) {
        if (!interactive) {
          throw new CliExitError(
            'Provide setup flags (`--provider`, `--api-key`, etc.) or run in an interactive terminal.',
            2
          );
        }

        p.note(AI_PRIVACY_NOTE, 'BYOK AI Privacy Notice');

        const selectedProvider = await p.select({
          message: 'Select primary AI provider:',
          options: [
            { value: 'gemini', label: 'Google Gemini', hint: 'Free tier (gemini-2.5-flash)' },
            { value: 'groq', label: 'Groq', hint: 'Fast free tier + Whisper STT' },
            { value: 'openrouter', label: 'OpenRouter', hint: 'Free & paid models via single key' },
            { value: 'ollama', label: 'Ollama (Local)', hint: '100% offline local LLM, no API key needed' },
            { value: 'custom', label: 'Custom OpenAI-compatible', hint: 'Any /v1/chat/completions endpoint' },
          ],
        });
        if (p.isCancel(selectedProvider)) throw new CliCancelledError('AI setup cancelled.');
        providerRaw = String(selectedProvider);

        const normProv = normalizeAiProvider(providerRaw) || 'gemini';
        const provDef = PROVIDER_DEFAULTS[normProv];

        const baseInput = await p.text({
          message: 'API base URL:',
          defaultValue: provDef.baseUrl,
          placeholder: provDef.baseUrl,
        });
        if (p.isCancel(baseInput)) throw new CliCancelledError('AI setup cancelled.');
        baseUrl = String(baseInput || provDef.baseUrl).trim();

        const modelInput = await p.text({
          message: 'Chat model ID:',
          defaultValue: provDef.model,
          placeholder: provDef.model,
        });
        if (p.isCancel(modelInput)) throw new CliCancelledError('AI setup cancelled.');
        model = String(modelInput || provDef.model).trim();

        if (provDef.requiresKey) {
          const keyInput = await p.password({
            message: `Enter ${normProv.toUpperCase()} API key (stored encrypted locally):`,
          });
          if (p.isCancel(keyInput)) throw new CliCancelledError('AI setup cancelled.');
          apiKey = String(keyInput || '').trim();
        }

        const configureStt = await p.confirm({
          message: 'Configure Speech-to-Text (Whisper) for `mirrorgram ai transcribe` now?',
          initialValue: normProv === 'groq',
        });
        if (p.isCancel(configureStt)) throw new CliCancelledError('AI setup cancelled.');

        if (configureStt) {
          const sttSel = await p.select({
            message: 'Select Speech-to-Text (STT) backend:',
            options: [
              { value: 'groq', label: 'Groq Whisper', hint: 'Free-tier whisper-large-v3-turbo (25 MB limit)' },
              { value: 'local', label: 'Local Whisper CLI', hint: 'Offline command (e.g. whisper {file})' },
              { value: 'custom', label: 'Custom Whisper API', hint: 'Any OpenAI /audio/transcriptions endpoint' },
            ],
          });
          if (p.isCancel(sttSel)) throw new CliCancelledError('AI setup cancelled.');
          sttProviderRaw = String(sttSel);

          if (sttProviderRaw === 'local') {
            const cmdIn = await p.text({
              message: 'Local STT command template (use {file} placeholder):',
              defaultValue: 'whisper {file} --output_format txt',
            });
            if (p.isCancel(cmdIn)) throw new CliCancelledError('AI setup cancelled.');
            localSttCmd = String(cmdIn || '').trim();
          } else {
            const reuseGroq = normProv === 'groq' && sttProviderRaw === 'groq' && Boolean(apiKey);
            if (reuseGroq) {
              sttKey = apiKey;
            } else {
              const sttKeyIn = await p.password({
                message: `Enter ${sttProviderRaw.toUpperCase()} STT API key:`,
              });
              if (p.isCancel(sttKeyIn)) throw new CliCancelledError('AI setup cancelled.');
              sttKey = String(sttKeyIn || '').trim();
            }
            const sttModelIn = await p.text({
              message: 'STT model:',
              defaultValue: STT_DEFAULTS[normalizeSttProvider(sttProviderRaw) || 'groq'].model,
            });
            if (p.isCancel(sttModelIn)) throw new CliCancelledError('AI setup cancelled.');
            sttModel = String(sttModelIn || '').trim();
          }
        }
      }

      const normProv = providerRaw ? normalizeAiProvider(providerRaw) : null;
      if (providerRaw && !normProv) {
        throw new CliExitError(
          `Unsupported AI provider "${providerRaw}". Valid: gemini, groq, openrouter, ollama, custom.`,
          2
        );
      }

      const normSttProv = sttProviderRaw ? normalizeSttProvider(sttProviderRaw) : null;
      if (sttProviderRaw && !normSttProv) {
        throw new CliExitError(
          `Unsupported STT provider "${sttProviderRaw}". Valid: groq, custom, local.`,
          2
        );
      }

      const normFallbackProv = fallbackProviderRaw
        ? normalizeAiProvider(fallbackProviderRaw)
        : null;
      if (fallbackProviderRaw && !normFallbackProv) {
        throw new CliExitError(
          `Unsupported fallback provider "${fallbackProviderRaw}". Valid: gemini, groq, openrouter, ollama, custom.`,
          2
        );
      }

      const effectivePreview = resolveAiConfig({
        provider: normProv ?? undefined,
        apiKey,
        model,
        baseUrl,
        sttProvider: normSttProv ?? undefined,
        sttKey,
        sttModel,
        sttBaseUrl,
        localSttCmd,
        fallbackProvider: normFallbackProv ?? undefined,
        fallbackModel,
        configPath: globalOpts.configPath,
        ignoreConfig: globalOpts.ignoreConfig,
      });

      if (globalOpts.dryRun) {
        const dryPayload = {
          ok: true,
          dry_run: true,
          chat: {
            provider: effectivePreview.chat.provider,
            model: effectivePreview.chat.model,
            base_url: effectivePreview.chat.baseUrl,
            api_key_masked: maskSecret(effectivePreview.chat.apiKey),
          },
          stt: {
            provider: effectivePreview.stt.provider,
            model: effectivePreview.stt.model,
            base_url: effectivePreview.stt.baseUrl,
            local_cmd: effectivePreview.stt.localCmd || null,
            api_key_masked: maskSecret(effectivePreview.stt.apiKey),
          },
        };
        if (globalOpts.json) emitJson(dryPayload);
        else {
          writeLog(
            globalOpts,
            'info',
            `[dry-run] Would save AI config: ${effectivePreview.chat.provider} (${effectivePreview.chat.model}), STT: ${effectivePreview.stt.provider}`
          );
        }
        return;
      }

      if (normProv) db.setAiSetting('ai.provider', normProv);
      if (model) db.setAiSetting('ai.model', model);
      if (baseUrl) db.setAiSetting('ai.base_url', baseUrl);
      if (apiKey !== undefined) db.setAiSetting('ai.api_key', apiKey, { secret: true });
      if (normSttProv) db.setAiSetting('ai.stt_provider', normSttProv);
      if (sttModel) db.setAiSetting('ai.stt_model', sttModel);
      if (sttBaseUrl) db.setAiSetting('ai.stt_base_url', sttBaseUrl);
      if (sttKey !== undefined) db.setAiSetting('ai.stt_key', sttKey, { secret: true });
      if (localSttCmd !== undefined) db.setAiSetting('ai.local_stt_cmd', localSttCmd);
      if (normFallbackProv) db.setAiSetting('ai.fallback_provider', normFallbackProv);
      if (fallbackModel) db.setAiSetting('ai.fallback_model', fallbackModel);

      const saved = resolveAiConfig({
        configPath: globalOpts.configPath,
        ignoreConfig: globalOpts.ignoreConfig,
      });

      let pingResult: { ok: boolean; reply?: string; error?: string } | null = null;
      if (cmdOpts.test !== false && saved.configured) {
        try {
          const ping = await testAiConnection(saved);
          pingResult = { ok: true, reply: ping.reply };
        } catch (err) {
          pingResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }

      if (globalOpts.json) {
        emitJson({
          ok: true,
          saved: true,
          chat: {
            provider: saved.chat.provider,
            model: saved.chat.model,
            base_url: saved.chat.baseUrl,
            api_key_masked: maskSecret(saved.chat.apiKey),
          },
          stt: {
            provider: saved.stt.provider,
            model: saved.stt.model,
            local_cmd: saved.stt.localCmd || null,
            api_key_masked: maskSecret(saved.stt.apiKey),
          },
          connectivity_test: pingResult,
          privacy_note: AI_PRIVACY_NOTE,
        });
        return;
      }

      writeLog(
        globalOpts,
        'success',
        `Saved AI config: ${c.cyan(saved.chat.provider)} (${c.bold(saved.chat.model)}) | Key: ${maskSecret(
          saved.chat.apiKey
        )}`
      );
      writeLog(
        globalOpts,
        'info',
        `STT config: ${c.cyan(saved.stt.provider)} (${saved.stt.model})${
          saved.stt.localCmd ? ` | cmd: ${saved.stt.localCmd}` : ''
        }`
      );
      if (pingResult) {
        if (pingResult.ok) {
          writeLog(globalOpts, 'success', `Connectivity check passed (${pingResult.reply}).`);
        } else {
          writeLog(globalOpts, 'warn', `Saved config, but connectivity test failed: ${pingResult.error}`);
        }
      }
      writeLog(globalOpts, 'info', c.dim(AI_PRIVACY_NOTE));
    });
}
