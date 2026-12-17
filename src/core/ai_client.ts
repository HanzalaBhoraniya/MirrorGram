import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { db } from '../../server/db.ts';
import { redactText, registerActiveSecretForRedaction } from '../../server/paths.ts';
import { sliceUtf16Safe } from '../../server/rebrand.ts';
import type { AiProviderName, SttProviderName } from '../types.ts';
import { getConfigString, loadMirrorGramConfig } from './config.ts';

export const DEFAULT_MAX_STT_UPLOAD_BYTES = 25 * 1024 * 1024;
export const DEFAULT_AI_TIMEOUT_MS = 45_000;

export const PROVIDER_DEFAULTS: Record<
  AiProviderName,
  { baseUrl: string; model: string; requiresKey: boolean }
> = {
  gemini: {
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.5-flash',
    requiresKey: true,
  },
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
    requiresKey: true,
  },
  openrouter: {
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'meta-llama/llama-3.3-70b-instruct:free',
    requiresKey: true,
  },
  ollama: {
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'llama3.2',
    requiresKey: false,
  },
  custom: {
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    requiresKey: true,
  },
};

export const STT_DEFAULTS: Record<
  SttProviderName,
  { baseUrl: string; model: string; requiresKey: boolean }
> = {
  groq: {
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'whisper-large-v3-turbo',
    requiresKey: true,
  },
  custom: {
    baseUrl: 'https://api.openai.com/v1',
    model: 'whisper-1',
    requiresKey: true,
  },
  local: {
    baseUrl: '',
    model: 'local-cli',
    requiresKey: false,
  },
};

export interface AiChatProfile {
  provider: AiProviderName;
  model: string;
  baseUrl: string;
  apiKey: string;
}

export interface SttProfile {
  provider: SttProviderName;
  model: string;
  baseUrl: string;
  apiKey: string;
  localCmd: string;
}

export interface ResolvedAiConfig {
  chat: AiChatProfile;
  fallback: AiChatProfile | null;
  stt: SttProfile;
  configured: boolean;
  sttConfigured: boolean;
  sources: {
    provider: string;
    apiKey: string;
    sttProvider: string;
    sttKey: string;
  };
}

export interface ResolveAiConfigOptions {
  provider?: string;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  fallbackProvider?: string;
  fallbackModel?: string;
  fallbackBaseUrl?: string;
  fallbackApiKey?: string;
  sttProvider?: string;
  sttModel?: string;
  sttBaseUrl?: string;
  sttKey?: string;
  localSttCmd?: string;
  configPath?: string;
  ignoreConfig?: boolean;
  skipDb?: boolean;
  env?: NodeJS.ProcessEnv;
}

export type FetchLike = typeof fetch;

export interface AiChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AiChatRequestOptions {
  messages: AiChatMessage[];
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  timeoutMs?: number;
  config?: ResolvedAiConfig;
  fetchImpl?: FetchLike;
}

export interface AiChatResponse {
  text: string;
  provider: AiProviderName;
  model: string;
  usedFallback: boolean;
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
}

export function normalizeAiProvider(raw: string | null | undefined): AiProviderName | null {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'gemini' || v === 'google') return 'gemini';
  if (v === 'groq') return 'groq';
  if (v === 'openrouter') return 'openrouter';
  if (v === 'ollama') return 'ollama';
  if (v === 'custom' || v === 'openai') return 'custom';
  return null;
}

export function normalizeSttProvider(raw: string | null | undefined): SttProviderName | null {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'groq') return 'groq';
  if (v === 'custom' || v === 'openai') return 'custom';
  if (v === 'local') return 'local';
  return null;
}

export function inferProviderFromKey(apiKey: string): AiProviderName | null {
  const k = String(apiKey || '').trim();
  if (!k) return null;
  if (k.startsWith('AIza')) return 'gemini';
  if (k.startsWith('gsk_')) return 'groq';
  if (k.startsWith('sk-or-')) return 'openrouter';
  return null;
}

export function maskSecret(secret: string | null | undefined): string {
  const val = String(secret || '').trim();
  if (!val) return '(not set)';
  if (val.length <= 8) return '****';
  return `${val.slice(0, 4)}...${val.slice(-4)}`;
}

