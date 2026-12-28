import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { db } from '../../server/db.ts';
import { redactText, registerActiveSecretForRedaction } from '../../server/paths.ts';
import { sliceUtf16Safe } from '../../server/rebrand.ts';
import type { AiProviderName, SttProviderName } from '../types.ts';
import { getConfigString, loadMirrorGramConfig } from './config.ts';

export const GEMINI_API_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
export const DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
/** Safe raw audio byte cap (~15 MB raw ≈ 20 MB base64) for Gemini inlineData requests. */
export const DEFAULT_MAX_STT_UPLOAD_BYTES = 15 * 1024 * 1024;
export const DEFAULT_AI_TIMEOUT_MS = 20_000;
export const DEFAULT_GEMINI_PROBE_TIMEOUT_MS = 12_000;
export const MODEL_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_MAX_MODEL_SWITCHES = 25;

export type AiModelMode = 'auto' | 'manual';
export type AiCallStage = 'stage1' | 'stage2' | 'summary' | 'retry';
export type AiTaskType =
  | 'routing'
  | 'stage2'
  | 'ping'
  | 'ask'
  | 'digest'
  | 'transcribe'
  | 'watch_filter'
  | 'translate'
  | 'filename'
  | 'general';

export interface AiFailoverEvent {
  failedModel: string;
  nextModel: string;
  reason: string;
  statusCode?: number | string;
  timeoutSec?: number;
}

export const PROVIDER_DEFAULTS: Record<
  AiProviderName,
  { baseUrl: string; model: string; requiresKey: boolean }
