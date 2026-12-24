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
export const DEFAULT_AI_TIMEOUT_MS = 45_000;
export const DEFAULT_GEMINI_PROBE_TIMEOUT_MS = 15_000;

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

  const baseUrl = (options.baseUrl || '').trim() || GEMINI_API_BASE_URL;
  const model = (modelPick.value || DEFAULT_GEMINI_MODEL).replace(/^models\//, '');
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
    sources: {
      provider: 'gemini',
      apiKey: keyPick.source,
      model: modelPick.source,
    },
  };
}

export function saveGeminiVerificationStatus(
  status: GeminiConnectionStatus,
  extra?: { displayName?: string; availableModelCount?: number }
): void {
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
  const displayName = extra?.displayName ?? status.displayName;
  if (displayName) {
    db.setAiSetting('ai.model_display_name', displayName);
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
  const displayName = safeRead('ai.model_display_name') || resolved.chat.model;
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
  /\bimagen\b|-image\b|image-gen|image-preview|nano-banana|image generation|generate images|image editing|\bveo\b|\blyria\b|video generation|music generation|-tts\b|\btts\b|native-audio|\blive\b|\bbidi\b|text-to-speech|speech synthesis|audio output|live api|\bembedding\b|\bembeddings\b|\bembed\b|\baqa\b|attributed question answering|text embeddings|\bagent\b|deep-research|\bresearch\b|computer-use|browser-use|\brobotics\b|autonomous agent|computer use|deep research/i;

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

function isThinkingConfigError(detail: string): boolean {
  return /thinking(?:_?config|_?budget|_?level)?|unknown name\s*["']?thinking/i.test(detail);
}

function isJsonMimeConfigError(detail: string): boolean {
  if (/api[_ ]?key|not valid|expired/i.test(detail)) return false;
  return /response_?mime_?type|application\/json|json mode|mime.?type|structured output|unsupported/i.test(
    detail
  );
}

/**
 * Performs a lightweight `generateContent` ping against the selected Gemini model
 * and returns structured connection status and round-trip latency.
 * Uses minimal thinking budget when accepted (automatically retries without `thinkingConfig`
 * if rejected with HTTP 400) and retries once with a larger output budget on `MAX_TOKENS`.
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
  const timeoutMs = options.timeoutMs ?? DEFAULT_GEMINI_PROBE_TIMEOUT_MS;
  const base = (options.baseUrl || GEMINI_API_BASE_URL).replace(/\/+$/, '');
  const url = `${base}/models/${encodeURIComponent(cleanModel)}:generateContent`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  const sendPing = async (maxOutputTokens: number, includeThinkingZero: boolean) => {
    const generationConfig: Record<string, unknown> = {
      temperature: 0,
      maxOutputTokens,
    };
    if (includeThinkingZero) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': cleanKey,
      },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Reply with OK' }] }],
        generationConfig,
      }),
      signal: controller.signal,
    });
    const rawText = await res.text();
    return { res, rawText };
  };

  try {
    let maxOutputTokens = 256;
    let includeThinkingZero = true;
    let { res, rawText } = await sendPing(maxOutputTokens, includeThinkingZero);

    if (!res.ok && res.status === 400 && includeThinkingZero) {
      const detail = extractGeminiErrorDetail(rawText);
      if (isThinkingConfigError(detail)) {
        includeThinkingZero = false;
        ({ res, rawText } = await sendPing(maxOutputTokens, includeThinkingZero));
      }
    }

    if (!res.ok) {
      const latencyMs = Math.max(0, Date.now() - startedAt);
      const detail = extractGeminiErrorDetail(rawText);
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
      ({ res, rawText } = await sendPing(maxOutputTokens, false));
      if (!res.ok) {
        const latencyMs = Math.max(0, Date.now() - startedAt);
        const detail = extractGeminiErrorDetail(rawText);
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
      return {
        connected: false,
        modelId: cleanModel,
        displayName: options.displayName,
        latencyMs,
        checkedAt,
        availableModelCount: options.availableModelCount,
        errorCode: info.blockReason ? 'BLOCKED' : 'EMPTY_RESPONSE',
        errorMessage: diagnoseEmptyGeminiResponse(data, cleanModel),
      };
    }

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
      return {
        connected: false,
        modelId: cleanModel,
        displayName: options.displayName,
        latencyMs,
        checkedAt,
        availableModelCount: options.availableModelCount,
        errorCode: 'TIMEOUT',
        errorMessage: formatGeminiErrorReason('TIMEOUT'),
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
        err instanceof Error ? err.message : String(err)
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function invokeGeminiChat(
  profile: AiChatProfile,
  opts: AiChatRequestOptions,
  fetchImpl: FetchLike
): Promise<{
  text: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
}> {
  if (!profile.apiKey) {
    throw new Error(
      "No Gemini API key configured. Run 'mirrorgram ai setup' or set GEMINI_API_KEY."
    );
  }

  const controller = new AbortController();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const base = profile.baseUrl.replace(/\/+$/, '');
    const baseSystemMsgs = opts.messages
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
    const url = `${base}/models/${encodeURIComponent(profile.model)}:generateContent`;

    const sendRequest = async (reqOpts: {
      maxTokens?: number;
      useJsonMime: boolean;
      appendJsonReminder: boolean;
    }) => {
      const generationConfig: Record<string, unknown> = {
        temperature: opts.temperature ?? 0.2,
      };
      if (reqOpts.maxTokens) generationConfig.maxOutputTokens = reqOpts.maxTokens;
      if (reqOpts.useJsonMime) generationConfig.responseMimeType = 'application/json';

      const sysText = reqOpts.appendJsonReminder
        ? [baseSystemMsgs, 'Respond strictly with valid JSON only (no markdown fences or commentary).']
            .filter(Boolean)
            .join('\n\n')
        : baseSystemMsgs;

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

    let currentMaxTokens = opts.maxTokens;
    let useJsonMime = Boolean(opts.jsonMode);
    let appendJsonReminder = false;

    let { res, rawText } = await sendRequest({
      maxTokens: currentMaxTokens,
      useJsonMime,
      appendJsonReminder,
    });

    // If model rejects responseMimeType: 'application/json' with HTTP 400, fall back once
    let jsonFallbackUsed = false;
    if (!res.ok && res.status === 400 && useJsonMime) {
      const detail = extractGeminiErrorDetail(rawText);
      if (isJsonMimeConfigError(detail)) {
        jsonFallbackUsed = true;
        useJsonMime = false;
        appendJsonReminder = true;
        ({ res, rawText } = await sendRequest({
          maxTokens: currentMaxTokens,
          useJsonMime,
          appendJsonReminder,
        }));
      }
    }

    if (!res.ok) {
      const detail = extractGeminiErrorDetail(rawText);
      throw new AiHttpError(
        formatGeminiErrorReason(res.status, detail),
        res.status,
        parseRetryAfterMs(res.headers)
      );
    }

    let data = JSON.parse(rawText) as GeminiRawResponsePayload;
    let info = extractGeminiPartsInfo(data);

    // Retry once with a higher output budget when thinking tokens starve visible text
    if (!info.visibleText && info.finishReason === 'MAX_TOKENS') {
      currentMaxTokens = Math.max(2048, (currentMaxTokens || 512) * 2);
      const retry = await sendRequest({
        maxTokens: currentMaxTokens,
        useJsonMime,
        appendJsonReminder,
      });
      if (!retry.res.ok) {
        const detail = extractGeminiErrorDetail(retry.rawText);
        throw new AiHttpError(
          formatGeminiErrorReason(retry.res.status, detail),
          retry.res.status,
          parseRetryAfterMs(retry.res.headers)
        );
      }
      data = JSON.parse(retry.rawText) as GeminiRawResponsePayload;
      info = extractGeminiPartsInfo(data);
    }

    // If responseMimeType: 'application/json' still yielded empty visible text (and not blocked),
    // fall back once to plain-text JSON prompting.
    if (!info.visibleText && useJsonMime && !jsonFallbackUsed && !info.blockReason) {
      useJsonMime = false;
      appendJsonReminder = true;
      const fallbackMax = Math.max(2048, currentMaxTokens || 1024);
      const retry = await sendRequest({
        maxTokens: fallbackMax,
        useJsonMime,
        appendJsonReminder,
      });
      if (!retry.res.ok) {
        const detail = extractGeminiErrorDetail(retry.rawText);
        throw new AiHttpError(
          formatGeminiErrorReason(retry.res.status, detail),
          retry.res.status,
          parseRetryAfterMs(retry.res.headers)
        );
      }
      data = JSON.parse(retry.rawText) as GeminiRawResponsePayload;
      info = extractGeminiPartsInfo(data);
    }

    if (!info.visibleText) {
      throw new Error(diagnoseEmptyGeminiResponse(data, profile.model));
    }

    return {
      text: info.visibleText,
      usage: data.usageMetadata
        ? {
            inputTokens: data.usageMetadata.promptTokenCount,
            outputTokens: data.usageMetadata.candidatesTokenCount,
            totalTokens: data.usageMetadata.totalTokenCount,
          }
        : undefined,
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error(`Gemini request timed out after ${Math.round(timeoutMs / 1000)}s.`);
    }
    if (err instanceof AiHttpError) {
      throw err;
    }
    throw new Error(redactText(err instanceof Error ? err.message : String(err)));
  } finally {
    clearTimeout(timer);
  }
}

function formatFriendlyAiError(err: unknown): Error {
  if (err instanceof AiHttpError) {
    return new Error(redactText(err.message));
  }
  return new Error(redactText(err instanceof Error ? err.message : String(err)));
}

export async function callAiChat(opts: AiChatRequestOptions): Promise<AiChatResponse> {
  const cfg = opts.config ?? resolveAiConfig();
  const fetchImpl = opts.fetchImpl ?? fetch;

  const maxAttempts = 3;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await invokeGeminiChat(cfg.chat, opts, fetchImpl);
      return {
        text: res.text,
        provider: 'gemini',
        model: cfg.chat.model,
        usedFallback: false,
        usage: res.usage,
      };
    } catch (err) {
      lastErr = err;
      const retryable = err instanceof AiHttpError && isRetryableStatus(err.status);
      if (!retryable || attempt >= maxAttempts) {
        throw formatFriendlyAiError(err);
      }
      const backoff =
        (err instanceof AiHttpError && err.retryAfterMs) ||
        Math.min(4_000, 350 * 2 ** (attempt - 1));
      await sleepMs(backoff);
    }
  }
  throw formatFriendlyAiError(lastErr);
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

  if (!cfg.chat.apiKey) {
    throw new Error(
      "No Gemini API key configured. Run 'mirrorgram ai setup' or set GEMINI_API_KEY."
    );
  }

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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90_000);

  try {
    const base = cfg.chat.baseUrl.replace(/\/+$/, '');
    const url = `${base}/models/${encodeURIComponent(cfg.chat.model)}:generateContent`;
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
        generationConfig: {
          temperature: 0,
        },
      }),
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

    const data = JSON.parse(rawText) as GeminiRawResponsePayload;
    const info = extractGeminiPartsInfo(data);
    const transcript = info.visibleText
      .replace(/^```(?:srt|text)?\s*|\s*```$/gi, '')
      .trim();

    if (!transcript) {
      throw new Error(diagnoseEmptyGeminiResponse(data, cfg.chat.model));
    }

    return {
      text: transcript,
      ...(wantSrt ? { srt: transcript } : {}),
      language: params.language || null,
      durationSec: null,
      model: cfg.chat.model,
      provider: 'gemini',
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      throw new Error('Gemini audio transcription timed out.');
    }
    throw formatFriendlyAiError(err);
  } finally {
    clearTimeout(timer);
  }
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