export function estimateTokenCount(text: string): number {
  const clean = String(text || '');
  if (!clean) return 0;
  return Math.max(1, Math.ceil(clean.length / 4));
}

function readDbAiSettingSafe(key: string, skipDb?: boolean): string | null {
  if (skipDb) return null;
  try {
    return db.getAiSetting(key);
  } catch (err) {
    if (err instanceof Error && err.message.includes('vault (enc:v1:)')) {
      throw err;
    }
    return null;
  }
}

export function resolveAiConfig(options: ResolveAiConfigOptions = {}): ResolvedAiConfig {
  const env = options.env ?? process.env;
  let confValues: Record<string, string> = {};
  try {
    const loaded = loadMirrorGramConfig({
      configPath: options.configPath,
      ignoreConfig: options.ignoreConfig,
      env,
    });
    confValues = loaded.values;
  } catch {
    confValues = {};
  }

  const pick = (
    overrideVal: string | undefined,
    envKeys: string[],
    confKeys: string[],
    dbKey: string
  ): { value: string; source: string } => {
    if (overrideVal !== undefined && overrideVal.trim() !== '') {
      return { value: overrideVal.trim(), source: 'cli' };
    }
    for (const ek of envKeys) {
      const ev = env[ek];
      if (ev && ev.trim() !== '') {
        return { value: ev.trim(), source: `env:${ek}` };
      }
    }
    for (const ck of confKeys) {
      const cv = getConfigString(confValues, ck);
      if (cv) {
        return { value: cv, source: 'config' };
      }
    }
    const dv = readDbAiSettingSafe(dbKey, options.skipDb);
    if (dv && dv.trim() !== '') {
      return { value: dv.trim(), source: 'db' };
    }
    return { value: '', source: 'default' };
  };

  const explicitProvider = pick(
    options.provider,
    ['MIRRORGRAM_AI_PROVIDER'],
    ['ai-provider'],
    'ai.provider'
  );

  const explicitKey = pick(
    options.apiKey,
    ['MIRRORGRAM_AI_KEY', 'GEMINI_API_KEY', 'GROQ_API_KEY', 'OPENROUTER_API_KEY', 'OPENAI_API_KEY'],
    ['ai-api-key', 'ai-key'],
    'ai.api_key'
  );

  let provider = normalizeAiProvider(explicitProvider.value);
  let providerSource = explicitProvider.source;
  if (!provider) {
    if (explicitKey.source === 'env:GEMINI_API_KEY') {
      provider = 'gemini';
      providerSource = explicitKey.source;
    } else if (explicitKey.source === 'env:GROQ_API_KEY') {
      provider = 'groq';
      providerSource = explicitKey.source;
    } else if (explicitKey.source === 'env:OPENROUTER_API_KEY') {
      provider = 'openrouter';
      providerSource = explicitKey.source;
    } else if (explicitKey.source === 'env:OPENAI_API_KEY') {
      provider = 'custom';
      providerSource = explicitKey.source;
    } else {
      provider = inferProviderFromKey(explicitKey.value) ?? 'gemini';
      if (explicitKey.value) providerSource = explicitKey.source;
    }
  }

  // Match key specifically to chosen provider if env has multiple provider keys
  let resolvedApiKey = explicitKey.value;
  let apiKeySource = explicitKey.source;
  if (
    explicitProvider.value &&
    !options.apiKey &&
    !env.MIRRORGRAM_AI_KEY &&
    !getConfigString(confValues, 'ai-api-key') &&
    !readDbAiSettingSafe('ai.api_key', options.skipDb)
  ) {
    const providerSpecificEnv =
      provider === 'gemini'
        ? env.GEMINI_API_KEY
        : provider === 'groq'
          ? env.GROQ_API_KEY
          : provider === 'openrouter'
            ? env.OPENROUTER_API_KEY
            : provider === 'custom'
              ? env.OPENAI_API_KEY
              : '';
    if (providerSpecificEnv && providerSpecificEnv.trim()) {
      resolvedApiKey = providerSpecificEnv.trim();
      apiKeySource = `env:${provider.toUpperCase()}_API_KEY`;
    }
  }

  const defaults = PROVIDER_DEFAULTS[provider];
  const modelPick = pick(
    options.model,
    ['MIRRORGRAM_AI_MODEL'],
    ['ai-model'],
    'ai.model'
  );
  const baseUrlPick = pick(
    options.baseUrl,
    ['MIRRORGRAM_AI_BASE_URL'],
    ['ai-base-url'],
    'ai.base_url'
  );

  const chat: AiChatProfile = {
    provider,
    model: modelPick.value || defaults.model,
    baseUrl: baseUrlPick.value || defaults.baseUrl,
    apiKey: resolvedApiKey,
  };

  if (chat.apiKey) {
    registerActiveSecretForRedaction(chat.apiKey);
  }

  // Fallback profile resolution
  const fbProviderPick = pick(
    options.fallbackProvider,
    ['MIRRORGRAM_AI_FALLBACK_PROVIDER'],
    ['ai-fallback-provider'],
    'ai.fallback_provider'
  );
  const fbModelPick = pick(
    options.fallbackModel,
    ['MIRRORGRAM_AI_FALLBACK_MODEL'],
    ['ai-fallback-model'],
    'ai.fallback_model'
  );
  const fbBaseUrlPick = pick(
    options.fallbackBaseUrl,
    ['MIRRORGRAM_AI_FALLBACK_BASE_URL'],
    ['ai-fallback-base-url'],
    'ai.fallback_base_url'
  );
  const fbKeyPick = pick(
    options.fallbackApiKey,
    ['MIRRORGRAM_AI_FALLBACK_KEY'],
    ['ai-fallback-key'],
    'ai.fallback_key'
  );

  let fallback: AiChatProfile | null = null;
  if (fbProviderPick.value || fbModelPick.value) {
    const fbProv = normalizeAiProvider(fbProviderPick.value) || chat.provider;
    const fbDefaults = PROVIDER_DEFAULTS[fbProv];
    const fbKey =
      fbKeyPick.value ||
      (fbProv === 'gemini'
        ? env.GEMINI_API_KEY || ''
        : fbProv === 'groq'
          ? env.GROQ_API_KEY || ''
          : fbProv === 'openrouter'
            ? env.OPENROUTER_API_KEY || ''
            : fbProv === chat.provider
              ? chat.apiKey
              : '');
    if (fbKey) registerActiveSecretForRedaction(fbKey);
    fallback = {
      provider: fbProv,
      model: fbModelPick.value || (fbProv === chat.provider ? chat.model : fbDefaults.model),
      baseUrl: fbBaseUrlPick.value || (fbProv === chat.provider ? chat.baseUrl : fbDefaults.baseUrl),
      apiKey: fbKey,
    };
  }

  // STT profile resolution
  const sttProvPick = pick(
    options.sttProvider,
    ['MIRRORGRAM_STT_PROVIDER'],
    ['stt-provider'],
    'ai.stt_provider'
  );
  const localCmdPick = pick(
    options.localSttCmd,
    ['MIRRORGRAM_LOCAL_STT_CMD'],
    ['local-stt-cmd'],
    'ai.local_stt_cmd'
  );
  const sttKeyPick = pick(
    options.sttKey,
    ['MIRRORGRAM_STT_KEY', 'GROQ_API_KEY'],
    ['stt-key'],
    'ai.stt_key'
  );
  const sttBaseUrlPick = pick(
    options.sttBaseUrl,
    ['MIRRORGRAM_STT_BASE_URL'],
    ['stt-base-url'],
    'ai.stt_base_url'
  );
  const sttModelPick = pick(
    options.sttModel,
    ['MIRRORGRAM_STT_MODEL'],
    ['stt-model'],
    'ai.stt_model'
  );

  let sttProvider = normalizeSttProvider(sttProvPick.value);
  let sttProviderSource = sttProvPick.source;
  if (!sttProvider) {
    if (localCmdPick.value) {
      sttProvider = 'local';
      sttProviderSource = localCmdPick.source;
    } else if (sttKeyPick.value || chat.provider === 'groq') {
      sttProvider = 'groq';
      sttProviderSource = sttKeyPick.value ? sttKeyPick.source : providerSource;
    } else if (sttBaseUrlPick.value) {
      sttProvider = 'custom';
      sttProviderSource = sttBaseUrlPick.source;
    } else {
      sttProvider = 'groq';
    }
  }

  const resolvedSttKey =
    sttKeyPick.value || (sttProvider === 'groq' && chat.provider === 'groq' ? chat.apiKey : '');
  const resolvedSttKeySource = sttKeyPick.value
    ? sttKeyPick.source
    : sttProvider === 'groq' && chat.provider === 'groq'
      ? apiKeySource
      : 'default';

  if (resolvedSttKey) {
    registerActiveSecretForRedaction(resolvedSttKey);
  }

  const sttDef = STT_DEFAULTS[sttProvider];
  const stt: SttProfile = {
    provider: sttProvider,
    model: sttModelPick.value || sttDef.model,
    baseUrl: sttBaseUrlPick.value || sttDef.baseUrl,
    apiKey: resolvedSttKey,
    localCmd: localCmdPick.value,
  };

  const configured = defaults.requiresKey
    ? Boolean(chat.apiKey)
    : Boolean(explicitProvider.value || modelPick.value || baseUrlPick.value || chat.apiKey);
  const sttConfigured =
    stt.provider === 'local'
      ? Boolean(stt.localCmd)
      : Boolean(stt.apiKey || (!sttDef.requiresKey && stt.baseUrl));

  return {
    chat,
    fallback,
    stt,
    configured,
    sttConfigured,
    sources: {
      provider: providerSource,
      apiKey: apiKeySource,
      sttProvider: sttProviderSource,
      sttKey: resolvedSttKeySource,
    },
  };
}