> = {
  gemini: {
    baseUrl: GEMINI_API_BASE_URL,
    model: DEFAULT_GEMINI_MODEL,
    requiresKey: true,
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
}

export interface ResolvedAiConfig {
  chat: AiChatProfile;
  fallback: null;
  stt: SttProfile;
  configured: boolean;
  sttConfigured: boolean;
  modelMode?: AiModelMode;
  sources: {
    provider: string;
    apiKey: string;
    model: string;
  };
}

export interface ResolveAiConfigOptions {
  model?: string;
  baseUrl?: string;
  apiKey?: string;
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
  taskType?: AiTaskType;
  stage?: AiCallStage;
  autoFailover?: boolean;
  autoFallback?: boolean;
  maxModelSwitches?: number;
  onFailover?: (event: AiFailoverEvent) => void;
  excludedModels?: readonly string[];
  signal?: AbortSignal;
  config?: ResolvedAiConfig;
  fetchImpl?: FetchLike;
}

export interface AiChatResponse {
  text: string;
  provider: AiProviderName;
  model: string;
  usedFallback: boolean;
  failoverFrom?: string[];
  failoverCount?: number;
  usage?: {
    inputTokens?: number;
    cachedTokens?: number;
    outputTokens?: number;
    thoughtTokens?: number;
    totalTokens?: number;
    retriedTokens?: number;
    calls?: number;
    stage?: AiCallStage;
  };
}

export interface GeminiModelInfo {
  id: string;
  displayName: string;
  description: string;
  inputTokenLimit: number;
  outputTokenLimit: number;
}

export interface GeminiConnectionStatus {
  connected: boolean;
  modelId: string;
  displayName?: string;
  latencyMs: number | null;
  checkedAt: string;
  availableModelCount?: number;
  errorCode?: number | string;
  errorMessage?: string;
}

export interface CachedGeminiStatus {
  state: 'connected' | 'error' | 'configured' | 'not_configured' | 'locked';
  modelMode: AiModelMode;
  modelId: string;
  displayName: string;
  maskedKey: string;
  keySource: string;
  lastStatus: string | null;
  lastConnectedAt: string | null;
  lastCheckedAt: string | null;
  lastLatencyMs: number | null;
  lastError: string | null;
  availableModelCount: number | null;
}

export function maskSecret(secret: string | null | undefined): string {
  const val = String(secret || '').trim();
  if (!val) return '(not set)';
  if (val.length <= 8) return '****';
  return `${val.slice(0, 4)}...${val.slice(-4)}`;
}

export function formatTokenLimit(tokens: number | null | undefined): string {
  const n = Number(tokens || 0);
  if (!Number.isFinite(n) || n <= 0) return 'unknown context';
  if (n >= 1_000_000) {
    const m = (n / 1_000_000).toFixed(1).replace(/\.0$/, '');
    return `${m}M tokens`;
  }
  if (n >= 1_000) {
    const k = Math.round(n / 1_000);
    return `${k}K tokens`;
  }
  return `${Math.round(n)} tokens`;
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

  const keyPick = pick(
    options.apiKey,
    ['GEMINI_API_KEY', 'MIRRORGRAM_AI_KEY'],
    ['gemini-api-key', 'ai-api-key', 'ai-key'],
    'ai.api_key'
  );

  const modelPick = pick(
    options.model,
    ['GEMINI_MODEL', 'MIRRORGRAM_AI_MODEL'],
    ['gemini-model', 'ai-model'],
    'ai.model'
  );

  const rawMode = readDbAiSettingSafe('ai.model_mode', options.skipDb);
  const modelMode: AiModelMode = options.model
    ? 'manual'
    : rawMode === 'auto'
      ? 'auto'
      : 'manual';

  const activeAutoModel =
    modelMode === 'auto' ? readDbAiSettingSafe('ai.active_auto_model', options.skipDb) : null;
  const baseUrl = (options.baseUrl || '').trim() || GEMINI_API_BASE_URL;
  const model = (
    (modelMode === 'auto' && activeAutoModel ? activeAutoModel : modelPick.value) ||
    DEFAULT_GEMINI_MODEL
  ).replace(/^models\//, '');
  const apiKey = keyPick.value;

  if (apiKey) {
    registerActiveSecretForRedaction(apiKey);
  }

  const chat: AiChatProfile = {
    provider: 'gemini',
    model,
    baseUrl,
    apiKey,
  };

  const stt: SttProfile = {
    provider: 'gemini',
    model,
    baseUrl,
    apiKey,
  };

  const configured = Boolean(apiKey);

  return {
    chat,
    fallback: null,
    stt,
    configured,
    sttConfigured: configured,
    modelMode,
    sources: {
      provider: 'gemini',
      apiKey: keyPick.source,
      model: modelMode === 'auto' ? 'auto' : modelPick.source,
    },
  };
}

export function resolveDisplayNameForModel(
  modelId: string,
  options: { skipDb?: boolean; explicitDisplayName?: string; apiKey?: string } = {}
): string {
  const cleanId = String(modelId || '').trim().replace(/^models\//, '');
  if (!cleanId) return '';
  if (options.explicitDisplayName && options.explicitDisplayName.trim()) {
    return options.explicitDisplayName.trim();
  }
  if (!options.skipDb) {
    try {
      const cached = readCachedTextModels({ ttlMs: Number.MAX_SAFE_INTEGER, apiKey: options.apiKey });
      const hit = cached.models.find((m) => m.id === cleanId);
      if (hit?.displayName && hit.displayName.trim()) {
        return hit.displayName.trim();
      }
      const savedName = db.getAiSetting('ai.model_display_name');
      const savedFor = db.getAiSetting('ai.model_display_name_for');
      if (savedName && savedName.trim() && savedFor && savedFor.replace(/^models\//, '') === cleanId) {
        return savedName.trim();
      }
    } catch {
      // Ignore DB read issues
    }
  }
  return cleanId;
}

export function saveGeminiVerificationStatus(
  status: GeminiConnectionStatus,
  extra?: { displayName?: string; availableModelCount?: number }
): void {
  const cleanModelId = String(status.modelId || '').trim().replace(/^models\//, '');
  db.setAiSetting('ai.provider', 'gemini');
  db.setAiSetting('ai.last_status', status.connected ? 'connected' : 'error');
  db.setAiSetting('ai.last_checked_at', status.checkedAt);
  if (status.connected) {
    db.setAiSetting('ai.last_connected_at', status.checkedAt);
    db.setAiSetting('ai.last_error', '');
  } else {
    db.setAiSetting('ai.last_error', redactText(status.errorMessage || 'Connection failed.'));
  }
  if (typeof status.latencyMs === 'number' && Number.isFinite(status.latencyMs)) {
    db.setAiSetting('ai.last_latency_ms', String(Math.max(0, Math.round(status.latencyMs))));
  }
  const displayName =
    extra?.displayName ??
    status.displayName ??
    (cleanModelId ? resolveDisplayNameForModel(cleanModelId) : undefined);
  if (displayName) {
    db.setAiSetting('ai.model_display_name', displayName);
    if (cleanModelId) {
      db.setAiSetting('ai.model_display_name_for', cleanModelId);
    }
  }
  const modelCount = extra?.availableModelCount ?? status.availableModelCount;
  if (typeof modelCount === 'number' && Number.isFinite(modelCount) && modelCount >= 0) {
    db.setAiSetting('ai.available_models_count', String(Math.round(modelCount)));
  }
}

export function getCachedGeminiStatus(options: ResolveAiConfigOptions = {}): CachedGeminiStatus {
  const safeRead = (key: string): string | null => {
    if (options.skipDb) return null;
    try {
      return db.getAiSetting(key);
    } catch {
      return null;
    }
  };

  let resolved: ResolvedAiConfig;
  try {
    resolved = resolveAiConfig(options);
  } catch (err) {
    const rawModel = safeRead('ai.model') || DEFAULT_GEMINI_MODEL;
    const rawDisplay = safeRead('ai.model_display_name') || rawModel;
    const errMsg = err instanceof Error ? err.message : 'Vault is locked.';
    return {
      state: 'locked',
      modelMode: safeRead('ai.model_mode') === 'auto' ? 'auto' : 'manual',
      modelId: rawModel.replace(/^models\//, ''),
      displayName: rawDisplay,
      maskedKey: '(vault locked)',
      keySource: 'db',
      lastStatus: 'locked',
      lastConnectedAt: safeRead('ai.last_connected_at'),
      lastCheckedAt: safeRead('ai.last_checked_at'),
      lastLatencyMs: null,
      lastError: redactText(errMsg),
      availableModelCount: null,
    };
  }

  const lastStatus = safeRead('ai.last_status');
  const lastConnectedAt = safeRead('ai.last_connected_at');
  const lastCheckedAt = safeRead('ai.last_checked_at');
  const rawLatency = safeRead('ai.last_latency_ms');
  const lastLatencyMs = rawLatency && Number.isFinite(Number(rawLatency)) ? Number(rawLatency) : null;
  const lastError = safeRead('ai.last_error') || null;
  const displayName = resolveDisplayNameForModel(resolved.chat.model, {
    skipDb: options.skipDb,
    apiKey: resolved.configured ? resolved.chat.apiKey : undefined,
  });
  const rawCount = safeRead('ai.available_models_count');
  const availableModelCount =
    rawCount && Number.isFinite(Number(rawCount)) ? Number(rawCount) : null;

  let state: CachedGeminiStatus['state'];
  if (!resolved.configured) {
    state = 'not_configured';
  } else if (lastStatus === 'connected') {
    state = 'connected';
  } else if (lastStatus === 'error') {
    state = 'error';
  } else {
    state = 'configured';
  }

  return {
    state,
    modelMode: resolved.modelMode === 'auto' ? 'auto' : 'manual',
    modelId: resolved.chat.model,
    displayName,
    maskedKey: maskSecret(resolved.chat.apiKey),
    keySource: resolved.sources.apiKey,
    lastStatus,
    lastConnectedAt,
    lastCheckedAt,
    lastLatencyMs,
    lastError,
    availableModelCount,
  };
}

class AiHttpError extends Error {
  status: number;
  retryAfterMs: number | null;
  provider: AiProviderName;

  constructor(
    message: string,
    status: number,
    retryAfterMs: number | null = null
  ) {
    super(redactText(message));
    this.status = status;
    this.provider = 'gemini';
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterMs(headers: Headers | undefined): number | null {
  if (!headers) return null;
  const raw = headers.get('retry-after');
  if (!raw) return null;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec >= 0) {
    return Math.min(30_000, Math.round(sec * 1000));
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? Math.min(30_000, delta) : null;
  }
  return null;
}

function extractGeminiErrorDetail(rawText: string): string {
  try {
    const parsed = JSON.parse(rawText) as { error?: { message?: string; status?: string } };
    if (parsed.error?.message) return parsed.error.message;
    if (parsed.error?.status) return parsed.error.status;
  } catch {
    // keep raw text
  }
  return rawText;
}

export function formatGeminiErrorReason(
  status: number | string | undefined,
  rawDetail = ''
): string {
  const detail = redactText(String(rawDetail || '').trim()).slice(0, 220);
  if (status === 400) {
    if (/api[_ ]?key|invalid|not valid|expired/i.test(detail) || !detail) {
      return 'Invalid Gemini API key — double-check your key from Google AI Studio (aistudio.google.com/apikey).';
    }
    return `Gemini rejected the request (HTTP 400): ${detail}`;
  }
  if (status === 403) {
    return 'Gemini API key rejected or lacks permission (HTTP 403) — verify the key is active and enabled for the Gemini API.';
  }
  if (status === 404) {
    return "Selected Gemini model is unavailable for this API key (HTTP 404) — run 'mirrorgram ai model' to pick a live model.";
  }
  if (status === 429) {
    return "Gemini rate limit or quota exceeded (HTTP 429) — wait briefly or switch models with 'mirrorgram ai model'.";
  }
  if (typeof status === 'number' && status >= 500) {
    return `Gemini service is temporarily unavailable (HTTP ${status}) — please retry in a moment.`;
  }
  if (status === 'TIMEOUT') {
    return 'Connection timed out while contacting Gemini — check your internet connection and retry.';
  }
  if (status === 'NETWORK_ERROR') {
    return detail
      ? `Could not reach Gemini API: ${detail}`
      : 'Could not reach Gemini API — check your internet connection and retry.';
  }
  return detail || 'Unable to connect to Gemini API.';
}

function modelSortRank(id: string): number {
  const lower = id.toLowerCase();
  const isGemini = lower.startsWith('gemini-');
  const isSpecialized =
    /\b(tts|image|audio|robotics|computer-use|embedding|aqa|veo|imagen|learnlm|live|transcribe|dialog)\b/i.test(
      lower
    ) || /-(tts|image|audio)\b/i.test(lower);

  if (isGemini && !isSpecialized) {
    if (lower.includes('flash') && !lower.includes('lite')) return 0;
    if (lower.includes('flash')) return 1;
    if (lower.includes('pro')) return 2;
    return 3;
  }
  if (isGemini) return 4;
  return 5;
}

interface RawGeminiModelEntry {
  name?: string;
  displayName?: string;
  description?: string;
  inputTokenLimit?: number;
  outputTokenLimit?: number;
  supportedGenerationMethods?: string[];
  outputModalities?: string[];
  supportedOutputModalities?: string[];
}

export interface GeminiModelsMetaResult {
  models: GeminiModelInfo[];
  allModels: GeminiModelInfo[];
  totalGenerateContent: number;
  hiddenCount: number;
}

const NON_TEXT_MODEL_RE =
  /\bimagen\b|-image\b|image-gen|image-preview|nano-banana|image generation|generate images|image editing|\bveo\b|\blyria\b|\bomni\b|-omni\b|video generation|music generation|video model|audio model|-tts\b|\btts\b|\btranscribe\b|native-audio|-audio\b|audio-only|speech-to-text|\blive\b|\bbidi\b|text-to-speech|speech synthesis|audio output|live api|\bembedding\b|\bembeddings\b|\bembed\b|\baqa\b|attributed question answering|text embeddings|\bagent\b|deep-research|\bresearch\b|computer-use|browser-use|\brobotics\b|autonomous agent|computer use|deep research/i;

/**
 * Returns true only for general-purpose text/chat/reasoning Gemini models suitable
 * for the interactive MirrorGram model picker (while still allowing multimodal inputs).
 */
export function isTextGenerationModel(model: {
  id: string;
  displayName?: string;
  description?: string;
  supportedGenerationMethods?: string[];
  outputModalities?: string[];
  supportedOutputModalities?: string[];
}): boolean {
  if (Array.isArray(model.supportedGenerationMethods)) {
    if (!model.supportedGenerationMethods.includes('generateContent')) return false;
  }

  const modalities = model.outputModalities ?? model.supportedOutputModalities;
  if (Array.isArray(modalities) && modalities.length > 0) {
    const normalized = modalities.map((m) => String(m || '').trim().toUpperCase()).filter(Boolean);
    if (normalized.length > 0) {
      if (!normalized.includes('TEXT')) return false;
      if (normalized.some((m) => m === 'IMAGE' || m === 'VIDEO' || m === 'AUDIO')) return false;
    }
  }

  const haystack = `${model.id || ''} ${model.displayName || ''} ${model.description || ''}`;
  if (NON_TEXT_MODEL_RE.test(haystack)) return false;

  return true;
}

export interface GeminiRawResponsePayload {
  candidates?: Array<{
    content?: {
      parts?: Array<{
        text?: string;
        thought?: boolean;
        [key: string]: unknown;
      }>;
    };
    finishReason?: string;
    finishMessage?: string;
  }>;
  promptFeedback?: {
    blockReason?: string;
    blockReasonMessage?: string;
  };
  usageMetadata?: {
    promptTokenCount?: number;
    cachedContentTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
    totalTokenCount?: number;
  };
}

export interface GeminiPartsInfo {
  hasCandidate: boolean;
  visibleText: string;
  partsCount: number;
  thoughtPartsCount: number;
  finishReason: string | null;
  finishMessage: string | null;
  blockReason: string | null;
  blockReasonMessage: string | null;
  thoughtsTokenCount: number | null;
}

/**
 * Extracts visible text strictly from non-thought parts (`part.thought !== true`)
 * along with diagnostic metadata for empty-response error reporting.
 */
export function extractGeminiPartsInfo(data: GeminiRawResponsePayload | null | undefined): GeminiPartsInfo {
  const candidates = Array.isArray(data?.candidates) ? data!.candidates! : [];
  const candidate = candidates[0];
  const parts = Array.isArray(candidate?.content?.parts) ? candidate!.content!.parts! : [];

  const visibleChunks: string[] = [];
  let thoughtPartsCount = 0;
  for (const part of parts) {
    if (part?.thought === true) {
      thoughtPartsCount++;
      continue;
    }
    if (typeof part?.text === 'string' && part.text.length > 0) {
      visibleChunks.push(part.text);
    }
  }

  const thoughtsTokenCount =
    typeof data?.usageMetadata?.thoughtsTokenCount === 'number'
      ? data.usageMetadata.thoughtsTokenCount
      : null;

  return {
    hasCandidate: candidates.length > 0,
    visibleText: visibleChunks.join('').trim(),
    partsCount: parts.length,
    thoughtPartsCount,
    finishReason: typeof candidate?.finishReason === 'string' ? candidate.finishReason : null,
    finishMessage: typeof candidate?.finishMessage === 'string' ? candidate.finishMessage : null,
    blockReason:
      typeof data?.promptFeedback?.blockReason === 'string'
        ? data.promptFeedback.blockReason
        : null,
    blockReasonMessage:
      typeof data?.promptFeedback?.blockReasonMessage === 'string'
        ? data.promptFeedback.blockReasonMessage
        : null,
    thoughtsTokenCount,
  };
}

/**
 * Formats an honest plain-English diagnostic when Gemini returns no visible text.
 */
export function diagnoseEmptyGeminiResponse(
  data: GeminiRawResponsePayload | null | undefined,
  modelId: string
): string {
  const info = extractGeminiPartsInfo(data);
  if (info.blockReason) {
    const extra = info.blockReasonMessage ? ` — ${redactText(info.blockReasonMessage)}` : '';
    return `Gemini blocked this request (blockReason: ${info.blockReason}${extra}). Try rephrasing or switching models with 'mirrorgram ai model'.`;
  }

  const thoughtNote =
    info.thoughtsTokenCount !== null ? `, thoughtsTokenCount: ${info.thoughtsTokenCount}` : '';
  const partsNote = `parts: ${info.partsCount}${info.thoughtPartsCount > 0 ? ` (${info.thoughtPartsCount} thought)` : ''}`;

  if (info.finishReason === 'MAX_TOKENS') {
    return `Gemini hit its output token limit before returning visible text on ${modelId} (finishReason: MAX_TOKENS, ${partsNote}${thoughtNote}). Try again or switch to a faster model with 'mirrorgram ai model'.`;
  }

  if (info.finishReason && info.finishReason !== 'STOP') {
    const extra = info.finishMessage ? ` — ${redactText(info.finishMessage)}` : '';
    return `Gemini returned no visible text on ${modelId} (finishReason: ${info.finishReason}${extra}, ${partsNote}${thoughtNote}).`;
  }

  const detail = info.finishMessage ? `, detail: ${redactText(info.finishMessage)}` : '';
  return `Gemini returned no visible text on ${modelId} (finishReason: ${info.finishReason || 'none'}, ${partsNote}${thoughtNote}${detail}). Try retrying or switching models with 'mirrorgram ai model'.`;
}

/**
 * Fetches live models available to the provided Gemini API key, following pagination
 * and returning both filtered text-only models and full generateContent counts.
 */
export async function listGeminiModelsWithMeta(
  apiKey: string,
  options: { fetchImpl?: FetchLike; timeoutMs?: number; baseUrl?: string; includeAll?: boolean } = {}
): Promise<GeminiModelsMetaResult> {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new Error("No Gemini API key provided. Run 'mirrorgram ai setup' to configure one.");
  }
  registerActiveSecretForRedaction(cleanKey);

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GEMINI_PROBE_TIMEOUT_MS;
  const base = (options.baseUrl || GEMINI_API_BASE_URL).replace(/\/+$/, '');

  const seenIds = new Set<string>();
  const allEntries: Array<{ info: GeminiModelInfo; isText: boolean }> = [];
  let pageToken = '';
  const maxPages = 10;

  for (let page = 0; page < maxPages; page++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const qs = new URLSearchParams({ pageSize: '100' });
      if (pageToken) qs.set('pageToken', pageToken);
      const url = `${base}/models?${qs.toString()}`;

      const res = await fetchImpl(url, {
        method: 'GET',
        headers: {
          'x-goog-api-key': cleanKey,
        },
        signal: controller.signal,
      });

      const rawText = await res.text();
      if (!res.ok) {
        const detail = extractGeminiErrorDetail(rawText);
        throw new AiHttpError(
          formatGeminiErrorReason(res.status, detail),
          res.status,
          parseRetryAfterMs(res.headers)
        );
      }

      const data = JSON.parse(rawText) as {
        models?: RawGeminiModelEntry[];
        nextPageToken?: string;
      };

      for (const m of data.models || []) {
        const methods = Array.isArray(m.supportedGenerationMethods)
          ? m.supportedGenerationMethods
          : [];
        if (!methods.includes('generateContent')) continue;
        const rawName = String(m.name || '').trim();
        if (!rawName) continue;
        const id = rawName.replace(/^models\//, '');
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);

        const info: GeminiModelInfo = {
          id,
          displayName: String(m.displayName || id).trim(),
          description: String(m.description || '').trim(),
          inputTokenLimit: Number(m.inputTokenLimit || 0),
          outputTokenLimit: Number(m.outputTokenLimit || 0),
        };
        const isText = isTextGenerationModel({
          ...info,
          supportedGenerationMethods: methods,
          outputModalities: m.outputModalities,
          supportedOutputModalities: m.supportedOutputModalities,
        });
        allEntries.push({ info, isText });
      }

      const nextToken = typeof data.nextPageToken === 'string' ? data.nextPageToken.trim() : '';
      if (!nextToken || nextToken === pageToken) break;
      pageToken = nextToken;
    } catch (err) {
      if (err instanceof AiHttpError) throw err;
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error(formatGeminiErrorReason('TIMEOUT'));
      }
      throw new Error(
        formatGeminiErrorReason(
          'NETWORK_ERROR',
          err instanceof Error ? err.message : String(err)
        )
      );
    } finally {
      clearTimeout(timer);
    }
  }

  const sortFn = (a: GeminiModelInfo, b: GeminiModelInfo) => {
    const rankDiff = modelSortRank(a.id) - modelSortRank(b.id);
    if (rankDiff !== 0) return rankDiff;
    return a.id.localeCompare(b.id);
  };

  const allModels = allEntries.map((e) => e.info).sort(sortFn);
  const textModels = allEntries.filter((e) => e.isText).map((e) => e.info).sort(sortFn);
  const hiddenCount = Math.max(0, allModels.length - textModels.length);

  return {
    models: options.includeAll ? allModels : textModels,
    allModels,
    totalGenerateContent: allModels.length,
    hiddenCount,
  };
}

/**
 * Fetches live models available to the provided Gemini API key, following pagination
 * and filtering to general-purpose text `generateContent` models by default.
 * Pass `{ includeAll: true }` to include specialized/non-text models for debugging.
 * The API key is sent strictly via the `x-goog-api-key` HTTP header.
 */
export async function listGeminiModels(
  apiKey: string,
  options: { fetchImpl?: FetchLike; timeoutMs?: number; baseUrl?: string; includeAll?: boolean } = {}
): Promise<GeminiModelInfo[]> {
  const result = await listGeminiModelsWithMeta(apiKey, options);
  return result.models;
}

export interface AiModelHealthEntry {
  model_id: string;
  status: string;
  cooldown_until: string | null;
  last_error_code: string | null;
  avg_latency_ms: number | null;
  last_success_at: string | null;
  updated_at: string;
}

const TIMEOUT_BY_TASK_AUTO: Record<AiTaskType, number> = {
  routing: 12_000,
  ping: 12_000,
  watch_filter: 12_000,
  stage2: 15_000,
  ask: 20_000,
  translate: 20_000,
  filename: 20_000,
  general: 20_000,
  digest: 45_000,
  transcribe: 45_000,
};

const TIMEOUT_BY_TASK_MANUAL: Record<AiTaskType, number> = {
  ...TIMEOUT_BY_TASK_AUTO,
  routing: 25_000,
  ping: 25_000,
  watch_filter: 25_000,
};

export function isHeavyReasoningModel(modelId: string): boolean {
  const lower = String(modelId || '').trim().toLowerCase().replace(/^models\//, '');
  return (
    /^gemini-4(?:[.-]|$)/.test(lower) ||
    /^gemma-4(?:[.-]|$)/.test(lower) ||
    /^gemma-(?:2|3|4)(?:[.-]|$)/.test(lower) ||
    /\b(helium|hydrogen|neon|carbon|argon)\b/.test(lower) ||
    /\bpro\b/.test(lower)
  );
}

export function getAttemptTimeoutMs(
  taskType: AiTaskType,
  isAutoMode: boolean,
  explicitTimeoutMs?: number,
  modelId?: string
): number {
  if (typeof explicitTimeoutMs === 'number' && Number.isFinite(explicitTimeoutMs) && explicitTimeoutMs > 0) {
    return explicitTimeoutMs;
  }
  const base = isAutoMode ? TIMEOUT_BY_TASK_AUTO[taskType] : TIMEOUT_BY_TASK_MANUAL[taskType];
  if (modelId && isHeavyReasoningModel(modelId)) {
    if (taskType === 'routing' || taskType === 'ping' || taskType === 'watch_filter') {
      return Math.max(base, 20_000);
    }
    if (taskType === 'stage2' || taskType === 'ask' || taskType === 'general') {
      return Math.max(base, 28_000);
    }
  }
  return base;
}

export function isGemini4Model(modelId: string): boolean {
  const lower = String(modelId || '').trim().toLowerCase().replace(/^models\//, '');
  return /^gemini-4(?:[.-]|$)/.test(lower) || /\b(helium|hydrogen|neon|carbon|argon)\b/.test(lower);
}

export function getAiModelMode(): AiModelMode {
  try {
    return db.getAiSetting('ai.model_mode') === 'auto' ? 'auto' : 'manual';
  } catch {
    return 'manual';
  }
}

export function setAiModelMode(mode: AiModelMode): void {
  db.setAiSetting('ai.model_mode', mode);
}

export function getActiveAutoModel(): string | null {
  try {
    const val = db.getAiSetting('ai.active_auto_model');
    return val ? val.trim().replace(/^models\//, '') : null;
  } catch {
    return null;
  }
}

export function setActiveAutoModel(modelId: string): void {
  const clean = String(modelId || '').trim().replace(/^models\//, '');
  if (clean) db.setAiSetting('ai.active_auto_model', clean);
}

function safeReadHealthList(): AiModelHealthEntry[] {
  try {
    return db.listAiModelHealth();
  } catch {
    return [];
  }
}

function safeGetHealth(modelId: string): AiModelHealthEntry | null {
  try {
    return db.getAiModelHealth(modelId);
  } catch {
    return null;
  }
}

function safeUpsertHealth(entry: {
  model_id: string;
  status: string;
  cooldown_until?: string | null;
  last_error_code?: string | null;
  avg_latency_ms?: number | null;
  last_success_at?: string | null;
}): void {
  try {
    db.upsertAiModelHealth(entry);
  } catch {
    // Non-fatal in read-only or skipped-DB environments
  }
}

export function recordAiUsageSafe(entry: {
  modelId: string;
  requests?: number;
  promptTokens?: number;
  outputTokens?: number;
  thoughtTokens?: number;
  localSavedRequests?: number;
}): void {
  try {
    db.recordAiUsage(entry);
  } catch {
    // Non-fatal in read-only or skipped-DB environments
  }
}

export function recordModelSuccess(
  modelId: string,
  latencyMs: number,
  usage?: { inputTokens?: number; outputTokens?: number; thoughtTokens?: number }
): void {
  const prev = safeGetHealth(modelId);
  const prevAvg = prev?.avg_latency_ms;
  const clampedLatency = Math.max(0, Math.round(latencyMs));
  const avgLatency =
    typeof prevAvg === 'number' && prevAvg > 0
      ? Math.round(prevAvg * 0.65 + clampedLatency * 0.35)
      : clampedLatency;

  safeUpsertHealth({
    model_id: modelId,
    status: 'healthy',
    cooldown_until: null,
    last_error_code: null,
    avg_latency_ms: avgLatency,
    last_success_at: new Date().toISOString(),
  });

  if (usage) {
    recordAiUsageSafe({
      modelId,
      requests: 1,
      promptTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      thoughtTokens: usage.thoughtTokens ?? 0,
    });
  } else {
    recordAiUsageSafe({ modelId, requests: 1 });
  }
}

export function computeNextMidnightPacificIso(nowMs = Date.now()): string {
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const parts = Object.fromEntries(dtf.formatToParts(new Date(nowMs)).map((p) => [p.type, p.value]));
    const year = Number(parts.year);
    const month = Number(parts.month);
    const day = Number(parts.day);
    // Find UTC offset of America/Los_Angeles at roughly noon tomorrow to stay DST-safe
    const approxNextMidnight = Date.UTC(year, month - 1, day + 1, 8, 0, 0);
    const probeParts = Object.fromEntries(
      dtf.formatToParts(new Date(approxNextMidnight)).map((p) => [p.type, p.value])
    );
    const probeHour = Number(probeParts.hour === '24' ? '0' : probeParts.hour);
    const correctedMs = approxNextMidnight - probeHour * 3_600_000;
    if (Number.isFinite(correctedMs) && correctedMs > nowMs + 60_000) {
      return new Date(correctedMs).toISOString();
    }
  } catch {
    // Fallback below if Intl timeZone is unavailable
  }
  return new Date(nowMs + 6 * 60 * 60 * 1000).toISOString();
}

export function isModelHealthOnCooldown(
  health: AiModelHealthEntry | null | undefined,
  nowMs = Date.now()
): boolean {
  if (!health) return false;
  if (health.cooldown_until) {
    const untilMs = Date.parse(health.cooldown_until);
    if (Number.isFinite(untilMs) && untilMs > nowMs) return true;
  }
  return false;
}

export function formatCooldownBadge(
  health: AiModelHealthEntry | null | undefined,
  nowMs = Date.now()
): string {
  if (!health || !isModelHealthOnCooldown(health, nowMs)) return '';
  if (health.status === 'unavailable') return '[unavailable]';
  if (health.status === 'paid_only') return '[paid only]';
  const untilMs = health.cooldown_until ? Date.parse(health.cooldown_until) : NaN;
  if (!Number.isFinite(untilMs)) return '[cooldown]';
  const remSec = Math.max(1, Math.ceil((untilMs - nowMs) / 1000));
  if (remSec < 90) return `[cooldown ${remSec}s]`;
  const remMin = Math.ceil(remSec / 60);
  if (remMin < 90) return `[cooldown ${remMin}m]`;
  const remHr = Math.ceil(remMin / 60);
  return `[cooldown ${remHr}h]`;
}

export function getModelHealthSummary(
  models: Array<{ id: string }>,
  healthList?: AiModelHealthEntry[],
  nowMs = Date.now()
): { healthy: number; coolingDown: number; unavailable: number; total: number } {
  const list = healthList ?? safeReadHealthList();
  const byId = new Map(list.map((h) => [h.model_id, h]));
  let healthy = 0;
  let coolingDown = 0;
  let unavailable = 0;
  for (const m of models) {
    const h = byId.get(m.id);
    if (h && isModelHealthOnCooldown(h, nowMs)) {
      if (h.status === 'unavailable' || h.status === 'paid_only') unavailable++;
      else coolingDown++;
    } else {
      healthy++;
    }
  }
  return { healthy, coolingDown, unavailable, total: models.length };
}

function extractModelVersionNumber(modelId: string): number {
  const lower = modelId.toLowerCase();
  const match = lower.match(/(?:gemini|gemma)-(\d+(?:\.\d+)?)/);
  return match ? Number(match[1]) : 0;
}

function autoModelTier(modelId: string, _taskType: AiTaskType): number {
  const lower = modelId.toLowerCase();
  const ver = extractModelVersionNumber(lower);
  const isDeprecatedGen = ver > 0 && ver < 3;
  const isPreview = /\b(preview|exp|experimental)\b|-preview\b|-exp\b/i.test(lower);
  const isPaidLeaning =
    /\b(neon|carbon|argon)\b/i.test(lower) ||
    /(?:^|-)pro(?:-|$)/i.test(lower) ||
    /-pro-preview\b/i.test(lower);

  if (isPaidLeaning) return 5;
  if (isDeprecatedGen) return 4;

  if (lower.includes('flash-lite')) return 0;
  if (lower.includes('flash') && !isPreview) return 1;
  if (/\b(hydrogen|helium)\b/.test(lower)) return 1.2;
  if (/^gemma-4(?:[.-]|$)/.test(lower)) return 2;
  if (lower.includes('flash') && isPreview) return 3;
  return 3.5;
}

/**
 * Dynamically ranks live-discovered general-purpose text models for Auto mode:
 *  Tier 1: newest flash-lite (highest free-tier headroom & lowest tokens)
 *  Tier 2: stable non-preview flash, then hydrogen/helium (minimal thinking)
 *  Tier 3: instruction-tuned gemma-4-* text models
 *  Tier 4: preview flash / other text models, then deprecated 2.5/2.0 fallback
 *  Tier 5: paid-only-leaning tiers (neon, carbon, argon, pro) dead last
 * Healthy non-cooled-down models always precede cooling-down/unavailable ones,
 * and sticky winners (recent last_success_at) lead within the same tier.
 */
export function rankModelsForAuto(
  models: GeminiModelInfo[],
  taskType: AiTaskType = 'general',
  healthList?: AiModelHealthEntry[],
  nowMs = Date.now()
): GeminiModelInfo[] {
  const list = healthList ?? safeReadHealthList();
  const byId = new Map(list.map((h) => [h.model_id, h]));

  const textOnly = models.filter((m) => isTextGenerationModel(m));
  const nonBlocked = textOnly.filter((m) => {
    const h = byId.get(m.id);
    if (!h) return true;
    return h.status !== 'paid_only' && h.status !== 'unavailable';
  });
  const pool = nonBlocked.length > 0 ? nonBlocked : textOnly;

  const isRecentlyUnstable = (h: AiModelHealthEntry | undefined): boolean => {
    const code = String(h?.last_error_code || '').trim().toUpperCase();
    return (
      code === '503' ||
      code === '502' ||
      code === '504' ||
      code === '500' ||
      code === 'TIMEOUT' ||
      code === 'EMPTY_RESPONSE'
    );
  };

  return [...pool].sort((a, b) => {
    const ha = byId.get(a.id);
    const hb = byId.get(b.id);
    const coolA = isModelHealthOnCooldown(ha, nowMs) ? 1 : 0;
    const coolB = isModelHealthOnCooldown(hb, nowMs) ? 1 : 0;
    if (coolA !== coolB) return coolA - coolB;

    const unstableA = isRecentlyUnstable(ha) ? 1 : 0;
    const unstableB = isRecentlyUnstable(hb) ? 1 : 0;
    if (unstableA !== unstableB) return unstableA - unstableB;

    // Tier strictly precedes sticky winners so slower Tier 2 models (e.g. Helium)
    // never hijack routine Tier 0 flash-lite routing/chat prompts across tiers.
    const tierA = autoModelTier(a.id, taskType);
    const tierB = autoModelTier(b.id, taskType);
    if (tierA !== tierB) return tierA - tierB;

    // Sticky winner: verified recent success leads peers ONLY within the same tier
    const succA = ha?.last_success_at ? Date.parse(ha.last_success_at) || 0 : 0;
    const succB = hb?.last_success_at ? Date.parse(hb.last_success_at) || 0 : 0;
    if ((succA > 0) !== (succB > 0)) return succA > 0 ? -1 : 1;

    // Newest version first
    const verA = extractModelVersionNumber(a.id);
    const verB = extractModelVersionNumber(b.id);
    if (verA !== verB) return verB - verA;

    // Faster rolling latency wins ties
    const latA = typeof ha?.avg_latency_ms === 'number' ? ha.avg_latency_ms : Number.MAX_SAFE_INTEGER;
    const latB = typeof hb?.avg_latency_ms === 'number' ? hb.avg_latency_ms : Number.MAX_SAFE_INTEGER;
    if (latA !== latB) return latA - latB;

    return a.id.localeCompare(b.id);
  });
}

export function computeApiKeyFingerprint(apiKey: string): string {
  const normalized = String(apiKey || '').trim();
  if (!normalized) return '';
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

export function cacheTextModels(
  models: GeminiModelInfo[],
  nowIso = new Date().toISOString(),
  apiKey?: string
): void {
  try {
    db.setAiSetting('ai.cached_models_json', JSON.stringify(models));
    db.setAiSetting('ai.cached_models_at', nowIso);
    db.setAiSetting('ai.available_models_count', String(models.length));
    if (apiKey !== undefined) {
      db.setAiSetting('ai.cached_models_key_hash', computeApiKeyFingerprint(apiKey));
    }
  } catch {
    // Ignore cache write errors in read-only environments
  }
}

export function readCachedTextModels(
  options: { ttlMs?: number; nowMs?: number; apiKey?: string } = {}
): { models: GeminiModelInfo[]; cachedAt: string | null; expired: boolean } {
  const ttlMs = options.ttlMs ?? MODEL_CACHE_TTL_MS;
  const nowMs = options.nowMs ?? Date.now();
  try {
    const rawJson = db.getAiSetting('ai.cached_models_json');
    const cachedAt = db.getAiSetting('ai.cached_models_at');
    if (!rawJson) return { models: [], cachedAt: null, expired: true };
    if (options.apiKey !== undefined) {
      const expectedHash = computeApiKeyFingerprint(options.apiKey);
      const cachedHash = db.getAiSetting('ai.cached_models_key_hash') || '';
      if (!expectedHash || cachedHash !== expectedHash) {
        return { models: [], cachedAt, expired: true };
      }
    }
    const parsed = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return { models: [], cachedAt: null, expired: true };
    const models = parsed.filter(
      (m): m is GeminiModelInfo =>
        Boolean(m && typeof m.id === 'string' && m.id.trim().length > 0 && isTextGenerationModel(m))
    );
    const ts = cachedAt ? Date.parse(cachedAt) : NaN;
    const expired = !Number.isFinite(ts) || nowMs - ts > ttlMs || models.length === 0;
    return { models, cachedAt, expired };
  } catch {
    return { models: [], cachedAt: null, expired: true };
  }
}

export async function getCachedOrFetchTextModels(
  apiKey: string,
  options: {
    fetchImpl?: FetchLike;
    baseUrl?: string;
    forceRefresh?: boolean;
    ttlMs?: number;
  } = {}
): Promise<GeminiModelInfo[]> {
  if (!options.forceRefresh) {
    const cached = readCachedTextModels({ ttlMs: options.ttlMs, apiKey });
    if (!cached.expired && cached.models.length > 0) {
      return cached.models;
    }
  }
  const meta = await listGeminiModelsWithMeta(apiKey, {
    fetchImpl: options.fetchImpl,
    baseUrl: options.baseUrl,
  });
  cacheTextModels(meta.models, new Date().toISOString(), apiKey);
  return meta.models;
}

export type GeminiFailureKind =
  | 'fatal_auth'
  | 'safety_block'
  | 'network'
  | 'param_unsupported'
  | 'rate_limit_paid'
  | 'rate_limit_daily'
  | 'rate_limit_burst'
  | 'unavailable'
  | 'transient'
  | 'timeout'
  | 'empty_response'
  | 'other';

export interface GeminiFailureClassification {
  kind: GeminiFailureKind;
  abortAll: boolean;
  healthStatus?: 'cooldown' | 'unavailable' | 'paid_only';
  cooldownUntil?: string;
  errorCode: string;
  unsupportedParam?:
    | 'thinkingLevel'
    | 'thinkingConfig'
    | 'thinkingBudget'
    | 'temperature'
    | 'top_p'
    | 'top_k'
    | 'responseMimeType';
  reason: string;
}

function detectUnsupportedParam(detail: string): GeminiFailureClassification['unsupportedParam'] {
  if (/api[_ ]?key|not valid|expired/i.test(detail)) return undefined;
  if (/top_?k/i.test(detail)) return 'top_k';
  if (/top_?p/i.test(detail)) return 'top_p';
  if (/\btemperature\b/i.test(detail)) return 'temperature';
  if (/response_?mime_?type|application\/json|json mode|mime.?type|structured output/i.test(detail)) {
    return 'responseMimeType';
  }
  if (/thinking[_ ]?budget/i.test(detail)) return 'thinkingBudget';
  // If specifically rejecting MINIMAL level while mentioning LOW/MEDIUM/HIGH, step down to LOW
  if (/\bminimal\b/i.test(detail) && /\b(low|medium|high|thinking[_ ]?level)\b/i.test(detail)) {
    return 'thinkingLevel';
  }
  if (/thinking(?:_?config|_?budget|_?level)?|unknown name\s*["']?thinking/i.test(detail)) {
    return 'thinkingConfig';
  }
  return undefined;
}

export function classifyGeminiFailure(
  status: number | 'TIMEOUT' | 'NETWORK_ERROR' | 'SAFETY_BLOCK' | 'EMPTY_RESPONSE',
  rawDetail = '',
  options: { nowMs?: number; previousHealth?: AiModelHealthEntry | null } = {}
): GeminiFailureClassification {
  const nowMs = options.nowMs ?? Date.now();
  const detail = redactText(String(rawDetail || '').trim());
  const prev = options.previousHealth ?? null;

  if (status === 'SAFETY_BLOCK') {
    return {
      kind: 'safety_block',
      abortAll: true,
      errorCode: 'SAFETY_BLOCK',
      reason: detail || 'Gemini blocked this request for safety reasons.',
    };
  }

  if (
    status === 401 ||
    (status === 400 && /api[_ ]?key[_ ]?invalid|api key not valid|invalid api key|expired/i.test(detail)) ||
    (status === 403 && /api[_ ]?key|revoked|disabled|invalid|not enabled|billing account/i.test(detail))
  ) {
    return {
      kind: 'fatal_auth',
      abortAll: true,
      errorCode: String(status),
      reason: formatGeminiErrorReason(status, detail),
    };
  }

  if (status === 403) {
    // Non-key-specific 403 may still be project-wide; abort cleanly to avoid spamming
    return {
      kind: 'fatal_auth',
      abortAll: true,
      errorCode: '403',
      reason: formatGeminiErrorReason(403, detail),
    };
  }

  if (status === 400) {
    const param = detectUnsupportedParam(detail);
    if (param) {
      return {
        kind: 'param_unsupported',
        abortAll: false,
        unsupportedParam: param,
        errorCode: '400',
        reason: formatGeminiErrorReason(400, detail),
      };
    }
    return {
      kind: 'other',
      abortAll: false,
      errorCode: '400',
      reason: formatGeminiErrorReason(400, detail),
    };
  }

  if (status === 429) {
    const hasZeroQuota =
      /\blimit\s*[:=]\s*0\b/i.test(detail) ||
      /"?quota_?(?:value|limit(?:_?value)?)"?\s*[:=]\s*"?0"?(?=$|[\s,}\]])/i.test(detail);
    const hasPositiveQuota =
      /\blimit\s*[:=]\s*[1-9]\d*\b/i.test(detail) ||
      /"?quota_?(?:value|limit(?:_?value)?)"?\s*[:=]\s*"?[1-9]\d*"?(?=$|[\s,}\]])/i.test(detail);
    const hasExplicitNoFreeTier =
      /\b(?:not\s+(?:available|offered|supported)\s+on\s+(?:the\s+)?free\s+tier|free\s+tier\s+is\s+not\s+(?:available|supported)|requires?\s+(?:a\s+)?paid\s+(?:tier|plan)|no\s+free\s+tier)\b/i.test(
        detail
      ) ||
      (/\b(?:enable\s+billing|billing\s+(?:is\s+)?required|paid\s+(?:tier|plan)\s+only)\b/i.test(
        detail
      ) &&
        !hasPositiveQuota);
    if (hasZeroQuota || (hasExplicitNoFreeTier && !hasPositiveQuota)) {
      return {
        kind: 'rate_limit_paid',
        abortAll: false,
        healthStatus: 'paid_only',
        cooldownUntil: new Date(nowMs + 24 * 60 * 60 * 1000).toISOString(),
        errorCode: '429_PAID',
        reason: 'not on free tier (limit: 0)',
      };
    }
    if (/per[\s_-]*day|perday|daily|\brpd\b/i.test(detail)) {
      return {
        kind: 'rate_limit_daily',
        abortAll: false,
        healthStatus: 'cooldown',
        cooldownUntil: computeNextMidnightPacificIso(nowMs),
        errorCode: '429_RPD',
        reason: 'daily quota exhausted',
      };
    }
    return {
      kind: 'rate_limit_burst',
      abortAll: false,
      healthStatus: 'cooldown',
      cooldownUntil: new Date(nowMs + 65 * 1000).toISOString(),
      errorCode: '429',
      reason: 'rate limited (429)',
    };
  }

  if (status === 404) {
    return {
      kind: 'unavailable',
      abortAll: false,
      healthStatus: 'unavailable',
      cooldownUntil: new Date(nowMs + 24 * 60 * 60 * 1000).toISOString(),
      errorCode: '404',
      reason: 'unavailable (404)',
    };
  }

  if (status === 'TIMEOUT' || status === 500 || status === 502 || status === 503 || status === 504) {
    const wasAlreadyCooling = Boolean(
      prev && (prev.status === 'cooldown' || prev.last_error_code === String(status))
    );
    const durationMs = wasAlreadyCooling ? 10 * 60 * 1000 : 3 * 60 * 1000;
    return {
      kind: status === 'TIMEOUT' ? 'timeout' : 'transient',
      abortAll: false,
      healthStatus: 'cooldown',
      cooldownUntil: new Date(nowMs + durationMs).toISOString(),
      errorCode: String(status),
      reason: status === 'TIMEOUT' ? 'timed out' : `unavailable (HTTP ${status})`,
    };
  }

  if (status === 'EMPTY_RESPONSE') {
    return {
      kind: 'empty_response',
      abortAll: false,
      healthStatus: 'cooldown',
      cooldownUntil: new Date(nowMs + 3 * 60 * 1000).toISOString(),
      errorCode: 'EMPTY_RESPONSE',
      reason: detail || 'returned no visible text',
    };
  }

  if (status === 'NETWORK_ERROR' || /\b(?:ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|getaddrinfo)\b/i.test(detail)) {
    const codeMatch = detail.match(/\b(ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED|ECONNRESET)\b/i);
    const codeLabel = codeMatch ? codeMatch[1].toUpperCase() : 'NETWORK_ERROR';
    return {
      kind: 'network',
      abortAll: true,
      errorCode: codeLabel,
      reason: detail
        ? `Network/DNS error contacting Gemini API (${codeLabel}): ${detail}. Check your internet connection or DNS and retry.`
        : `Network/DNS error contacting Gemini API (${codeLabel}). Check your internet connection or DNS and retry.`,
    };
  }

  return {
    kind: 'other',
    abortAll: false,
    errorCode: String(status),
    reason: formatGeminiErrorReason(status, detail),
  };
}

function formatFetchErrorDetail(err: unknown): string {
  if (!(err instanceof Error)) return redactText(String(err || ''));
  const parts: string[] = [];
  if (err.message) parts.push(err.message);
  const cause = (err as { cause?: { code?: unknown; message?: unknown } }).cause;
  if (cause && typeof cause === 'object') {
    const causeMsg = typeof cause.message === 'string' ? cause.message.trim() : '';
    const causeCode = typeof cause.code === 'string' ? cause.code.trim() : '';
    if (causeMsg && !parts.some((p) => p.includes(causeMsg))) {
      parts.push(causeMsg);
    } else if (causeCode && !parts.some((p) => p.includes(causeCode))) {
      parts.push(causeCode);
    }
  }
  return redactText(parts.join(' — '));
}

export function recordModelFailure(
  modelId: string,
  classification: GeminiFailureClassification
): void {
  if (!classification.healthStatus || !classification.cooldownUntil) return;
  const prev = safeGetHealth(modelId);
  safeUpsertHealth({
    model_id: modelId,
    status: classification.healthStatus,
    cooldown_until: classification.cooldownUntil,
    last_error_code: classification.errorCode,
    avg_latency_ms: prev?.avg_latency_ms ?? null,
    last_success_at: prev?.last_success_at ?? null,
  });
}

class ClassifiedGeminiError extends Error {
  classification: GeminiFailureClassification;
  retryAfterMs: number | null;

  constructor(classification: GeminiFailureClassification, retryAfterMs: number | null = null) {
    super(redactText(classification.reason));
    this.classification = classification;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Performs a lightweight `generateContent` ping against the selected Gemini model
 * and returns structured connection status and round-trip latency.
 * Uses minimal thinking (`thinkingLevel: "MINIMAL"`) and `maxOutputTokens: 16`,
 * never sending `thinkingBudget` or `temperature` to Gemini 4 models.
 */
export async function verifyGeminiConnection(
  apiKey: string,
  modelId: string,
  options: {
    fetchImpl?: FetchLike;
    timeoutMs?: number;
    baseUrl?: string;
    availableModelCount?: number;
    displayName?: string;
    isAutoMode?: boolean;
  } = {}
): Promise<GeminiConnectionStatus> {
  const cleanKey = String(apiKey || '').trim();
  const cleanModel = String(modelId || DEFAULT_GEMINI_MODEL)
    .trim()
    .replace(/^models\//, '');
  const checkedAt = new Date().toISOString();

  if (!cleanKey) {
    return {
      connected: false,
      modelId: cleanModel,
      displayName: options.displayName,
      latencyMs: null,
      checkedAt,
      availableModelCount: options.availableModelCount,
      errorCode: 'MISSING_KEY',
      errorMessage: "No Gemini API key configured. Run 'mirrorgram ai setup' to connect Gemini.",
    };
  }
  registerActiveSecretForRedaction(cleanKey);

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = getAttemptTimeoutMs('ping', options.isAutoMode ?? true, options.timeoutMs);
  const base = (options.baseUrl || GEMINI_API_BASE_URL).replace(/\/+$/, '');
  const url = `${base}/models/${encodeURIComponent(cleanModel)}:generateContent`;
  const gemini4 = isGemini4Model(cleanModel);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  const sendPing = async (
    maxOutputTokens: number,
    thinkingMode: 'MINIMAL' | 'LOW' | 'OMIT',
    includeTemp: boolean
  ) => {
    const generationConfig: Record<string, unknown> = {
      maxOutputTokens,
    };
    if (includeTemp && !gemini4) {
      generationConfig.temperature = 0;
    }
    const effectiveThinkingMode =
      gemini4 && thinkingMode === 'MINIMAL' ? 'LOW' : thinkingMode;
    if (effectiveThinkingMode === 'MINIMAL') {
      generationConfig.thinkingConfig = { thinkingLevel: 'MINIMAL' };
    } else if (effectiveThinkingMode === 'LOW') {
      generationConfig.thinkingConfig = { thinkingLevel: 'LOW' };
    }
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': cleanKey,
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Reply OK' }] }],
        generationConfig,
      }),
      signal: controller.signal,
    });
    const rawText = await res.text();
    return { res, rawText };
  };

  try {
    let maxOutputTokens = 16;
    let thinkingMode: 'MINIMAL' | 'LOW' | 'OMIT' = gemini4 ? 'LOW' : 'MINIMAL';
    let includeTemp = !gemini4;

    let { res, rawText } = await sendPing(maxOutputTokens, thinkingMode, includeTemp);

    // Strip/step-down only the unsupported param on HTTP 400
    for (let fixAttempt = 0; fixAttempt < 2 && !res.ok && res.status === 400; fixAttempt++) {
      const detail = extractGeminiErrorDetail(rawText);
      const cls = classifyGeminiFailure(400, detail);
      if (cls.kind !== 'param_unsupported') break;
      if (cls.unsupportedParam === 'thinkingLevel' && thinkingMode === 'MINIMAL') {
        thinkingMode = 'LOW';
      } else if (
        (cls.unsupportedParam === 'thinkingConfig' ||
          cls.unsupportedParam === 'thinkingBudget' ||
          cls.unsupportedParam === 'thinkingLevel') &&
        thinkingMode !== 'OMIT'
      ) {
        thinkingMode = 'OMIT';
        maxOutputTokens = Math.max(maxOutputTokens, 256);
      } else if (cls.unsupportedParam === 'temperature' && includeTemp) {
        includeTemp = false;
      } else {
        break;
      }
      ({ res, rawText } = await sendPing(maxOutputTokens, thinkingMode, includeTemp));
    }

    if (!res.ok) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const detail = extractGeminiErrorDetail(rawText);
      const cls = classifyGeminiFailure(res.status, detail, {
        previousHealth: safeGetHealth(cleanModel),
      });
      recordModelFailure(cleanModel, cls);
      return {
        connected: false,
        modelId: cleanModel,
        displayName: options.displayName,
        latencyMs,
        checkedAt,
        availableModelCount: options.availableModelCount,
        errorCode: res.status,
        errorMessage: formatGeminiErrorReason(res.status, detail),
      };
    }

    let data = JSON.parse(rawText) as GeminiRawResponsePayload;
    let info = extractGeminiPartsInfo(data);

    // Retry once with higher output budget if thinking tokens starved the ping
    if (!info.visibleText && info.finishReason === 'MAX_TOKENS') {
      maxOutputTokens = 2048;
      ({ res, rawText } = await sendPing(maxOutputTokens, 'OMIT', includeTemp));
      if (!res.ok) {
        const latencyMs = Math.max(0, Date.now() - startedAt);
        const detail = extractGeminiErrorDetail(rawText);
        const cls = classifyGeminiFailure(res.status, detail, {
          previousHealth: safeGetHealth(cleanModel),
        });
        recordModelFailure(cleanModel, cls);
        return {
          connected: false,
          modelId: cleanModel,
          displayName: options.displayName,
          latencyMs,
          checkedAt,
          availableModelCount: options.availableModelCount,
          errorCode: res.status,
          errorMessage: formatGeminiErrorReason(res.status, detail),
        };
      }
      data = JSON.parse(rawText) as GeminiRawResponsePayload;
      info = extractGeminiPartsInfo(data);
    }

    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (!info.visibleText) {
      const diag = diagnoseEmptyGeminiResponse(data, cleanModel);
      if (!info.blockReason) {
        recordModelFailure(
          cleanModel,
          classifyGeminiFailure('EMPTY_RESPONSE', diag, {
            previousHealth: safeGetHealth(cleanModel),
          })
        );
      }
      return {
        connected: false,
        modelId: cleanModel,
        displayName: options.displayName,
        latencyMs,
        checkedAt,
        availableModelCount: options.availableModelCount,
        errorCode: info.blockReason ? 'BLOCKED' : 'EMPTY_RESPONSE',
        errorMessage: diag,
      };
    }

    recordModelSuccess(cleanModel, latencyMs, {
      inputTokens: data.usageMetadata?.promptTokenCount,
      outputTokens: data.usageMetadata?.candidatesTokenCount,
      thoughtTokens: data.usageMetadata?.thoughtsTokenCount,
    });

    return {
      connected: true,
      modelId: cleanModel,
      displayName: options.displayName,
      latencyMs,
      checkedAt,
      availableModelCount: options.availableModelCount,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (err instanceof Error && err.name === 'AbortError') {
      const cls = classifyGeminiFailure('TIMEOUT', '', {
        previousHealth: safeGetHealth(cleanModel),
      });
      recordModelFailure(cleanModel, cls);
      return {
        connected: false,
        modelId: cleanModel,
        displayName: options.displayName,
        latencyMs,
        checkedAt,
        availableModelCount: options.availableModelCount,
        errorCode: 'TIMEOUT',
        errorMessage: `Connection timed out after ${Math.round(timeoutMs / 1000)}s while contacting ${cleanModel}.`,
      };
    }
    return {
      connected: false,
      modelId: cleanModel,
      displayName: options.displayName,
      latencyMs,
      checkedAt,
      availableModelCount: options.availableModelCount,
      errorCode: 'NETWORK_ERROR',
      errorMessage: formatGeminiErrorReason(
        'NETWORK_ERROR',
        formatFetchErrorDetail(err)
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface GeminiContentEntry {
  role: 'user' | 'model';
  parts: Array<{ text: string }>;
}

/**
 * Converts chat messages to Gemini `contents` entries and guarantees the final
 * turn is strictly a `user` turn (never a trailing `model` turn, which triggers
 * HTTP 400 on Gemini 4 and `gemini-3.5-flash-lite`).
 */
export function normalizeGeminiContents(messages: AiChatMessage[]): GeminiContentEntry[] {
  const contents: GeminiContentEntry[] = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    }));

  while (contents.length > 0 && contents[contents.length - 1].role === 'model') {
    contents.pop();
  }

  if (contents.length === 0) {
    return [{ role: 'user', parts: [{ text: '' }] }];
  }
  return contents;
}

export function refreshRuntimeLineInSystemText(
  sysText: string,
  modelId: string,
  modelMode: AiModelMode
): string {
  const modeLabel = modelMode === 'auto' ? 'Auto' : 'Manual';
  const runtimeLine = `Runtime: model=${modelId}, mode=${modeLabel}`;
  if (!sysText) return sysText;
  if (/^Runtime:\s*model=.*$/m.test(sysText)) {
    return sysText.replace(/^Runtime:\s*model=.*$/m, runtimeLine);
  }
  return sysText;
}

async function invokeGeminiChat(
  profile: AiChatProfile,
  opts: AiChatRequestOptions,
  fetchImpl: FetchLike,
  isAutoAttempt: boolean,
  effectiveMode: AiModelMode = opts.config?.modelMode === 'auto' ? 'auto' : 'manual'
): Promise<{
  text: string;
  latencyMs: number;
  usage?: AiChatResponse['usage'];
}> {
  if (!profile.apiKey) {
    throw new Error(
      "No Gemini API key configured. Run 'mirrorgram ai setup' or set GEMINI_API_KEY."
    );
  }

  const taskType: AiTaskType = opts.taskType ?? 'general';
  const timeoutMs = getAttemptTimeoutMs(taskType, isAutoAttempt, opts.timeoutMs, profile.model);
  const gemini4 = isGemini4Model(profile.model);
  const controller = new AbortController();
  let callerAborted = Boolean(opts.signal?.aborted);
  const onCallerAbort = () => {
    callerAborted = true;
    controller.abort();
  };
  if (opts.signal) {
    if (opts.signal.aborted) {
      const abortErr = new Error('Request cancelled.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    opts.signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const base = profile.baseUrl.replace(/\/+$/, '');
    const baseSystemMsgs = opts.messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content.trim())
      .filter(Boolean)
      .join('\n\n');
    const contents = normalizeGeminiContents(opts.messages);
    const url = `${base}/models/${encodeURIComponent(profile.model)}:generateContent`;

    const sendRequest = async (reqOpts: {
      maxTokens?: number;
      useJsonMime: boolean;
      appendJsonReminder: boolean;
      thinkingMode: 'MINIMAL' | 'LOW' | 'OMIT';
      includeTemp: boolean;
    }) => {
      const generationConfig: Record<string, unknown> = {};
      if (reqOpts.includeTemp && !gemini4 && opts.temperature !== undefined) {
        generationConfig.temperature = opts.temperature;
      } else if (reqOpts.includeTemp && !gemini4) {
        generationConfig.temperature = 0.2;
      }
      if (reqOpts.maxTokens) generationConfig.maxOutputTokens = reqOpts.maxTokens;
      if (reqOpts.useJsonMime) generationConfig.responseMimeType = 'application/json';
      const effectiveThinkingMode =
        gemini4 && reqOpts.thinkingMode === 'MINIMAL' ? 'LOW' : reqOpts.thinkingMode;
      if (effectiveThinkingMode === 'MINIMAL') {
        generationConfig.thinkingConfig = { thinkingLevel: 'MINIMAL' };
      } else if (effectiveThinkingMode === 'LOW') {
        generationConfig.thinkingConfig = { thinkingLevel: 'LOW' };
      }

      const refreshedSys = refreshRuntimeLineInSystemText(
        baseSystemMsgs,
        profile.model,
        effectiveMode
      );
      const sysText = reqOpts.appendJsonReminder
        ? [refreshedSys, 'Respond strictly with valid JSON only (no markdown fences or commentary).']
            .filter(Boolean)
            .join('\n\n')
        : refreshedSys;

      const body: Record<string, unknown> = {
        contents: contents.length > 0 ? contents : [{ role: 'user', parts: [{ text: '' }] }],
        generationConfig,
      };
      if (sysText) {
        body.systemInstruction = { parts: [{ text: sysText }] };
      }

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
      return { res, rawText };
    };

    const wantsMinimalThinking =
      taskType === 'routing' ||
      taskType === 'stage2' ||
      taskType === 'ping' ||
      taskType === 'watch_filter' ||
      taskType === 'translate' ||
      taskType === 'filename' ||
      taskType === 'ask' ||
      taskType === 'digest' ||
      taskType === 'general';

    let currentMaxTokens = opts.maxTokens;
    let useJsonMime = Boolean(opts.jsonMode);
    let appendJsonReminder = false;
    let thinkingMode: 'MINIMAL' | 'LOW' | 'OMIT' = wantsMinimalThinking
      ? (gemini4 ? 'LOW' : 'MINIMAL')
      : 'OMIT';
    let includeTemp = !gemini4;

    let attemptCalls = 1;
    let retriedTokens = 0;
    const sumRawUsageTokens = (payload: GeminiRawResponsePayload | null | undefined): number => {
      const um = payload?.usageMetadata;
      if (!um) return 0;
      if (typeof um.totalTokenCount === 'number' && Number.isFinite(um.totalTokenCount)) {
        return Math.max(0, um.totalTokenCount);
      }
      return (
        Math.max(0, um.promptTokenCount ?? 0) +
        Math.max(0, um.candidatesTokenCount ?? 0) +
        Math.max(0, um.thoughtsTokenCount ?? 0)
      );
    };

    let { res, rawText } = await sendRequest({
      maxTokens: currentMaxTokens,
      useJsonMime,
      appendJsonReminder,
      thinkingMode,
      includeTemp,
    });

    // Retry the SAME model only when stripping an unsupported param on HTTP 400
    let jsonFallbackUsed = false;
    for (let fixAttempt = 0; fixAttempt < 3 && !res.ok && res.status === 400; fixAttempt++) {
      const detail = extractGeminiErrorDetail(rawText);
      const cls = classifyGeminiFailure(400, detail);
      if (cls.kind !== 'param_unsupported') break;

      if (cls.unsupportedParam === 'responseMimeType' && useJsonMime) {
        jsonFallbackUsed = true;
        useJsonMime = false;
        appendJsonReminder = true;
      } else if (cls.unsupportedParam === 'thinkingLevel' && thinkingMode === 'MINIMAL') {
        thinkingMode = 'LOW';
      } else if (
        (cls.unsupportedParam === 'thinkingConfig' ||
          cls.unsupportedParam === 'thinkingBudget' ||
          cls.unsupportedParam === 'thinkingLevel') &&
        thinkingMode !== 'OMIT'
      ) {
        thinkingMode = 'OMIT';
        if (taskType === 'routing') {
          currentMaxTokens = Math.max(currentMaxTokens || 0, 1024);
        }
      } else if (cls.unsupportedParam === 'temperature' && includeTemp) {
        includeTemp = false;
      } else if (cls.unsupportedParam === 'top_k' || cls.unsupportedParam === 'top_p') {
        // Already omitted; break to avoid infinite loop
        break;
      } else {
        break;
      }

      attemptCalls++;
      ({ res, rawText } = await sendRequest({
        maxTokens: currentMaxTokens,
        useJsonMime,
        appendJsonReminder,
        thinkingMode,
        includeTemp,
      }));
    }

    if (!res.ok) {
      const detail = extractGeminiErrorDetail(rawText);
      const cls = classifyGeminiFailure(res.status, detail, {
        previousHealth: safeGetHealth(profile.model),
      });
      throw new ClassifiedGeminiError(cls, parseRetryAfterMs(res.headers));
    }

    let data = JSON.parse(rawText) as GeminiRawResponsePayload;
    let info = extractGeminiPartsInfo(data);

    // Retry once with a higher output budget when thinking tokens starve visible text
    if (!info.visibleText && info.finishReason === 'MAX_TOKENS') {
      retriedTokens += sumRawUsageTokens(data);
      attemptCalls++;
      currentMaxTokens = Math.max(2048, (currentMaxTokens || 512) * 2);
      const retry = await sendRequest({
        maxTokens: currentMaxTokens,
        useJsonMime,
        appendJsonReminder,
        thinkingMode,
        includeTemp,
      });
      if (!retry.res.ok) {
        const detail = extractGeminiErrorDetail(retry.rawText);
        const cls = classifyGeminiFailure(retry.res.status, detail, {
          previousHealth: safeGetHealth(profile.model),
        });
        throw new ClassifiedGeminiError(cls, parseRetryAfterMs(retry.res.headers));
      }
      data = JSON.parse(retry.rawText) as GeminiRawResponsePayload;
      info = extractGeminiPartsInfo(data);
    }

    // If responseMimeType: 'application/json' still yielded empty visible text (and not blocked),
    // fall back once to plain-text JSON prompting.
    if (!info.visibleText && useJsonMime && !jsonFallbackUsed && !info.blockReason) {
      retriedTokens += sumRawUsageTokens(data);
      attemptCalls++;
      useJsonMime = false;
      appendJsonReminder = true;
      const fallbackMax = Math.max(2048, currentMaxTokens || 1024);
      const retry = await sendRequest({
        maxTokens: fallbackMax,
        useJsonMime,
        appendJsonReminder,
        thinkingMode: 'OMIT',
        includeTemp,
      });
      if (!retry.res.ok) {
        const detail = extractGeminiErrorDetail(retry.rawText);
        const cls = classifyGeminiFailure(retry.res.status, detail, {
          previousHealth: safeGetHealth(profile.model),
        });
        throw new ClassifiedGeminiError(cls, parseRetryAfterMs(retry.res.headers));
      }
      data = JSON.parse(retry.rawText) as GeminiRawResponsePayload;
      info = extractGeminiPartsInfo(data);
    }

    if (!info.visibleText) {
      const diag = diagnoseEmptyGeminiResponse(data, profile.model);
      if (info.blockReason) {
        throw new ClassifiedGeminiError(classifyGeminiFailure('SAFETY_BLOCK', diag));
      }
      throw new ClassifiedGeminiError(
        classifyGeminiFailure('EMPTY_RESPONSE', diag, {
          previousHealth: safeGetHealth(profile.model),
        })
      );
    }

    const latencyMs = Math.max(0, Date.now() - startedAt);
    const um = data.usageMetadata;
    const derivedStage: AiCallStage =
      opts.stage ??
      (taskType === 'routing' ? 'stage1' : taskType === 'stage2' ? 'stage2' : 'summary');
    return {
      text: info.visibleText,
      latencyMs,
      usage: um
        ? {
            inputTokens: um.promptTokenCount ?? 0,
            cachedTokens: um.cachedContentTokenCount ?? 0,
            outputTokens: um.candidatesTokenCount ?? 0,
            thoughtTokens: um.thoughtsTokenCount ?? 0,
            totalTokens:
              um.totalTokenCount ??
              (um.promptTokenCount ?? 0) +
                (um.candidatesTokenCount ?? 0) +
                (um.thoughtsTokenCount ?? 0),
            retriedTokens,
            calls: attemptCalls,
            stage: derivedStage,
          }
        : undefined,
    };
  } catch (err) {
    if (callerAborted || opts.signal?.aborted) {
      const abortErr = new Error('Request cancelled.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (err instanceof Error && err.name === 'AbortError') {
      const cls = classifyGeminiFailure('TIMEOUT', '', {
        previousHealth: safeGetHealth(profile.model),
      });
      cls.reason = `timed out (${Math.round(timeoutMs / 1000)}s)`;
      throw new ClassifiedGeminiError(cls);
    }
    if (err instanceof ClassifiedGeminiError) {
      throw err;
    }
    throw new ClassifiedGeminiError(
      classifyGeminiFailure('NETWORK_ERROR', formatFetchErrorDetail(err))
    );
  } finally {
    clearTimeout(timer);
    if (opts.signal) {
      opts.signal.removeEventListener('abort', onCallerAbort);
    }
  }
}

function formatFriendlyAiError(err: unknown): Error {
  if (err instanceof ClassifiedGeminiError) {
    return new Error(redactText(err.message));
  }
  if (err instanceof AiHttpError) {
    return new Error(redactText(err.message));
  }
  return new Error(redactText(err instanceof Error ? err.message : String(err)));
}

/**
 * Generates a Gemini chat response using ranked Auto-Select & live failover when
 * `model_mode === 'auto'` (or `autoFailover`/`autoFallback` is enabled), recording
 * model health/cooldowns and token usage automatically.
 */
export async function generateWithAutoFailover(
  opts: AiChatRequestOptions
): Promise<AiChatResponse> {
  const cfg = opts.config ?? resolveAiConfig();
  const fetchImpl = opts.fetchImpl ?? fetch;
  const taskType: AiTaskType = opts.taskType ?? 'general';
  const isAutoMode = opts.autoFailover ?? (cfg.modelMode === 'auto');
  const canFailover = isAutoMode || Boolean(opts.autoFallback);

  if (!cfg.chat.apiKey) {
    throw new Error(
      "No Gemini API key configured. Run 'mirrorgram ai setup' or set GEMINI_API_KEY."
    );
  }
  registerActiveSecretForRedaction(cfg.chat.apiKey);

  // Build candidate list
  let candidates: string[] = [];
  if (canFailover) {
    let availableModels: GeminiModelInfo[] = [];
    try {
      availableModels = await getCachedOrFetchTextModels(cfg.chat.apiKey, {
        fetchImpl,
        baseUrl: cfg.chat.baseUrl,
      });
    } catch {
      availableModels = [];
    }

    if (availableModels.length > 0) {
      const ranked = rankModelsForAuto(availableModels, taskType);
      candidates = ranked.map((m) => m.id);
    }

    if (!isAutoMode) {
      // Manual mode with explicit --auto-fallback: try pinned model FIRST, then ranked peers
      candidates = [cfg.chat.model, ...candidates.filter((id) => id !== cfg.chat.model)];
    } else if (candidates.length === 0) {
      candidates = [cfg.chat.model];
    }
  } else {
    candidates = [cfg.chat.model];
  }

  const excludedSet = new Set(
    (opts.excludedModels ?? [])
      .map((id) => String(id || '').trim().toLowerCase())
      .filter(Boolean)
  );
  if (excludedSet.size > 0 && canFailover) {
    const filtered = candidates.filter((id) => !excludedSet.has(id.toLowerCase()));
    if (filtered.length > 0) {
      candidates = filtered;
    }
  }

  const maxSwitches =
    opts.maxModelSwitches !== undefined
      ? Math.max(1, opts.maxModelSwitches)
      : Math.max(DEFAULT_MAX_MODEL_SWITCHES, candidates.length);
  const tried = new Set<string>();
  const triedLower = new Set<string>();
  const plan = candidates.slice(0, canFailover ? maxSwitches : 1);
  const failoverFrom: string[] = [];
  let lastErr: unknown;

  const tryCandidates = async (modelList: string[]): Promise<AiChatResponse | null> => {
    for (let i = 0; i < modelList.length; i++) {
      const modelId = modelList[i];
      if (tried.has(modelId) || triedLower.has(modelId.toLowerCase())) continue;
      tried.add(modelId);
      triedLower.add(modelId.toLowerCase());

      const profile: AiChatProfile = { ...cfg.chat, model: modelId };
      const effectiveMode: AiModelMode = isAutoMode ? 'auto' : 'manual';
      try {
        let res;
        try {
          res = await invokeGeminiChat(profile, opts, fetchImpl, canFailover, effectiveMode);
        } catch (innerErr) {
          const isManualShort429 =
            !canFailover &&
            innerErr instanceof ClassifiedGeminiError &&
            innerErr.classification.kind === 'rate_limit_burst' &&
            innerErr.retryAfterMs !== null &&
            innerErr.retryAfterMs <= 2_000;
          if (!isManualShort429) throw innerErr;
          if (innerErr.retryAfterMs && innerErr.retryAfterMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, innerErr.retryAfterMs!));
          }
          res = await invokeGeminiChat(profile, opts, fetchImpl, canFailover, effectiveMode);
        }
        recordModelSuccess(modelId, res.latencyMs, res.usage);
        if (isAutoMode) {
          try {
            setActiveAutoModel(modelId);
          } catch {
            // Non-fatal
          }
        }
        try {
          const nowIso = new Date().toISOString();
          const resolvedDisplayName = resolveDisplayNameForModel(modelId, {
            apiKey: cfg.chat.apiKey,
          });
          db.setAiSetting('ai.provider', 'gemini');
          db.setAiSetting('ai.last_status', 'connected');
          db.setAiSetting('ai.last_connected_at', nowIso);
          db.setAiSetting('ai.last_checked_at', nowIso);
          db.setAiSetting('ai.last_error', '');
          if (typeof res.latencyMs === 'number' && Number.isFinite(res.latencyMs)) {
            db.setAiSetting('ai.last_latency_ms', String(Math.max(0, Math.round(res.latencyMs))));
          }
          if (resolvedDisplayName) {
            db.setAiSetting('ai.model_display_name', resolvedDisplayName);
            db.setAiSetting('ai.model_display_name_for', modelId);
          }
        } catch {
          // Non-fatal in read-only or skipped-DB environments
        }
        return {
          text: res.text,
          provider: 'gemini',
          model: modelId,
          usedFallback: failoverFrom.length > 0,
          failoverFrom: failoverFrom.length > 0 ? [...failoverFrom] : undefined,
          failoverCount: failoverFrom.length,
          usage: res.usage,
        };
      } catch (err) {
        if (opts.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
          const abortErr = new Error('Request cancelled.');
          abortErr.name = 'AbortError';
          throw abortErr;
        }
        lastErr = err;
        const cls =
          err instanceof ClassifiedGeminiError
            ? err.classification
            : classifyGeminiFailure('NETWORK_ERROR', formatFetchErrorDetail(err));

        if (cls.abortAll) {
          throw formatFriendlyAiError(err);
        }

        recordModelFailure(modelId, cls);
        failoverFrom.push(modelId);

        const nextModel = modelList.slice(i + 1).find((id) => !tried.has(id));
        if (canFailover && nextModel) {
          opts.onFailover?.({
            failedModel: modelId,
            nextModel,
            reason: redactText(cls.reason),
            statusCode: cls.errorCode,
            timeoutSec:
              cls.kind === 'timeout'
                ? Math.round(getAttemptTimeoutMs(taskType, true, opts.timeoutMs, modelId) / 1000)
                : undefined,
          });
          continue;
        }
      }
    }
    return null;
  };

  const firstPass = await tryCandidates(plan);
  if (firstPass) return firstPass;

  // If in auto mode and every cached model failed, try one live cache refresh for newly available models
  if (isAutoMode && (opts.maxModelSwitches === undefined || tried.size < maxSwitches)) {
    try {
      const refreshed = await getCachedOrFetchTextModels(cfg.chat.apiKey, {
        fetchImpl,
        baseUrl: cfg.chat.baseUrl,
        forceRefresh: true,
      });
      const remainingBudget =
        opts.maxModelSwitches === undefined ? Infinity : Math.max(0, maxSwitches - tried.size);
      const freshRanked = rankModelsForAuto(refreshed, taskType)
        .map((m) => m.id)
        .filter((id) => !tried.has(id) && !triedLower.has(id.toLowerCase()) && !excludedSet.has(id.toLowerCase()))
        .slice(0, remainingBudget);
      if (freshRanked.length > 0) {
        opts.onFailover?.({
          failedModel: failoverFrom[failoverFrom.length - 1] || cfg.chat.model,
          nextModel: freshRanked[0],
          reason: 'refreshing model list',
        });
        const secondPass = await tryCandidates(freshRanked);
        if (secondPass) return secondPass;
      }
    } catch {
      // Fall through to reporting last error below
    }
  }

  if (canFailover && failoverFrom.length > 1) {
    const baseMsg = formatFriendlyAiError(lastErr).message;
    throw new Error(
      redactText(
        `All ${failoverFrom.length} tried Gemini model(s) failed (${failoverFrom.join(' → ')}). Last error: ${baseMsg}`
      )
    );
  }
  throw formatFriendlyAiError(lastErr);
}

export async function callAiChat(opts: AiChatRequestOptions): Promise<AiChatResponse> {
  return generateWithAutoFailover(opts);
}

export async function testAiConnection(
  config: ResolvedAiConfig,
  fetchImpl: FetchLike = fetch
): Promise<{ ok: boolean; provider: AiProviderName; model: string; latencyMs: number | null }> {
  const status = await verifyGeminiConnection(config.chat.apiKey, config.chat.model, {
    fetchImpl,
    baseUrl: config.chat.baseUrl,
  });
  if (!status.connected) {
    throw new Error(status.errorMessage || 'Gemini connection failed.');
  }
  return {
    ok: true,
    provider: 'gemini',
    model: status.modelId,
    latencyMs: status.latencyMs,
  };
}

function guessAudioMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.mp3':
      return 'audio/mp3';
    case '.wav':
      return 'audio/wav';
    case '.m4a':
    case '.aac':
      return 'audio/aac';
    case '.flac':
      return 'audio/flac';
    case '.mp4':
      return 'video/mp4';
    case '.webm':
      return 'audio/webm';
    case '.ogg':
    case '.oga':
    case '.opus':
    default:
      return 'audio/ogg';
  }
}

/**
 * Transcribes an audio/voice file using Gemini's multimodal `generateContent` API
 * with the same saved Gemini API key (enforcing a safe inline size cap).
 */
export async function transcribeAudioFile(params: {
  filePath: string;
  mimeType?: string;
  language?: string;
  responseFormat?: 'text' | 'srt' | 'json' | 'verbose_json';
  config?: ResolvedAiConfig;
  fetchImpl?: FetchLike;
  maxUploadBytes?: number;
  onFailover?: (event: AiFailoverEvent) => void;
}): Promise<{
  text: string;
  srt?: string;
  language?: string | null;
  durationSec?: number | null;
  model: string;
  provider: SttProviderName;
  failoverFrom?: string;
}> {
  const cfg = params.config ?? resolveAiConfig();
  const fetchImpl = params.fetchImpl ?? fetch;
  const maxBytes = params.maxUploadBytes ?? DEFAULT_MAX_STT_UPLOAD_BYTES;

  if (!cfg.chat.apiKey) {
    throw new Error(
      "No Gemini API key configured. Run 'mirrorgram ai setup' or set GEMINI_API_KEY."
    );
  }
  registerActiveSecretForRedaction(cfg.chat.apiKey);

  if (!fs.existsSync(params.filePath)) {
    throw new Error(`Audio file does not exist: ${params.filePath}`);
  }
  const st = fs.statSync(params.filePath);
  if (st.size > maxBytes) {
    const sizeMb = (st.size / (1024 * 1024)).toFixed(2);
    const limitMb = (maxBytes / (1024 * 1024)).toFixed(0);
    throw new Error(
      `Audio file (${sizeMb} MB) exceeds Gemini's ${limitMb} MB inline audio limit. Compress or split the audio file before transcribing.`
    );
  }

  const audioBase64 = fs.readFileSync(params.filePath).toString('base64');
  const mime = params.mimeType || guessAudioMimeType(params.filePath);
  const wantSrt = params.responseFormat === 'srt';
  const langHint = params.language
    ? ` The primary spoken language is likely "${params.language}".`
    : '';
  const prompt = wantSrt
    ? `Transcribe this audio verbatim into valid SubRip (.srt) subtitle format with accurate timestamps.${langHint} Return ONLY the SRT content without markdown fences or commentary.`
    : `Transcribe this audio verbatim with accurate punctuation.${langHint} Return ONLY the spoken transcript without commentary.`;

  const isAuto = cfg.modelMode === 'auto';
  const timeoutMs = getAttemptTimeoutMs('transcribe', isAuto);
  const base = cfg.chat.baseUrl.replace(/\/+$/, '');

  let candidateModels: string[] = [cfg.chat.model];
  if (isAuto) {
    try {
      const models = await getCachedOrFetchTextModels(cfg.chat.apiKey, {
        baseUrl: cfg.chat.baseUrl,
        fetchImpl,
      });
      const ranked = rankModelsForAuto(models, 'transcribe');
      if (ranked.length > 0) {
        candidateModels = ranked.map((m) => m.id);
      }
    } catch {
      // Fall back to configured model
    }
  }

  const maxSwitches = isAuto ? DEFAULT_MAX_MODEL_SWITCHES : 0;
  let lastError: ClassifiedGeminiError | null = null;
  let firstFailedModel: string | undefined;

  for (let i = 0; i < candidateModels.length && i <= maxSwitches; i++) {
    const modelId = candidateModels[i];
    const gemini4 = isGemini4Model(modelId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();
    const url = `${base}/models/${encodeURIComponent(modelId)}:generateContent`;

    try {
      let includeTemp = !gemini4;
      let thinkingMode: 'MINIMAL' | 'LOW' | 'OMIT' = gemini4 ? 'LOW' : 'MINIMAL';

      const sendOnce = async () => {
        const generationConfig: Record<string, unknown> = {};
        if (includeTemp && !gemini4) generationConfig.temperature = 0;
        const effectiveThinking = gemini4 && thinkingMode === 'MINIMAL' ? 'LOW' : thinkingMode;
        if (effectiveThinking === 'MINIMAL') {
          generationConfig.thinkingConfig = { thinkingLevel: 'MINIMAL' };
        } else if (effectiveThinking === 'LOW') {
          generationConfig.thinkingConfig = { thinkingLevel: 'LOW' };
        }
        const res = await fetchImpl(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': cfg.chat.apiKey,
          },
          body: JSON.stringify({
            contents: [
              {
                role: 'user',
                parts: [
                  { text: prompt },
                  {
                    inline_data: {
                      mime_type: mime,
                      data: audioBase64,
                    },
                  },
                ],
              },
            ],
            generationConfig,
          }),
          signal: controller.signal,
        });
        const rawText = await res.text();
        return { res, rawText };
      };

      let { res, rawText } = await sendOnce();
      for (let fix = 0; fix < 2 && !res.ok && res.status === 400; fix++) {
        const detail = extractGeminiErrorDetail(rawText);
        const cls = classifyGeminiFailure(400, detail);
        if (cls.kind !== 'param_unsupported') break;
        if (cls.unsupportedParam === 'thinkingLevel' && thinkingMode === 'MINIMAL') {
          thinkingMode = 'LOW';
        } else if (
          (cls.unsupportedParam === 'thinkingConfig' ||
            cls.unsupportedParam === 'thinkingBudget' ||
            cls.unsupportedParam === 'thinkingLevel') &&
          thinkingMode !== 'OMIT'
        ) {
          thinkingMode = 'OMIT';
        } else if (cls.unsupportedParam === 'temperature' && includeTemp) {
          includeTemp = false;
        } else {
          break;
        }
        ({ res, rawText } = await sendOnce());
      }

      if (!res.ok) {
        const detail = extractGeminiErrorDetail(rawText);
        const cls = classifyGeminiFailure(res.status, detail, {
          previousHealth: safeGetHealth(modelId),
        });
        recordModelFailure(modelId, cls);
        throw new ClassifiedGeminiError(cls, parseRetryAfterMs(res.headers));
      }

      const data = JSON.parse(rawText) as GeminiRawResponsePayload;
      const info = extractGeminiPartsInfo(data);
      const transcript = info.visibleText
        .replace(/^```(?:srt|text)?\s*|\s*```$/gi, '')
        .trim();

      if (!transcript) {
        throw new Error(diagnoseEmptyGeminiResponse(data, modelId));
      }

      const latencyMs = Math.max(0, Date.now() - startedAt);
      recordModelSuccess(modelId, latencyMs, {
        inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
        thoughtTokens: data.usageMetadata?.thoughtsTokenCount ?? 0,
      });
      if (isAuto) {
        setActiveAutoModel(modelId);
      }

      return {
        text: transcript,
        ...(wantSrt ? { srt: transcript } : {}),
        language: params.language || null,
        durationSec: null,
        model: modelId,
        provider: 'gemini',
        ...(firstFailedModel ? { failoverFrom: firstFailedModel } : {}),
      };
    } catch (err) {
      let classified: ClassifiedGeminiError;
      if (err instanceof ClassifiedGeminiError) {
        classified = err;
      } else if (err instanceof Error && err.name === 'AbortError') {
        const cls = classifyGeminiFailure('TIMEOUT', `Timed out after ${Math.round(timeoutMs / 1000)}s`, {
          previousHealth: safeGetHealth(modelId),
        });
        recordModelFailure(modelId, cls);
        classified = new ClassifiedGeminiError(cls);
      } else {
        const rawMsg = formatFetchErrorDetail(err);
        const cls = classifyGeminiFailure('NETWORK_ERROR', rawMsg, {
          previousHealth: safeGetHealth(modelId),
        });
        classified = new ClassifiedGeminiError(cls);
      }

      lastError = classified;
      if (!isAuto || classified.classification.abortAll || i >= candidateModels.length - 1 || i >= maxSwitches) {
        throw formatFriendlyAiError(classified);
      }

      if (!firstFailedModel) firstFailedModel = modelId;
      const nextModel = candidateModels[i + 1];
      params.onFailover?.({
        failedModel: modelId,
        nextModel,
        reason: classified.classification.reason,
        statusCode: classified.classification.errorCode,
        timeoutSec: classified.classification.kind === 'timeout' ? Math.round(timeoutMs / 1000) : undefined,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  throw formatFriendlyAiError(lastError || new Error('Gemini audio transcription failed.'));
}

/**
 * Evaluates a watch post against natural-language criteria via Gemini.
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
      taskType: 'watch_filter',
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
    taskType: 'translate',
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
      taskType: 'filename',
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