class AiHttpError extends Error {
  status: number;
  retryAfterMs: number | null;
  provider: AiProviderName | SttProviderName;

  constructor(
    message: string,
    status: number,
    provider: AiProviderName | SttProviderName,
    retryAfterMs: number | null = null
  ) {
    super(redactText(message));
    this.status = status;
    this.provider = provider;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterMs(headers: Headers | undefined): number | null {
  if (!headers) return null;
  const raw = headers.get('retry-after');
  if (!raw) return null;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec > 0) {
    return Math.min(30_000, Math.round(sec * 1000));
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? Math.min(30_000, delta) : null;
  }
  return null;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function invokeSingleProfile(
  profile: AiChatProfile,
  opts: AiChatRequestOptions,
  fetchImpl: FetchLike
): Promise<{
  text: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
}> {
  if (PROVIDER_DEFAULTS[profile.provider].requiresKey && !profile.apiKey) {
    throw new Error(
      `No API key configured for ${profile.provider}. Run \`mirrorgram ai setup\` or set MIRRORGRAM_AI_KEY / ${profile.provider.toUpperCase()}_API_KEY.`
    );
  }

  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const base = profile.baseUrl.replace(/\/+$/, '');
    if (profile.provider === 'gemini') {
      const systemMsgs = opts.messages
        .filter((m) => m.role === 'system')
        .map((m) => m.content.trim())
        .filter(Boolean)
        .join('\n\n');
      const contents = opts.messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        }));

      const generationConfig: Record<string, unknown> = {
        temperature: opts.temperature ?? 0.2,
      };
      if (opts.maxTokens) generationConfig.maxOutputTokens = opts.maxTokens;
      if (opts.jsonMode) generationConfig.responseMimeType = 'application/json';

      const body: Record<string, unknown> = {
        contents: contents.length > 0 ? contents : [{ role: 'user', parts: [{ text: '' }] }],
        generationConfig,
      };
      if (systemMsgs) {
        body.systemInstruction = { parts: [{ text: systemMsgs }] };
      }

      const url = `${base}/models/${encodeURIComponent(profile.model)}:generateContent`;
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': profile.apiKey,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const rawText = await res.text();
      if (!res.ok) {
        let detail = rawText;
        try {
          const parsed = JSON.parse(rawText) as { error?: { message?: string } };
          if (parsed.error?.message) detail = parsed.error.message;
        } catch {
          // keep raw text
        }
        throw new AiHttpError(
          `Gemini API error (HTTP ${res.status}): ${detail.slice(0, 300)}`,
          res.status,
          'gemini',
          parseRetryAfterMs(res.headers)
        );
      }

      const data = JSON.parse(rawText) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
        usageMetadata?: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          totalTokenCount?: number;
        };
      };
      const text = (data.candidates?.[0]?.content?.parts || [])
        .map((p) => p.text || '')
        .join('')
        .trim();

      if (!text) {
        throw new Error('Gemini returned an empty response.');
      }

      return {
        text,
        usage: data.usageMetadata
          ? {
              inputTokens: data.usageMetadata.promptTokenCount,
              outputTokens: data.usageMetadata.candidatesTokenCount,
              totalTokens: data.usageMetadata.totalTokenCount,
            }
          : undefined,
      };
    }

    // OpenAI-compatible chat completions (groq, openrouter, ollama, custom)
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (profile.apiKey) {
      headers.Authorization = `Bearer ${profile.apiKey}`;
    }
    if (profile.provider === 'openrouter') {
      headers['HTTP-Referer'] = 'https://mirrorgram.vercel.app';
      headers['X-Title'] = 'MirrorGram CLI';
    }

    const body: Record<string, unknown> = {
      model: profile.model,
      messages: opts.messages.map((m) => ({ role: m.role, content: m.content })),
      temperature: opts.temperature ?? 0.2,
    };
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;
    if (opts.jsonMode && profile.provider !== 'ollama') {
      body.response_format = { type: 'json_object' };
    }

    const url = `${base}/chat/completions`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const rawText = await res.text();
    if (!res.ok) {
      let detail = rawText;
      try {
        const parsed = JSON.parse(rawText) as { error?: { message?: string }; message?: string };
        detail = parsed.error?.message || parsed.message || detail;
      } catch {
        // keep raw text
      }
      throw new AiHttpError(
        `${profile.provider} API error (HTTP ${res.status}): ${detail.slice(0, 300)}`,
        res.status,
        profile.provider,
        parseRetryAfterMs(res.headers)
      );
    }

    const data = JSON.parse(rawText) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const text = String(data.choices?.[0]?.message?.content || '').trim();
    if (!text) {
      throw new Error(`${profile.provider} returned an empty response.`);
    }
    return {
      text,
      usage: data.usage
        ? {
            inputTokens: data.usage.prompt_tokens,
            outputTokens: data.usage.completion_tokens,
            totalTokens: data.usage.total_tokens,
          }
        : undefined,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`AI request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    if (err instanceof AiHttpError) {
      throw err;
    }
    throw new Error(redactText(err instanceof Error ? err.message : String(err)));
  } finally {
    clearTimeout(timer);
  }
}

function formatFriendlyAiError(err: unknown, provider: AiProviderName | SttProviderName): Error {
  if (err instanceof AiHttpError && err.status === 429) {
    return new Error(
      redactText(
        `AI provider "${provider}" rate-limited requests (HTTP 429). Wait briefly, lower batch frequency, or configure a fallback provider with \`mirrorgram ai setup\`.`
      )
    );
  }
  return new Error(redactText(err instanceof Error ? err.message : String(err)));
}

export async function callAiChat(opts: AiChatRequestOptions): Promise<AiChatResponse> {
  const cfg = opts.config ?? resolveAiConfig();
  const fetchImpl = opts.fetchImpl ?? fetch;

  const tryProfileWithBackoff = async (profile: AiChatProfile) => {
    const maxAttempts = 3;
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await invokeSingleProfile(profile, opts, fetchImpl);
      } catch (err) {
        lastErr = err;
        const retryable = err instanceof AiHttpError && isRetryableStatus(err.status);
        if (!retryable || attempt >= maxAttempts) {
          throw err;
        }
        const backoff =
          (err instanceof AiHttpError && err.retryAfterMs) ||
          Math.min(4_000, 350 * 2 ** (attempt - 1));
        await sleepMs(backoff);
      }
    }
    throw lastErr;
  };

  try {
    const res = await tryProfileWithBackoff(cfg.chat);
    return {
      text: res.text,
      provider: cfg.chat.provider,
      model: cfg.chat.model,
      usedFallback: false,
      usage: res.usage,
    };
  } catch (primaryErr) {
    const shouldFallback =
      cfg.fallback &&
      (primaryErr instanceof AiHttpError ? isRetryableStatus(primaryErr.status) : false);
    if (shouldFallback && cfg.fallback) {
      try {
        const fbRes = await tryProfileWithBackoff(cfg.fallback);
        return {
          text: fbRes.text,
          provider: cfg.fallback.provider,
          model: cfg.fallback.model,
          usedFallback: true,
          usage: fbRes.usage,
        };
      } catch (fbErr) {
        throw formatFriendlyAiError(fbErr, cfg.fallback.provider);
      }
    }
    throw formatFriendlyAiError(primaryErr, cfg.chat.provider);
  }
}

export async function testAiConnection(
  config: ResolvedAiConfig,
  fetchImpl: FetchLike = fetch
): Promise<{ ok: boolean; provider: AiProviderName; model: string; reply: string }> {
  const res = await callAiChat({
    config,
    fetchImpl,
    messages: [{ role: 'user', content: 'Reply with OK' }],
    temperature: 0,
    maxTokens: 16,
    timeoutMs: 15_000,
  });
  return {
    ok: true,
    provider: res.provider,
    model: res.model,
    reply: res.text.slice(0, 60),
  };
}

export function parseCommandTemplateArgs(cmdTemplate: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < cmdTemplate.length; i++) {
    const ch = cmdTemplate[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (/\s/.test(ch) && !inSingle && !inDouble) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

async function runLocalSttCommand(params: {
  cmdTemplate: string;
  filePath: string;
  language?: string;
}): Promise<string> {
  const tokens = parseCommandTemplateArgs(params.cmdTemplate);
  if (tokens.length === 0) {
    throw new Error('Local STT command is empty. Configure `--local-stt-cmd` in `mirrorgram ai setup`.');
  }
  const [bin, ...rawArgs] = tokens;
  let substitutedFile = false;
  const args = rawArgs.map((tok) => {
    let next = tok;
    if (next.includes('{file}')) {
      next = next.split('{file}').join(params.filePath);
      substitutedFile = true;
    }
    if (next.includes('{language}')) {
      next = next.split('{language}').join(params.language || '');
    }
    return next;
  });
  if (!substitutedFile) {
    args.push(params.filePath);
  }

  return await new Promise<string>((resolve, reject) => {
    const child = spawn(bin, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (err) => {
      reject(new Error(`Failed to start local STT executable "${bin}": ${err.message}`));
    });
    child.on('close', (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `Local STT command exited with status ${code}: ${redactText(stderr || stdout).slice(0, 300)}`
          )
        );
        return;
      }
      resolve(stdout.trim());
    });
  });
}

export async function transcribeAudioFile(params: {
  filePath: string;
  mimeType?: string;
  language?: string;
  responseFormat?: 'text' | 'srt' | 'json' | 'verbose_json';
  config?: ResolvedAiConfig;
  fetchImpl?: FetchLike;
  maxUploadBytes?: number;
}): Promise<{
  text: string;
  srt?: string;
  language?: string | null;
  durationSec?: number | null;
  model: string;
  provider: SttProviderName;
}> {
  const cfg = params.config ?? resolveAiConfig();
  const fetchImpl = params.fetchImpl ?? fetch;
  const maxBytes = params.maxUploadBytes ?? DEFAULT_MAX_STT_UPLOAD_BYTES;

  if (!fs.existsSync(params.filePath)) {
    throw new Error(`Audio file does not exist: ${params.filePath}`);
  }
  const st = fs.statSync(params.filePath);
  if (cfg.stt.provider !== 'local' && st.size > maxBytes) {
    const sizeMb = (st.size / (1024 * 1024)).toFixed(2);
    const limitMb = (maxBytes / (1024 * 1024)).toFixed(0);
    throw new Error(
      `Audio file (${sizeMb} MB) exceeds the ${limitMb} MB cloud Whisper upload limit. Use \`mirrorgram ai setup --local-stt-cmd ...\` for unlimited local transcription.`
    );
  }

  if (cfg.stt.provider === 'local') {
    if (!cfg.stt.localCmd) {
      throw new Error(
        'Local STT is selected but no command template is configured. Run `mirrorgram ai setup --stt-provider local --local-stt-cmd "whisper {file}"`.'
      );
    }
    const text = await runLocalSttCommand({
      cmdTemplate: cfg.stt.localCmd,
      filePath: params.filePath,
      language: params.language,
    });
    return {
      text,
      language: params.language || null,
      durationSec: null,
      model: cfg.stt.model || 'local-cli',
      provider: 'local',
    };
  }

  if (STT_DEFAULTS[cfg.stt.provider].requiresKey && !cfg.stt.apiKey) {
    throw new Error(
      `No STT API key configured for ${cfg.stt.provider}. Run \`mirrorgram ai setup --stt-provider ${cfg.stt.provider} --stt-key <key>\` or set MIRRORGRAM_STT_KEY / GROQ_API_KEY.`
    );
  }

  const fileBuf = fs.readFileSync(params.filePath);
  const fileName = path.basename(params.filePath);
  const mime = params.mimeType || 'audio/ogg';
  const form = new FormData();
  const blob = new Blob([fileBuf], { type: mime });
  form.append('file', blob, fileName);
  form.append('model', cfg.stt.model);
  if (params.language) {
    form.append('language', params.language);
  }
  const reqFormat = params.responseFormat === 'srt' ? 'srt' : 'verbose_json';
  form.append('response_format', reqFormat);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);

  try {
    const base = cfg.stt.baseUrl.replace(/\/+$/, '');
    const headers: Record<string, string> = {};
    if (cfg.stt.apiKey) {
      headers.Authorization = `Bearer ${cfg.stt.apiKey}`;
    }

    const res = await fetchImpl(`${base}/audio/transcriptions`, {
      method: 'POST',
      headers,
      body: form,
      signal: controller.signal,
    });

    const rawText = await res.text();
    if (!res.ok) {
      throw new AiHttpError(
        `STT API error (HTTP ${res.status}): ${rawText.slice(0, 300)}`,
        res.status,
        cfg.stt.provider,
        parseRetryAfterMs(res.headers)
      );
    }

    if (reqFormat === 'srt') {
      return {
        text: rawText.trim(),
        srt: rawText.trim(),
        language: params.language || null,
        durationSec: null,
        model: cfg.stt.model,
        provider: cfg.stt.provider,
      };
    }

    try {
      const parsed = JSON.parse(rawText) as {
        text?: string;
        language?: string;
        duration?: number;
      };
      return {
        text: String(parsed.text || '').trim(),
        language: parsed.language ? String(parsed.language) : params.language || null,
        durationSec: typeof parsed.duration === 'number' ? parsed.duration : null,
        model: cfg.stt.model,
        provider: cfg.stt.provider,
      };
    } catch {
      return {
        text: rawText.trim(),
        language: params.language || null,
        durationSec: null,
        model: cfg.stt.model,
        provider: cfg.stt.provider,
      };
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('STT transcription request timed out.');
    }
    throw formatFriendlyAiError(err, cfg.stt.provider);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Evaluates a watch post against natural-language criteria via BYOK LLM.
 */
export async function evaluateAiWatchFilter(params: {
  criteria: string;
  failMode?: 'skip' | 'allow';
  text: string;
  mediaType?: string;
  config?: ResolvedAiConfig;
  fetchImpl?: FetchLike;
}): Promise<{ allow: boolean; reason: string; errored: boolean }> {
  const failMode = params.failMode === 'allow' ? 'allow' : 'skip';
  const prompt = [
    'Decide whether this Telegram post matches the user filter rule.',
    `Filter rule: ${params.criteria}`,
    `Media type: ${params.mediaType || 'text'}`,
    `Post content:\n${(params.text || '(empty caption)').slice(0, 2500)}`,
    'Respond strictly with JSON: {"allow": true|false, "reason": "short explanation"}',
  ].join('\n');

  try {
    const res = await callAiChat({
      config: params.config,
      fetchImpl: params.fetchImpl,
      jsonMode: true,
      temperature: 0,
      maxTokens: 160,
      messages: [
        {
          role: 'system',
          content: 'You are a deterministic classifier. Return ONLY JSON with boolean "allow" and string "reason".',
        },
        { role: 'user', content: prompt },
      ],
    });
    const cleaned = res.text.replace(/^```(?:json)?\s*|\s*```$/gi, '').trim();
    const parsed = JSON.parse(cleaned) as { allow?: unknown; reason?: unknown };
    if (typeof parsed.allow !== 'boolean') {
      throw new Error('AI filter response missing boolean "allow" field.');
    }
    return {
      allow: parsed.allow,
      reason: String(parsed.reason || (parsed.allow ? 'matched criteria' : 'rejected by criteria')),
      errored: false,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      allow: failMode === 'allow',
      reason: `AI filter error (fail-mode=${failMode}): ${msg}`,
      errored: true,
    };
  }
}

const URL_OR_HANDLE_RE = /(https?:\/\/[^\s<>()]+|t\.me\/[^\s<>()]+|@[A-Za-z0-9_]{3,32})/g;

/**
 * Translates a caption while protecting URLs and @handles and enforcing
 * Telegram's caption limit (1,024 UTF-16 chars for media, 4,096 for text).
 */
export async function translateCaptionPreservingTokens(params: {
  text: string;
  targetLanguage: string;
  maxLength?: number;
  config?: ResolvedAiConfig;
  fetchImpl?: FetchLike;
}): Promise<string> {
  const input = String(params.text || '');
  const maxLength = params.maxLength ?? 1024;
  if (!input.trim()) return '';

  const tokens: string[] = [];
  const maskedInput = input.replace(URL_OR_HANDLE_RE, (match) => {
    const idx = tokens.length;
    tokens.push(match);
    return `[[MG_TOKEN_${idx}]]`;
  });

  const res = await callAiChat({
    config: params.config,
    fetchImpl: params.fetchImpl,
    temperature: 0.2,
    maxTokens: Math.min(2048, maxLength * 2),
    messages: [
      {
        role: 'system',
        content:
          `Translate the user's Telegram post into ${params.targetLanguage}. ` +
          'Preserve every placeholder like [[MG_TOKEN_0]] verbatim without modifying or translating it. ' +
          'Preserve line breaks and tone. Return ONLY the translated text.',
      },
      { role: 'user', content: maskedInput },
    ],
  });

  let translated = res.text.trim();
  const missingTokens: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const marker = `[[MG_TOKEN_${i}]]`;
    if (translated.includes(marker)) {
      translated = translated.split(marker).join(tokens[i]);
    } else if (!translated.includes(tokens[i])) {
      missingTokens.push(tokens[i]);
    }
  }

  if (missingTokens.length > 0) {
    translated = `${translated}\n${missingTokens.join(' ')}`.trim();
  }

  return sliceUtf16Safe(translated, maxLength);
}

/**
 * Generates a clean, filesystem-safe readable filename while preserving original extension.
 */
export async function suggestSafeDocumentFilename(params: {
  originalName: string;
  caption?: string;
  config?: ResolvedAiConfig;
  fetchImpl?: FetchLike;
}): Promise<string> {
  const orig = String(params.originalName || 'file.bin').trim();
  const ext = path.extname(orig);
  const caption = String(params.caption || '').trim();
  if (!caption) return orig;

  try {
    const res = await callAiChat({
      config: params.config,
      fetchImpl: params.fetchImpl,
      temperature: 0.1,
      maxTokens: 64,
      messages: [
        {
          role: 'system',
          content:
            'Generate a short, descriptive filename stem (3 to 7 words, letters/numbers/hyphens/spaces only, NO extension). Output ONLY the stem.',
        },
        {
          role: 'user',
          content: `Original filename: ${orig}\nContext caption: ${caption.slice(0, 600)}`,
        },
      ],
    });
    const rawStem = res.text
      .replace(/^["'`]+|["'`]+$/g, '')
      .replace(/\.[^./\\]{1,10}$/, '')
      .replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ')
      .replace(/\.{2,}/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (!rawStem || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(rawStem)) {
      return orig;
    }
    const maxStemLen = Math.max(20, 120 - ext.length);
    const trimmedStem = rawStem.slice(0, maxStemLen).trim();
    return `${trimmedStem}${ext}`;
  } catch {
    return orig;
  }
}
