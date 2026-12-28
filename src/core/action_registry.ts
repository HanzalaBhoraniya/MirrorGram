import packageJson from '../../package.json' with { type: 'json' };
import { Api, type TelegramClient } from 'telegram';
import { readRecentLogs, redactText } from '../../server/paths.ts';
import { accountDisplayName, findWorkingAccountForChannel } from '../../server/telegramClient.ts';
import { parseStructuredLogLine } from '../commands/audit/logs.ts';
import { runDownloadWithOptions } from '../commands/download/run.ts';
import { getCachedGeminiStatus, resolveAiConfig } from './ai_client.ts';
import type { SessionMemory, SessionRecallParams } from './agent_session.ts';
import { APP_CONTROLS, formatAppControlSlashCommand } from './app_controls.ts';
import { db } from './db.ts';
import {
  buildDownloadPreflight,
  compactVideoSummary,
  extractVideoDurationSec,
  inspectFolderAccess,
  measureMessageMedia,
  normalizeRangeEndpoints,
  parseMessageEndpoint,
  type DownloadPreflightResult,
  type PreflightItem,
} from './download_preflight.ts';
import { extractFilterableFromTelegramMessage } from './filters.ts';
import type { GlobalCliOptions } from './output.ts';
import { resolveChannelTarget } from './resolver.ts';
import { ensureSafeOutputDir, inspectSafeFolder } from './safe_paths.ts';
import {
  archivePeersInAccount,
  auditDialogsInAccount,
  deleteMessagesInPeer,
  editMessageInPeer,
  findCourseBoundaryInPeer,
  forwardMessagesBetweenPeers,
  joinChatOrInvite,
  leaveChatPeer,
  listMembersInPeer,
  mutePeersInAccount,
  pinMessageInPeer,
  reactToMessageInPeer,
  readMessagesInPeer,
  resolvePeerRecord,
  scanMessageRangeInPeer,
  searchMessagesInPeer,
  sendMessageToPeer,
  setDialogUnreadFlag,
  setPeersFolderId,
} from './tg_primitives.ts';
import { runSelfUpdate } from './updater.ts';

export const ACTION_DOMAINS = [
  'channel',
  'chat',
  'msg',
  'backup',
  'download',
  'catalog',
  'rebrand',
  'export',
  'watch',
  'audit',
  'update',
  'inbox',
  'launch',
  'ai',
  'clean',
  'broadcast',
  'away',
  'schedule',
  'note',
  'group',
  'fs',
  'app',
] as const;

export type ActionDomain = (typeof ACTION_DOMAINS)[number];
export type RiskTier = 'read' | 'confirm' | 'destructive';
export type ActionStatus = 'core';

export interface ParamPropertySchema {
  type: 'string' | 'number' | 'boolean' | 'array';
  description: string;
  items?: { type: 'string' | 'number' };
  enum?: readonly string[];
  default?: string | number | boolean;
  minimum?: number;
  maximum?: number;
}

export interface OutputFieldSchema {
  type: 'string' | 'number' | 'boolean' | 'string[]' | 'number[]';
  description: string;
}

export interface ParamsJsonSchema {
  type: 'object';
  properties: Record<string, ParamPropertySchema>;
  required?: readonly string[];
  additionalProperties: false;
}

export type ValidationResult =
  | { ok: true; params: Record<string, unknown> }
  | { ok: false; error: string };

export interface ActionRunContext {
  globalOpts: GlobalCliOptions;
  dryRun: boolean;
  signal?: AbortSignal;
  pool: Map<string, TelegramClient>;
  onPreflightCaptured?: (preflight: DownloadPreflightResult) => void;
  onLog?: (level: 'info' | 'success' | 'warn' | 'error', message: string) => void;
  sessionMemory?: SessionMemory;
}

export interface AgentActionDef {
  name: string;
  domain: ActionDomain;
  riskTier: RiskTier;
  status: ActionStatus;
  summary: string;
  paramsSchema: ParamsJsonSchema;
  outputsSchema?: Record<string, OutputFieldSchema>;
  validate: (rawParams: unknown) => ValidationResult;
  buildCommand: (params: Record<string, unknown>) => string;
  run: (params: Record<string, unknown>, ctx: ActionRunContext) => Promise<unknown>;
}

export const STEP_REF_RE = /^\$step([1-9]\d*)\.([a-zA-Z_][a-zA-Z0-9_]*)$/;

export function parseStepReference(
  value: unknown
): { stepIndex: number; outputKey: string; raw: string } | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = STEP_REF_RE.exec(trimmed);
  if (!match) return null;
  return {
    stepIndex: Number(match[1]),
    outputKey: match[2],
    raw: trimmed,
  };
}

export const UNIVERSAL_READ_ONLY_ACTIONS: readonly string[] = [
  'channel.list',
  'chat.resolve',
  'account.list',
  'fs.inspect_folder',
];

export const HANDOFF_TOPICS: Readonly<
  Record<string, { command: string; reason: string }>
> = {
  'auth.login': {
    command: 'mirrorgram auth login',
    reason: 'Credentials (phone, OTP/2FA codes, api_hash, vault password, and API keys) are entered locally and never sent to Gemini.',
  },
  'auth.vault': {
    command: 'mirrorgram auth vault --status',
    reason: 'Vault encryption keys and credentials are managed strictly locally.',
  },
  'auth.logout': {
    command: 'mirrorgram auth logout',
    reason: 'Account sign-out and session removal must be performed directly in the terminal.',
  },
  'ai.setup': {
    command: 'mirrorgram ai setup',
    reason: 'Your Gemini API key is masked and stored locally — never pasted into AI chat.',
  },
  credentials: {
    command: 'mirrorgram auth login',
    reason: 'Sensitive credentials (api_hash, StringSession, OTP, 2FA, AIza keys) are never sent to Gemini.',
  },
};

export interface DomainSummaryInfo {
  domain: ActionDomain;
  summary: string;
  status: ActionStatus;
}

export const DOMAIN_SUMMARIES: readonly DomainSummaryInfo[] = [
  { domain: 'channel', summary: 'Saved tele_manager.db channels (list/import/create/perms/repair; does NOT update MirrorGram CLI) & accounts(account.list); unimported dialogs=>chat.audit_dialogs', status: 'core' },
  { domain: 'chat', summary: 'Audit noisy/inactive joined dialogs(chat.audit_dialogs), archive/folder/leave, resolve, members, unread, join', status: 'core' },
  { domain: 'msg', summary: 'Search, read, scan_range, send, forward, edit, pin, react, delete msgs', status: 'core' },
  { domain: 'backup', summary: 'Relay/forward backups(--relay-only), topics, sync, audit', status: 'core' },
  { domain: 'download', summary: 'Search videos, preflight range/disk, download media', status: 'core' },
  { domain: 'catalog', summary: 'A4 PDF photo books/catalogs & list channels', status: 'core' },
  { domain: 'rebrand', summary: 'Caption swaps/footer/cover mode & preview', status: 'core' },
  { domain: 'export', summary: 'Export history (JSON/NDJSON/MD/HTML)', status: 'core' },
  { domain: 'watch', summary: 'Live mirroring daemon', status: 'core' },
  { domain: 'audit', summary: 'DB verify, logs, doctor diagnostics', status: 'core' },
  { domain: 'update', summary: 'Check/apply MirrorGram CLI updates', status: 'core' },
  { domain: 'inbox', summary: 'Unread DMs/chats, mark_read, mute/unmute dialogs', status: 'core' },
  { domain: 'launch', summary: 'Group rules/slowmode/perms/mod-bot preflight', status: 'core' },
  { domain: 'ai', summary: 'Gemini status, index, ask, digest, transcribe', status: 'core' },
  { domain: 'clean', summary: 'Delete or count/preview own msgs, service & deleted DMs. Does NOT find, mute, archive, or leave channels.', status: 'core' },
  { domain: 'broadcast', summary: 'Paced DM campaigns (dry-run first)', status: 'core' },
  { domain: 'away', summary: 'DM auto-responder', status: 'core' },
  { domain: 'schedule', summary: 'List/add/remove scheduled msgs', status: 'core' },
  { domain: 'note', summary: 'Save note/file to Saved Messages', status: 'core' },
  { domain: 'group', summary: 'Broadcast contact groups CRUD', status: 'core' },
  { domain: 'fs', summary: 'Folder roots/subfolders/free space & create output dirs (NO reading/deleting files)', status: 'core' },
  { domain: 'app', summary: 'UI controls (in [APP CONTROLS]) & session.recall', status: 'core' },
];

const SHELL_META_RE = /[;&|`$<>]|\$\(|[\r\n\0]/;
const SAFE_RANGE_RE = /^\d+\s*-\s*\d+$/;
const SAFE_MSG_ENDPOINT_RE = /^(?:#?\d+|https?:\/\/(?:t\.me|telegram\.me)\/\S+)$/i;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)?$/;
const SAFE_DURATION_RE = /^\+?\d+\s*[smhdw]$/i;
const SAFE_HUMAN_SIZE_RE = /^\d+(?:\.\d+)?\s*(?:b|k|kb|kib|m|mb|mib|g|gb|gib|t|tb|tib)?$/i;
const SAFE_LIST_RE = /^[A-Za-z0-9_.@+,:\s-]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Safely quotes a CLI argument for display in `equivalent_command` strings.
 * Strips CR/LF/NUL to avoid multi-line injection in displayed command previews.
 */
export function quoteCliArg(value: string): string {
  const clean = String(value).replace(/[\r\n\0]/g, ' ');
  if (/^[A-Za-z0-9_./:@=+-]+$/.test(clean)) {
    return clean;
  }
  // Keep Windows path backslashes (e.g. C:\Users\...) intact in display strings;
  // only escape embedded quotes/expansion characters and a trailing backslash before ".
  const escaped =
    process.platform === 'win32'
      ? clean.replace(/(["`])/g, '\\$1').replace(/\\$/, '\\\\')
      : clean.replace(/(["`$])/g, '\\$1').replace(/\\$/, '\\\\');
  return `"${escaped}"`;
}

const ANGLE_PLACEHOLDER_RE = /^<[^<>]+>$/;
const PLACEHOLDER_TOKENS = new Set<string>([
  'tbd',
  'todo',
  'none',
  'null',
  'undefined',
  'n/a',
  'na',
  'channel_id',
  'chat_id',
  'peer_id',
  'user_id',
  'msg_id',
  'message_id',
  'unknown',
  'placeholder',
  'your_channel',
  'your_chat',
  'default',
]);

const TARGET_FIELD_NAMES = new Set<string>([
  'channel',
  'peer',
  'source',
  'dest',
  'target',
  'chat',
  'from',
  'to',
  'query',
]);

const TELEGRAM_HANDLE_RE = /^@[A-Za-z0-9_]{3,64}$/;
const TELEGRAM_URL_RE = /^https?:\/\/(?:t\.me|telegram\.me)\/[A-Za-z0-9_+][A-Za-z0-9_+/?=&%-]*$/i;
const TELEGRAM_NUMERIC_ID_RE = /^(?:-100\d+|\d+|-\d+)$/;
const BARE_PUNCTUATION_ONLY_RE = /^[\s\-_./:@#]+$/;

/**
 * Returns true when a value is empty, whitespace-only, null/undefined, or a common LLM placeholder.
 */
export function isPlaceholderValue(
  value: unknown,
  options: { allowDefault?: boolean } = {}
): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (ANGLE_PLACEHOLDER_RE.test(trimmed)) return true;
  const lower = trimmed.toLowerCase();
  if (lower === 'default' && options.allowDefault) return false;
  return PLACEHOLDER_TOKENS.has(lower);
}

/**
 * Validates that a value is a non-empty, non-placeholder string.
 */
export function assertNonEmptyString(
  value: unknown,
  fieldName: string,
  options: { allowDefault?: boolean } = {}
): { ok: true; value: string } | { ok: false; error: string } {
  if (value === undefined || value === null) {
    return { ok: false, error: `Missing required string argument "${fieldName}".` };
  }
  if (typeof value !== 'string') {
    return { ok: false, error: `Argument "${fieldName}" must be a non-empty string.` };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return { ok: false, error: `Required argument "${fieldName}" cannot be empty or whitespace.` };
  }
  if (isPlaceholderValue(trimmed, options)) {
    return {
      ok: false,
      error: `Argument "${fieldName}" cannot be a placeholder value ("${trimmed}").`,
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates basic shape for Telegram peer/channel/ID/target strings.
 * Accepts numeric IDs (-100.../digits), @handles, "me", valid t.me URLs, or trimmed non-empty titles.
 */
export function isValidTelegramTarget(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || isPlaceholderValue(trimmed)) return false;
  if (trimmed.toLowerCase() === 'me') return true;
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://') || /(?:^|\/)(?:t\.me|telegram\.me)\//i.test(trimmed)) {
    const normalized = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    return TELEGRAM_URL_RE.test(normalized);
  }
  if (trimmed.startsWith('@')) {
    return TELEGRAM_HANDLE_RE.test(trimmed);
  }
  if (/^-?\d+$/.test(trimmed)) {
    return TELEGRAM_NUMERIC_ID_RE.test(trimmed) && !/^-?0+$/.test(trimmed);
  }
  if (BARE_PUNCTUATION_ONLY_RE.test(trimmed)) return false;
  return trimmed.length >= 1;
}

function rejectUnknownKeys(
  raw: Record<string, unknown>,
  allowedKeys: readonly string[]
): string | null {
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      return `Unknown argument "${key}". Allowed arguments: ${allowedKeys.length > 0 ? allowedKeys.join(', ') : '(none)'}.`;
    }
  }
  return null;
}

function hasControlOrShellMeta(val: string): boolean {
  return SHELL_META_RE.test(val);
}

function validateSafeString(
  raw: Record<string, unknown>,
  key: string,
  opts: {
    required?: boolean;
    allowShellMeta?: boolean;
    allowDefault?: boolean;
    isTarget?: boolean;
    maxLen?: number;
    pattern?: RegExp;
    patternHint?: string;
    enumValues?: readonly string[];
  } = {}
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  const v = raw[key];
  if (v === undefined || v === null) {
    if (opts.required) {
      return { ok: false, error: `Missing required string argument "${key}".` };
    }
    return { ok: true, value: undefined };
  }
  if (typeof v !== 'string') {
    return { ok: false, error: `Argument "${key}" must be a string.` };
  }
  const trimmed = v.trim();
  if (!trimmed) {
    if (opts.required) {
      return { ok: false, error: `Required argument "${key}" cannot be empty.` };
    }
    return { ok: true, value: undefined };
  }
  if (opts.required) {
    const check = assertNonEmptyString(trimmed, key, { allowDefault: opts.allowDefault });
    if (!check.ok) return check;
  } else if (isPlaceholderValue(trimmed, { allowDefault: opts.allowDefault }) && opts.isTarget) {
    return {
      ok: false,
      error: `Argument "${key}" cannot be a placeholder value ("${trimmed}").`,
    };
  }
  const maxLen = opts.maxLen ?? 300;
  if (trimmed.length > maxLen) {
    return { ok: false, error: `Argument "${key}" exceeds maximum length (${maxLen}).` };
  }
  if (/[\r\n\0]/.test(trimmed)) {
    return { ok: false, error: `Argument "${key}" contains disallowed control characters.` };
  }
  if (!opts.allowShellMeta && hasControlOrShellMeta(trimmed)) {
    return { ok: false, error: `Argument "${key}" contains disallowed shell metacharacters.` };
  }
  if (opts.enumValues && !opts.enumValues.includes(trimmed)) {
    return {
      ok: false,
      error: `Argument "${key}" must be one of: ${opts.enumValues.join(', ')}.`,
    };
  }
  if (opts.isTarget && !isValidTelegramTarget(trimmed)) {
    return {
      ok: false,
      error: `Argument "${key}" ("${trimmed}") is not a valid Telegram target (use a numeric ID, @handle, "me", t.me link, or channel title).`,
    };
  }
  if (opts.pattern && !opts.pattern.test(trimmed)) {
    return {
      ok: false,
      error: `Argument "${key}" has invalid format${opts.patternHint ? ` (${opts.patternHint})` : ''}.`,
    };
  }
  return { ok: true, value: trimmed };
}

function validateSafeInt(
  raw: Record<string, unknown>,
  key: string,
  opts: { required?: boolean; min?: number; max?: number } = {}
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  const v = raw[key];
  if (v === undefined || v === null || v === '') {
    if (opts.required) {
      return { ok: false, error: `Missing required integer argument "${key}".` };
    }
    return { ok: true, value: undefined };
  }
  if (typeof v !== 'number' || !Number.isInteger(v)) {
    return { ok: false, error: `Argument "${key}" must be an integer.` };
  }
  if (opts.min !== undefined && v < opts.min) {
    return { ok: false, error: `Argument "${key}" must be >= ${opts.min}.` };
  }
  if (opts.max !== undefined && v > opts.max) {
    return { ok: false, error: `Argument "${key}" must be <= ${opts.max}.` };
  }
  return { ok: true, value: v };
}

function validateSafeBool(
  raw: Record<string, unknown>,
  key: string
): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  const v = raw[key];
  if (v === undefined || v === null) {
    return { ok: true, value: undefined };
  }
  if (typeof v !== 'boolean') {
    return { ok: false, error: `Argument "${key}" must be a boolean.` };
  }
  return { ok: true, value: v };
}

function validateEndpoint(
  raw: Record<string, unknown>,
  key: string,
  required = false
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  const v = raw[key];
  if (v === undefined || v === null || v === '') {
    if (required) return { ok: false, error: `Missing required endpoint "${key}".` };
    return { ok: true, value: undefined };
  }
  if (typeof v === 'number') {
    if (!Number.isInteger(v) || v <= 0) {
      return { ok: false, error: `Argument "${key}" must be a positive message ID or t.me link.` };
    }
    return { ok: true, value: String(v) };
  }
  if (typeof v !== 'string') {
    return { ok: false, error: `Argument "${key}" must be a message ID or t.me link.` };
  }
  const trimmed = v.trim();
  if (!trimmed) {
    if (required) return { ok: false, error: `Argument "${key}" cannot be empty.` };
    return { ok: true, value: undefined };
  }
  if (hasControlOrShellMeta(trimmed) || !SAFE_MSG_ENDPOINT_RE.test(trimmed)) {
    return {
      ok: false,
      error: `Argument "${key}" must be a positive message ID (e.g. 142) or t.me link.`,
    };
  }
  return { ok: true, value: trimmed };
}

interface FieldSpec {
  type: 'string' | 'int' | 'boolean' | 'endpoint' | 'string[]' | 'int[]';
  required?: boolean;
  allowShellMeta?: boolean;
  allowDefault?: boolean;
  isTarget?: boolean;
  maxLen?: number;
  maxItems?: number;
  pattern?: RegExp;
  patternHint?: string;
  enumValues?: readonly string[];
  min?: number;
  max?: number;
}

function validateSafeStringArray(
  raw: Record<string, unknown>,
  key: string,
  spec: FieldSpec
): { ok: true; value: string[] | undefined } | { ok: false; error: string } {
  const v = raw[key];
  if (v === undefined || v === null || v === '') {
    if (spec.required) return { ok: false, error: `Missing required string array "${key}".` };
    return { ok: true, value: undefined };
  }
  const items: string[] = [];
  if (Array.isArray(v)) {
    for (const el of v) {
      if (typeof el !== 'string') return { ok: false, error: `All entries in "${key}" must be strings.` };
      const t = el.trim();
      if (t) items.push(t);
    }
  } else if (typeof v === 'string') {
    for (const part of v.split(',')) {
      const t = part.trim();
      if (t) items.push(t);
    }
  } else {
    return { ok: false, error: `Argument "${key}" must be an array of strings.` };
  }
  if (items.length === 0) {
    if (spec.required) return { ok: false, error: `Argument "${key}" cannot be empty.` };
    return { ok: true, value: undefined };
  }
  const maxItems = spec.maxItems ?? 20;
  if (items.length > maxItems) {
    return { ok: false, error: `Argument "${key}" cannot exceed ${maxItems} items.` };
  }
  for (const item of items) {
    if (!spec.allowShellMeta && hasControlOrShellMeta(item)) {
      return { ok: false, error: `Argument "${key}" contains disallowed shell metacharacters.` };
    }
    if (spec.maxLen && item.length > spec.maxLen) {
      return { ok: false, error: `Item in "${key}" exceeds max length (${spec.maxLen}).` };
    }
    if (spec.enumValues && !spec.enumValues.includes(item.toLowerCase())) {
      return { ok: false, error: `Invalid value "${item}" in "${key}".` };
    }
    if (spec.pattern && !spec.pattern.test(item)) {
      return {
        ok: false,
        error: `Invalid format "${item}" in "${key}"${spec.patternHint ? ` (${spec.patternHint})` : ''}.`,
      };
    }
  }
  return { ok: true, value: items };
}

function validateSafeIntArray(
  raw: Record<string, unknown>,
  key: string,
  spec: FieldSpec
): { ok: true; value: number[] | undefined } | { ok: false; error: string } {
  const v = raw[key];
  if (v === undefined || v === null || v === '') {
    if (spec.required) return { ok: false, error: `Missing required integer array "${key}".` };
    return { ok: true, value: undefined };
  }
  const rawList = Array.isArray(v)
    ? v
    : typeof v === 'string'
      ? v.split(',').map((s) => s.trim()).filter(Boolean)
      : typeof v === 'number'
        ? [v]
        : null;
  if (!rawList) {
    return { ok: false, error: `Argument "${key}" must be an array of integers.` };
  }
  const out: number[] = [];
  for (const el of rawList) {
    const n = typeof el === 'number' ? el : Number(String(el).replace(/^#/, ''));
    if (!Number.isInteger(n)) {
      return { ok: false, error: `All entries in "${key}" must be integers.` };
    }
    if (spec.min !== undefined && n < spec.min) {
      return { ok: false, error: `Entries in "${key}" must be >= ${spec.min}.` };
    }
    if (spec.max !== undefined && n > spec.max) {
      return { ok: false, error: `Entries in "${key}" must be <= ${spec.max}.` };
    }
    out.push(n);
  }
  if (out.length === 0) {
    if (spec.required) return { ok: false, error: `Argument "${key}" cannot be empty.` };
    return { ok: true, value: undefined };
  }
  const maxItems = spec.maxItems ?? 50;
  if (out.length > maxItems) {
    return { ok: false, error: `Argument "${key}" cannot exceed ${maxItems} items.` };
  }
  return { ok: true, value: out };
}

function buildValidator(specs: Record<string, FieldSpec>): (rawParams: unknown) => ValidationResult {
  const keys = Object.keys(specs);
  return (rawParams: unknown): ValidationResult => {
    const obj = rawParams === undefined ? {} : rawParams;
    if (!isPlainObject(obj)) {
      return { ok: false, error: 'Arguments must be a JSON object.' };
    }
    const unknownErr = rejectUnknownKeys(obj, keys);
    if (unknownErr) return { ok: false, error: unknownErr };

    const out: Record<string, unknown> = {};
    for (const [key, spec] of Object.entries(specs)) {
      // Allow safe typed `$stepN.outputKey` pipe references; Stage 2 validates index & schema
      const stepRef = parseStepReference(obj[key]);
      if (stepRef) {
        out[key] = stepRef.raw;
        continue;
      }

      if (spec.type === 'string') {
        const res = validateSafeString(obj, key, {
          required: spec.required,
          allowShellMeta: spec.allowShellMeta,
          allowDefault: spec.allowDefault,
          isTarget:
            spec.isTarget ??
            (TARGET_FIELD_NAMES.has(key) &&
              !spec.enumValues &&
              !spec.pattern),
          maxLen: spec.maxLen,
          pattern: spec.pattern,
          patternHint: spec.patternHint,
          enumValues: spec.enumValues,
        });
        if (!res.ok) return res;
        if (res.value !== undefined) out[key] = res.value;
      } else if (spec.type === 'int') {
        const res = validateSafeInt(obj, key, {
          required: spec.required,
          min: spec.min,
          max: spec.max,
        });
        if (!res.ok) return res;
        if (res.value !== undefined) out[key] = res.value;
      } else if (spec.type === 'boolean') {
        const res = validateSafeBool(obj, key);
        if (!res.ok) return res;
        if (res.value !== undefined) out[key] = res.value;
      } else if (spec.type === 'endpoint') {
        const res = validateEndpoint(obj, key, spec.required);
        if (!res.ok) return res;
        if (res.value !== undefined) out[key] = res.value;
      } else if (spec.type === 'string[]') {
        const res = validateSafeStringArray(obj, key, spec);
        if (!res.ok) return res;
        if (res.value !== undefined) out[key] = res.value;
      } else if (spec.type === 'int[]') {
        const res = validateSafeIntArray(obj, key, spec);
        if (!res.ok) return res;
        if (res.value !== undefined) out[key] = res.value;
      }
    }
    return { ok: true, params: out };
  };
}

function formatFlagPairs(base: string, flags: Array<string | null | undefined | false>): string {
  const parts = [base];
  for (const f of flags) {
    if (f) parts.push(f);
  }
  return parts.join(' ');
}

function optFlag(flag: string, value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  return `${flag} ${quoteCliArg(String(value))}`;
}

function boolFlag(flag: string, value: unknown): string | null {
  return value === true ? flag : null;
}

const EMPTY_QUOTED_ARG_RE = /(?:^|\s)(?:""|'')(?=\s|$)/;
const TRAILING_VALUE_FLAG_RE =
  /(?:^|\s)(?:-[sdcpqtmgon]|--(?:dir|from|to|range|topic|types|ext|min-size|max-size|after|before|match|exclude-match|output|threads|accounts|role|limit|level|account|mode|format|ai-filter|translate|cooldown|until|at|file|inactive|reply-to|ids|id|emoji|folder-id))$/;

function extractCommandBase(rawCmd: string): string {
  const tokens = rawCmd.trim().split(/\s+/);
  const base: string[] = [];
  for (const tok of tokens) {
    if (!tok || tok.startsWith('-') || tok.startsWith('"') || tok.startsWith("'")) break;
    base.push(tok);
    if (base.length >= 3) break;
  }
  return base.length > 0 ? base.join(' ') : 'mirrorgram';
}

function hasValidRequiredParams(
  def: Pick<AgentActionDef, 'paramsSchema'>,
  params: Record<string, unknown>
): boolean {
  const required = def.paramsSchema.required;
  if (!required || required.length === 0) return true;
  for (const key of required) {
    const val = params[key];
    if (parseStepReference(val)) continue;
    const prop = def.paramsSchema.properties[key];
    if (val === undefined || val === null) return false;
    if (prop?.type === 'string') {
      if (typeof val !== 'string' || isPlaceholderValue(val)) return false;
    } else if (prop?.type === 'number') {
      if (typeof val !== 'number' || !Number.isFinite(val)) return false;
    } else if (prop?.type === 'array') {
      if (!Array.isArray(val) || val.length === 0) return false;
    }
  }
  return true;
}

function wrapActionBuildCommand(def: AgentActionDef): AgentActionDef['buildCommand'] {
  const rawBuilder = def.buildCommand;
  return (params: Record<string, unknown>): string => {
    const safeParams = isPlainObject(params) ? params : {};
    const sample = rawBuilder({});
    const helpBase = extractCommandBase(sample);
    if (!hasValidRequiredParams(def, safeParams)) {
      return `${helpBase} --help`;
    }
    let built = rawBuilder(safeParams).trim();
    if (!built || EMPTY_QUOTED_ARG_RE.test(built) || TRAILING_VALUE_FLAG_RE.test(built)) {
      return `${helpBase} --help`;
    }
    if (
      typeof safeParams.account === 'string' &&
      safeParams.account.trim() &&
      !/(?:^|\s)--account(?:\s|=|$)/.test(built)
    ) {
      built = `${built} --account ${quoteCliArg(safeParams.account.trim())}`;
    }
    return built;
  };
}

function appendGlobalArgv(
  argv: string[],
  ctx: ActionRunContext,
  forceDryRun?: boolean,
  forceJson?: boolean
): string[] {
  if (forceDryRun ?? ctx.dryRun) argv.push('--dry-run');
  if (forceJson ?? ctx.globalOpts.json) {
    if (!argv.includes('--json')) argv.push('--json');
  }
  if (ctx.globalOpts.yes && !forceDryRun) argv.push('--yes');
  if (!ctx.globalOpts.color) argv.push('--no-color');
  if (ctx.globalOpts.configPath) argv.push('--config', ctx.globalOpts.configPath);
  if (ctx.globalOpts.ignoreConfig) argv.push('--ignore-config');
  return argv;
}

async function runCliSubcommandInProcess(
  subArgv: string[],
  ctx: ActionRunContext,
  options: { forceDryRun?: boolean; captureJson?: boolean } = {}
): Promise<Record<string, unknown>> {
  const captureJson = options.captureJson !== false;
  const fullArgv = appendGlobalArgv([...subArgv], ctx, options.forceDryRun, captureJson);
  const { createCliProgram } = await import('../cli.ts');
  const program = createCliProgram(['node', 'mirrorgram', ...fullArgv]);
  const origWrite = process.stdout.write.bind(process.stdout);
  const capturedChunks: string[] = [];

  // Always buffer stdout during in-process agent tool execution so raw tool output
  // never leaks ahead of the agent envelope and is always returned back to the model.
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    const str =
      typeof chunk === 'string'
        ? chunk
        : Buffer.isBuffer(chunk) || chunk instanceof Uint8Array
          ? Buffer.from(chunk).toString('utf8')
          : String(chunk ?? '');
    capturedChunks.push(str);
    const cb = rest.find((arg) => typeof arg === 'function') as
      | ((err?: Error | null) => void)
      | undefined;
    if (cb) cb(null);
    return true;
  }) as typeof process.stdout.write;

  try {
    await program.parseAsync(['node', 'mirrorgram', ...fullArgv]);
  } finally {
    process.stdout.write = origWrite;
  }

  const command = `mirrorgram ${fullArgv.map(quoteCliArg).join(' ')}`;
  if (capturedChunks.length > 0) {
    const raw = capturedChunks.join('').trim();
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          return {
            ok: typeof rec.ok === 'boolean' ? rec.ok : true,
            command,
            argv: fullArgv,
            ...rec,
          };
        }
        return {
          ok: true,
          command,
          argv: fullArgv,
          data: parsed,
        };
      } catch {
        return {
          ok: true,
          command,
          argv: fullArgv,
          stdout: raw.slice(0, 6000),
        };
      }
    }
  }

  return {
    ok: true,
    command,
    argv: fullArgv,
  };
}

function pushFlag(argv: string[], flag: string, val: unknown): void {
  if (val !== undefined && val !== null && String(val).trim() !== '') {
    argv.push(flag, String(val));
  }
}

export const ACTION_REGISTRY: readonly AgentActionDef[] = [
  // =========================================================================
  // TIER 1 — READ-ONLY (riskTier: 'read', status: 'core', auto-run)
  // =========================================================================
  {
    name: 'channel.list',
    domain: 'channel',
    riskTier: 'read',
    status: 'core',
    summary: 'List saved channels in SQLite with IDs, titles, usernames, and roles.',
    paramsSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional substring filter on title, ID, or username' },
        role: { type: 'string', description: 'Filter by channel role', enum: ['source', 'dest'] },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      query: { type: 'string', maxLen: 120 },
      role: { type: 'string', enumValues: ['source', 'dest'] },
    }),
    buildCommand: (p) => formatFlagPairs('mirrorgram channel list', [optFlag('--role', p.role)]),
    run: async (params) => {
      const query = typeof params.query === 'string' ? params.query.trim().toLowerCase() : '';
      const role = params.role === 'source' || params.role === 'dest' ? params.role : undefined;
      let list = db.listChannelsDTO();
      if (role) {
        const mapped = role === 'dest' ? 'destination' : 'source';
        list = list.filter((ch) => ch.channel_type === mapped);
      }
      if (query) {
        list = list.filter(
          (ch) =>
            ch.title.toLowerCase().includes(query) ||
            String(ch.channel_id).includes(query) ||
            (ch.username || '').toLowerCase().includes(query)
        );
      }
      return {
        count: list.length,
        truncated: list.length > 40,
        channels: list.slice(0, 40).map((ch) => ({
          id: String(ch.channel_id),
          title: ch.title,
          username: ch.username ? `@${ch.username.replace(/^@+/, '')}` : null,
          role: ch.channel_type,
        })),
      };
    },
  },
  {
    name: 'channel.permissions',
    domain: 'channel',
    riskTier: 'read',
    status: 'core',
    summary: 'Inspect Account x Channel permission matrix (cached offline by default).',
    paramsSchema: {
      type: 'object',
      properties: {
        offline: { type: 'boolean', description: 'Read cached matrix without contacting Telegram', default: true },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      offline: { type: 'boolean' },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram channel permissions', [boolFlag('--offline', p.offline)]),
    run: async (params, ctx) => {
      const argv = ['channel', 'permissions'];
      if (params.offline !== false) argv.push('--offline');
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'account.list',
    domain: 'channel',
    riskTier: 'read',
    status: 'core',
    summary: 'List saved Telegram accounts (display name, username, health status; zero secrets).',
    paramsSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    validate: buildValidator({}),
    buildCommand: () => 'mirrorgram auth status',
    run: async () => {
      const accounts = db.listAccountsRaw();
      return {
        count: accounts.length,
        accounts: accounts.slice(0, 30).map((a) => ({
          display_name: accountDisplayName(a),
          username: a.username ? `@${a.username.replace(/^@+/, '')}` : null,
          status: a.account_status || 'unknown',
          locked: Boolean(a.decryption_error),
        })),
      };
    },
  },
  {
    name: 'fs.inspect_folder',
    domain: 'fs',
    riskTier: 'read',
    status: 'core',
    summary: 'Metadata-only folder browser: omit path (or "roots") for quick roots, or pass path for writable status, freeSpaceGB, counts, and subfolder names (NEVER reads file contents or lists filenames/dotfiles).',
    paramsSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional folder path (omit or "roots"/"shortcuts" for quick roots)' },
        dir: { type: 'string', description: 'Alias for path' },
        listSubfolders: { type: 'boolean', description: 'Include immediate non-hidden subfolder names (max 50)', default: true },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      path: { type: 'string', allowShellMeta: true, maxLen: 260 },
      dir: { type: 'string', allowShellMeta: true, maxLen: 260 },
      listSubfolders: { type: 'boolean' },
    }),
    buildCommand: (p) => {
      const target = typeof p.path === 'string' && p.path.trim()
        ? p.path
        : typeof p.dir === 'string' && p.dir.trim()
          ? p.dir
          : '';
      return target && !isPlaceholderValue(target) && !/^(?:roots?|shortcuts?)$/i.test(target.trim())
        ? `mirrorgram download --dir ${quoteCliArg(target)} --dry-run`
        : 'mirrorgram download --help';
    },
    run: async (params) => {
      const rawTarget =
        typeof params.path === 'string' && params.path.trim()
          ? params.path
          : typeof params.dir === 'string' && params.dir.trim()
            ? params.dir
            : undefined;
      return inspectSafeFolder(rawTarget, {
        listSubfolders: params.listSubfolders !== false,
      });
    },
  },
  {
    name: 'fs.ensure_output_dir',
    domain: 'fs',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Safely create a missing output directory for MirrorGram downloads/exports/catalogs (respects --dry-run; blocks OS/system paths & traversal; NO file edits/deletes).',
    paramsSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Destination folder path to create/verify' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    validate: buildValidator({
      path: { type: 'string', required: true, allowShellMeta: true, maxLen: 260 },
    }),
    buildCommand: (p) =>
      p.path && typeof p.path === 'string' && !isPlaceholderValue(p.path)
        ? `mirrorgram do ${quoteCliArg(`ensure output folder ${p.path}`)}`
        : 'mirrorgram download --help',
    run: async (params, ctx) => {
      const res = ensureSafeOutputDir(String(params.path || ''), {
        dryRun: ctx.dryRun,
      });
      if (!res.ok) {
        return {
          ok: false,
          error: res.error || 'Refused unsafe output directory path.',
          code: res.code,
          path: res.path,
        };
      }
      return {
        ok: true,
        ...(ctx.dryRun ? { dry_run: true } : {}),
        path: res.path,
        created: res.created,
        wouldCreate: res.wouldCreate,
        exists: res.exists,
        writable: res.writable,
        freeSpaceGB: res.freeSpaceGB,
        freeSizeHuman: res.freeSizeHuman,
      };
    },
  },
  {
    name: 'download.search_videos',
    domain: 'download',
    riskTier: 'read',
    status: 'core',
    summary: 'Scan recent videos in a channel to locate message IDs, durations, and sizes.',
    paramsSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel title, ID, @username, or t.me link' },
        keyword: { type: 'string', description: 'Optional keyword to filter filename or caption' },
        limit: { type: 'number', description: 'Max matching videos to return (1-50)', default: 20, minimum: 1, maximum: 50 },
      },
      required: ['channel'],
      additionalProperties: false,
    },
    validate: buildValidator({
      channel: { type: 'string', required: true, maxLen: 200 },
      keyword: { type: 'string', maxLen: 120 },
      limit: { type: 'int', min: 1, max: 50 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram download --pick', [optFlag('-s', p.channel)]),
    run: async (params, ctx) => {
      const channelQuery = String(params.channel);
      const keyword = typeof params.keyword === 'string' ? params.keyword.trim().toLowerCase() : '';
      const limit = typeof params.limit === 'number' ? params.limit : 20;

      const res = resolveChannelTarget(channelQuery);
      if (res.ambiguous) {
        return {
          ambiguous: true,
          candidates: res.candidates.slice(0, 10).map((c) => ({
            id: String(c.channel_id),
            title: c.title,
            username: c.username || null,
            role: c.channel_type,
          })),
        };
      }
      const locator = res.matched ? String(res.channel.channel_id) : res.externalLocator;
      if (!locator) {
        return { found: false, message: `No saved channel matching "${channelQuery}".` };
      }

      const reader = await findWorkingAccountForChannel(locator, {
        requireCanPost: false,
        pool: ctx.pool,
        persist: false,
      });

      const matches: ReturnType<typeof compactVideoSummary>[] = [];
      let scanned = 0;
      for await (const msg of reader.client.iterMessages(reader.peer, {
        reverse: false,
        limit: 400,
      })) {
        if (!(msg instanceof Api.Message)) continue;
        scanned++;
        const meta = extractFilterableFromTelegramMessage(msg);
        if (meta.type !== 'video') continue;
        const item: PreflightItem = {
          id: msg.id,
          type: meta.type,
          sizeBytes: meta.sizeBytes,
          dateEpochSec: meta.dateEpochSec,
          filename: meta.filename,
          caption: meta.caption,
          durationSec: extractVideoDurationSec(msg),
        };
        if (keyword) {
          const hay = `${item.filename || ''} ${item.caption || ''}`.toLowerCase();
          if (!hay.includes(keyword)) continue;
        }
        matches.push(compactVideoSummary(item));
        if (matches.length >= limit) break;
      }

      matches.reverse();
      return {
        channel: {
          id: String(reader.channel.channel_id),
          title: reader.channel.title,
          username: reader.channel.username || null,
        },
        scanned,
        matched_count: matches.length,
        videos: matches,
      };
    },
  },
  {
    name: 'download.preflight',
    domain: 'download',
    riskTier: 'read',
    status: 'core',
    summary: 'Inspect a message ID range to get exact total size (totalSizeBinary/totalSizeDecimal), media counts, reversed bounds, and disk space.',
    paramsSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel title, ID, @username, or t.me link' },
        from: { type: 'string', description: 'Start message ID or t.me post link' },
        to: { type: 'string', description: 'End message ID or t.me post link' },
        dir: { type: 'string', description: 'Destination folder path', default: './Downloads' },
        videos_only: { type: 'boolean', description: 'Estimate disk usage for videos only', default: false },
      },
      required: ['channel'],
      additionalProperties: false,
    },
    validate: buildValidator({
      channel: { type: 'string', required: true, maxLen: 200 },
      from: { type: 'endpoint' },
      to: { type: 'endpoint' },
      dir: { type: 'string', maxLen: 260 },
      videos_only: { type: 'boolean' },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram download', [
        optFlag('-s', p.channel),
        optFlag('--from', p.from),
        optFlag('--to', p.to),
        optFlag('--dir', p.dir),
        p.videos_only === true ? '--types video' : null,
        '--dry-run',
      ]),
    run: async (params, ctx) => {
      const channelQuery = String(params.channel);
      const targetDir =
        typeof params.dir === 'string' && params.dir.trim() ? params.dir.trim() : './Downloads';

      const res = resolveChannelTarget(channelQuery);
      if (res.ambiguous) {
        return {
          ambiguous: true,
          candidates: res.candidates.slice(0, 10).map((c) => ({
            id: String(c.channel_id),
            title: c.title,
            role: c.channel_type,
          })),
        };
      }
      const locator = res.matched ? String(res.channel.channel_id) : res.externalLocator;
      if (!locator) {
        return { found: false, message: `No saved channel matching "${channelQuery}".` };
      }

      let fromId: number | null = null;
      let toId: number | null = null;
      let wasReversed = false;

      if (params.from !== undefined) {
        fromId = parseMessageEndpoint(String(params.from), 'from').id;
      }
      if (params.to !== undefined) {
        toId = parseMessageEndpoint(String(params.to), 'to').id;
      }
      if (fromId !== null && toId !== null) {
        const norm = normalizeRangeEndpoints(fromId, toId);
        wasReversed = norm.wasReversed;
        fromId = norm.startId;
        toId = norm.endId;
      }

      const reader = await findWorkingAccountForChannel(locator, {
        requireCanPost: false,
        pool: ctx.pool,
        persist: false,
      });

      const items: PreflightItem[] = [];
      const offsetId = fromId !== null ? Math.max(0, fromId - 1) : 0;
      let scanned = 0;
      for await (const msg of reader.client.iterMessages(reader.peer, {
        offsetId,
        reverse: true,
        limit: 500,
      })) {
        if (!(msg instanceof Api.Message)) continue;
        scanned++;
        if (fromId !== null && msg.id < fromId) continue;
        if (toId !== null && msg.id > toId) break;
        const meta = extractFilterableFromTelegramMessage(msg);
        const measured = measureMessageMedia(msg);
        items.push({
          id: msg.id,
          type: meta.type,
          sizeBytes: measured.sizeBytes,
          sizeKnown: measured.sizeKnown,
          dateEpochSec: meta.dateEpochSec,
          filename: meta.filename,
          caption: meta.caption,
          durationSec: meta.type === 'video' ? extractVideoDurationSec(msg) : null,
        });
      }

      const preflight = buildDownloadPreflight({
        channel: {
          id: String(reader.channel.channel_id),
          title: reader.channel.title,
          username: reader.channel.username || null,
          accessible: true,
        },
        fromId,
        toId,
        wasReversed,
        items,
        targetDir,
        videosOnlyEstimate: Boolean(params.videos_only),
      });

      ctx.onPreflightCaptured?.(preflight);
      return { ...preflight, scanned };
    },
  },
  {
    name: 'inbox.unread',
    domain: 'inbox',
    riskTier: 'read',
    status: 'core',
    summary: 'List unread dialogs (read-only). Use sort_by="unread_desc"+summary_only:true for rankings/counts; account="all" fans out.',
    paramsSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', description: 'Dialog filter', enum: ['all', 'dm', 'group', 'channel', 'bot'], default: 'all' },
        limit: { type: 'number', description: 'Max dialogs (1-100)', default: 25, minimum: 1, maximum: 100 },
        sort_by: { type: 'string', description: 'Sort order', enum: ['default', 'unread_desc'], default: 'default' },
        summary_only: { type: 'boolean', description: 'Compact counts/ranking without previews', default: false },
        compact: { type: 'boolean', description: 'Alias for summary_only', default: false },
        account: { type: 'string', description: 'Account selector or "all"' },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      type: { type: 'string', enumValues: ['all', 'dm', 'group', 'channel', 'bot'] },
      limit: { type: 'int', min: 1, max: 100 },
      sort_by: { type: 'string', enumValues: ['default', 'unread_desc'] },
      summary_only: { type: 'boolean' },
      compact: { type: 'boolean' },
      account: { type: 'string', maxLen: 120 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram inbox unread', [
        optFlag('--type', p.type),
        optFlag('--limit', p.limit),
        optFlag('--sort-by', p.sort_by),
        boolFlag('--summary-only', Boolean(p.summary_only || p.compact)),
        optFlag('--account', p.account),
      ]),
    run: async (params, ctx) => {
      const argv = ['inbox', 'unread'];
      pushFlag(argv, '--type', params.type);
      pushFlag(argv, '--limit', params.limit);
      pushFlag(argv, '--sort-by', params.sort_by);
      if (params.summary_only || params.compact) argv.push('--summary-only');
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'launch.check',
    domain: 'launch',
    riskTier: 'read',
    status: 'core',
    summary: 'Preflight-check a Telegram group for rules, slowmode, permissions, and moderation bots.',
    paramsSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Group @username, t.me link, ID, or saved title' },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['channel'],
      additionalProperties: false,
    },
    validate: buildValidator({
      channel: { type: 'string', required: true, maxLen: 200 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram launch check', [
        optFlag('-c', p.channel),
        optFlag('--account', p.account),
      ]),
    run: async (params, ctx) => {
      const argv = ['launch', 'check'];
      pushFlag(argv, '-c', params.channel);
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'ai.status',
    domain: 'ai',
    riskTier: 'read',
    status: 'core',
    summary: 'Read cached Gemini connection status, active model ID, usage_today tokens, and local archive stats (offline).',
    paramsSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    validate: buildValidator({}),
    buildCommand: () => 'mirrorgram ai status --cached',
    run: async (_params, ctx) => {
      const cached = getCachedGeminiStatus({
        configPath: ctx.globalOpts.configPath,
        ignoreConfig: ctx.globalOpts.ignoreConfig,
      });
      const stats = db.getAiArchiveStats();
      const usageToday = db.getAiUsageSummary();
      return {
        state: cached.state,
        model: cached.modelId,
        display_name: cached.displayName,
        key_source: cached.keySource,
        last_latency_ms: cached.lastLatencyMs,
        last_checked_at: cached.lastCheckedAt,
        usage_today: usageToday,
        archive: stats,
      };
    },
  },
  {
    name: 'audit.logs',
    domain: 'audit',
    riskTier: 'read',
    status: 'core',
    summary: 'Read recent redacted diagnostic log lines from backup.log.',
    paramsSchema: {
      type: 'object',
      properties: {
        lines: { type: 'number', description: 'Number of lines (1-200)', default: 30, minimum: 1, maximum: 200 },
        level: { type: 'string', description: 'Filter by level', enum: ['info', 'warn', 'error'] },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      lines: { type: 'int', min: 1, max: 200 },
      level: { type: 'string', enumValues: ['info', 'warn', 'error'] },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram audit logs', [
        optFlag('-n', p.lines),
        optFlag('--level', p.level),
      ]),
    run: async (params) => {
      const limit = typeof params.lines === 'number' ? params.lines : 30;
      const level = typeof params.level === 'string' ? params.level.toUpperCase() : null;
      const rawLines = readRecentLogs(level ? Math.min(800, limit * 6) : limit);
      let entries = rawLines.map(parseStructuredLogLine);
      if (level) entries = entries.filter((e) => e.level === level);
      entries = entries.slice(-limit);
      return {
        count: entries.length,
        entries: entries.map((e) => ({
          timestamp: e.timestamp,
          level: e.level,
          event: e.event,
          details: redactText(e.details).slice(0, 200),
        })),
      };
    },
  },
  {
    name: 'audit.db_verify',
    domain: 'audit',
    riskTier: 'read',
    status: 'core',
    summary: 'Run read-only SQLite PRAGMA integrity_check on tele_manager.db. Does NOT update or repair the MirrorGram CLI binary—use update.check / update.apply.',
    paramsSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    validate: buildValidator({}),
    buildCommand: () => 'mirrorgram audit db --verify',
    run: async () => {
      const integrity = db.verifyIntegrity();
      return {
        ok: integrity.ok,
        detail: integrity.detail,
        channels: db.listChannelsDTO().length,
        accounts: db.listAccountsRaw().length,
      };
    },
  },
  {
    name: 'audit.doctor',
    domain: 'audit',
    riskTier: 'read',
    status: 'core',
    summary: 'Run full MirrorGram system diagnostics (Node/Bun runtime, SQLite, vault, accounts, AI config, optional GitHub Releases check).',
    paramsSchema: {
      type: 'object',
      properties: {
        online: { type: 'boolean', description: 'Also check GitHub Releases reachability', default: false },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      online: { type: 'boolean' },
    }),
    buildCommand: (p) => formatFlagPairs('mirrorgram doctor', [boolFlag('--online', p.online)]),
    run: async (params, ctx) => {
      const argv = ['doctor'];
      if (params.online === true) argv.push('--online');
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'rebrand.preview',
    domain: 'rebrand',
    riskTier: 'read',
    status: 'core',
    summary: 'Preview how current rebrand rules rewrite a sample caption and check Telegram length limits.',
    paramsSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Sample caption text to preview' },
        text_only: { type: 'boolean', description: 'Check against 4,096-char text limit instead of 1,024-char media caption limit' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    validate: buildValidator({
      text: { type: 'string', required: true, allowShellMeta: true, maxLen: 2000 },
      text_only: { type: 'boolean' },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram rebrand preview', [
        optFlag('-t', p.text),
        boolFlag('--text-only', p.text_only),
      ]),
    run: async (params, ctx) => {
      const argv = ['rebrand', 'preview', '-t', String(params.text)];
      if (params.text_only === true) argv.push('--text-only');
      return runCliSubcommandInProcess(argv, ctx);
    },
  },

  // =========================================================================
  // TIER 2 — CORE REVERSIBLE / HEAVY ACTIONS (riskTier: 'confirm', status: 'core')
  // =========================================================================
  {
    name: 'download.range',
    domain: 'download',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Download a specific message ID / t.me link range into a chosen folder (reuses parallel .part engine).',
    paramsSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Source channel title, ID, @username, or t.me link' },
        from: { type: 'string', description: 'Start message ID or t.me post link (must satisfy from <= to)' },
        to: { type: 'string', description: 'End message ID or t.me post link (must satisfy from <= to)' },
        dir: { type: 'string', description: 'Destination folder path' },
        preserve_names: { type: 'boolean', description: 'Keep original video/file titles via %(id)s_%(title)s.%(ext)s' },
        output: { type: 'string', description: 'Optional yt-dlp-style output template (e.g. %(id)s_%(title)s.%(ext)s)' },
        types: { type: 'string', description: 'Optional media type filter (e.g. video, photo, doc)' },
        threads: { type: 'number', description: 'Parallel DC worker threads (1-8; clamp >8 to 8)', minimum: 1, maximum: 8 },
        accounts: {
          type: 'string',
          description: 'Optional multi-account striping: string ("all" or "acct1,acct2") or string[] (["acct1","acct2"]). Singular "account" is accepted as an alias.',
        },
        account: {
          type: 'string',
          description: 'Optional single account alias (normalized to accounts)',
        },
      },
      required: ['channel'],
      additionalProperties: false,
    },
    validate: (rawParams) => {
      let preprocessed: unknown = rawParams;
      if (isPlainObject(rawParams)) {
        const copy: Record<string, unknown> = { ...rawParams };
        if (copy.accounts !== undefined && Array.isArray(copy.accounts)) {
          if (copy.accounts.length === 0) {
            return {
              ok: false,
              error: 'Argument "accounts" cannot be empty (expected string or non-empty string[]).',
            };
          }
          const normalizedItems: string[] = [];
          for (const item of copy.accounts) {
            if (typeof item !== 'string' || !item.trim()) {
              return {
                ok: false,
                error: 'Argument "accounts" must contain only non-empty strings (expected string or string[]).',
              };
            }
            const trimmedItem = item.trim();
            if (trimmedItem.length > 100 || !SAFE_LIST_RE.test(trimmedItem)) {
              return {
                ok: false,
                error: `Argument "accounts" contains invalid value "${trimmedItem}" (expected string or string[] of account selectors).`,
              };
            }
            normalizedItems.push(trimmedItem);
          }
          copy.accounts = normalizedItems.join(',');
        } else if (
          copy.accounts !== undefined &&
          copy.accounts !== null &&
          typeof copy.accounts !== 'string'
        ) {
          return {
            ok: false,
            error: 'Argument "accounts" must be a string or string[].',
          };
        }

        if (copy.account !== undefined && copy.accounts === undefined) {
          if (typeof copy.account !== 'string' || !copy.account.trim()) {
            return {
              ok: false,
              error: 'Argument "account" must be a non-empty string.',
            };
          }
          copy.accounts = copy.account.trim();
          delete copy.account;
        } else if (copy.account !== undefined) {
          delete copy.account;
        }
        preprocessed = copy;
      }

      const base = buildValidator({
        channel: { type: 'string', required: true, maxLen: 200 },
        from: { type: 'endpoint' },
        to: { type: 'endpoint' },
        dir: { type: 'string', maxLen: 260 },
        preserve_names: { type: 'boolean' },
        output: { type: 'string', maxLen: 260 },
        types: { type: 'string', pattern: SAFE_LIST_RE, patternHint: 'comma-separated types' },
        threads: { type: 'int', min: 1, max: 8 },
        accounts: {
          type: 'string',
          pattern: SAFE_LIST_RE,
          patternHint: 'all or comma-separated accounts (string or string[])',
        },
      })(preprocessed);
      if (!base.ok) return base;
      const extractId = (val: unknown): number | null => {
        if (typeof val !== 'string') return null;
        const t = val.trim();
        const num = t.match(/^#?(\d+)$/);
        if (num) return Number(num[1]);
        const link = t.match(/\/(\d+)(?:\?.*)?$/);
        return link ? Number(link[1]) : null;
      };
      const fId = extractId(base.params.from);
      const tId = extractId(base.params.to);
      if (fId !== null && tId !== null && fId > tId) {
        return {
          ok: false,
          error: `Reversed range: --from (${fId}) must be <= --to (${tId}).`,
        };
      }
      return base;
    },
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram download', [
        optFlag('-s', p.channel),
        optFlag('--from', p.from),
        optFlag('--to', p.to),
        optFlag('--dir', p.dir),
        p.preserve_names ? '--preserve-names' : '',
        optFlag('-o', p.output),
        optFlag('--types', p.types),
        optFlag('--threads', p.threads),
        optFlag('--accounts', p.accounts),
      ]),
    run: async (params, ctx) => {
      const summary = await runDownloadWithOptions(
        {
          source: String(params.channel),
          from: params.from !== undefined ? String(params.from) : undefined,
          to: params.to !== undefined ? String(params.to) : undefined,
          dir: typeof params.dir === 'string' ? params.dir : undefined,
          preserveNames: Boolean(params.preserve_names),
          output: typeof params.output === 'string' ? params.output : undefined,
          types: typeof params.types === 'string' ? params.types : undefined,
          threads: params.threads !== undefined ? String(params.threads) : undefined,
          accounts: typeof params.accounts === 'string' ? params.accounts : undefined,
        },
        { ...ctx.globalOpts, dryRun: ctx.dryRun, yes: true }
      );
      return {
        ok: true,
        action: 'download.range',
        ...(summary
          ? {
              channel_id: summary.channel_id,
              channel: summary.channel,
              from: params.from !== undefined ? String(params.from) : undefined,
              to: params.to !== undefined ? String(params.to) : undefined,
              downloaded_count: summary.downloaded_count,
              failed_count: summary.failed_count,
              skipped_archive_count: summary.skipped_archive_count,
              total_bytes_downloaded: summary.total_bytes_downloaded,
              total_size_human: summary.total_size_human,
              outputPath: summary.outputPath ?? (typeof params.dir === 'string' ? params.dir : null),
            }
          : {}),
      };
    },
  },
  {
    name: 'download.filtered',
    domain: 'download',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Download media matching type, extension, size, date, or regex filters with custom output dir/template.',
    paramsSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Source channel title, ID, @username, or t.me link' },
        types: { type: 'string', description: 'Comma-separated media types (photo,video,doc,audio,voice,animation)' },
        ext: { type: 'string', description: 'Comma-separated file extensions (e.g. pdf,mp4,zip)' },
        min_size: { type: 'string', description: 'Minimum file size (e.g. 5MB)' },
        max_size: { type: 'string', description: 'Maximum file size (e.g. 500MB)' },
        after: { type: 'string', description: 'Only messages on/after YYYY-MM-DD' },
        before: { type: 'string', description: 'Only messages before YYYY-MM-DD' },
        match: { type: 'string', description: 'Regex matching filename or caption' },
        exclude_match: { type: 'string', description: 'Regex excluding filename or caption' },
        dir: { type: 'string', description: 'Destination folder path' },
        preserve_names: { type: 'boolean', description: 'Keep original video/file titles via %(id)s_%(title)s.%(ext)s' },
        output: { type: 'string', description: 'yt-dlp-style output path template' },
        range: { type: 'string', description: 'Inclusive ID range like 100-250 (start <= end)' },
        threads: { type: 'number', description: 'Parallel DC worker threads (1-8; clamp >8 to 8)', minimum: 1, maximum: 8 },
      },
      required: ['channel'],
      additionalProperties: false,
    },
    validate: buildValidator({
      channel: { type: 'string', required: true, maxLen: 200 },
      types: { type: 'string', pattern: SAFE_LIST_RE },
      ext: { type: 'string', pattern: SAFE_LIST_RE },
      min_size: { type: 'string', pattern: SAFE_HUMAN_SIZE_RE, patternHint: 'e.g. 5MB' },
      max_size: { type: 'string', pattern: SAFE_HUMAN_SIZE_RE, patternHint: 'e.g. 500MB' },
      after: { type: 'string', pattern: SAFE_DATE_RE, patternHint: 'YYYY-MM-DD' },
      before: { type: 'string', pattern: SAFE_DATE_RE, patternHint: 'YYYY-MM-DD' },
      match: { type: 'string', allowShellMeta: true, maxLen: 200 },
      exclude_match: { type: 'string', allowShellMeta: true, maxLen: 200 },
      dir: { type: 'string', maxLen: 260 },
      preserve_names: { type: 'boolean' },
      output: { type: 'string', maxLen: 260 },
      range: { type: 'string', pattern: SAFE_RANGE_RE, patternHint: 'start-end' },
      threads: { type: 'int', min: 1, max: 8 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram download', [
        optFlag('-s', p.channel),
        optFlag('--range', p.range),
        optFlag('--types', p.types),
        optFlag('--ext', p.ext),
        optFlag('--min-size', p.min_size),
        optFlag('--max-size', p.max_size),
        optFlag('--after', p.after),
        optFlag('--before', p.before),
        optFlag('--match', p.match),
        optFlag('--exclude-match', p.exclude_match),
        optFlag('--dir', p.dir),
        p.preserve_names ? '--preserve-names' : '',
        optFlag('-o', p.output),
        optFlag('--threads', p.threads),
      ]),
    run: async (params, ctx) => {
      const summary = await runDownloadWithOptions(
        {
          source: String(params.channel),
          range: typeof params.range === 'string' ? params.range : undefined,
          types: typeof params.types === 'string' ? params.types : undefined,
          ext: typeof params.ext === 'string' ? params.ext : undefined,
          minSize: typeof params.min_size === 'string' ? params.min_size : undefined,
          maxSize: typeof params.max_size === 'string' ? params.max_size : undefined,
          after: typeof params.after === 'string' ? params.after : undefined,
          before: typeof params.before === 'string' ? params.before : undefined,
          match: typeof params.match === 'string' ? params.match : undefined,
          excludeMatch: typeof params.exclude_match === 'string' ? params.exclude_match : undefined,
          dir: typeof params.dir === 'string' ? params.dir : undefined,
          preserveNames: Boolean(params.preserve_names),
          output: typeof params.output === 'string' ? params.output : undefined,
          threads: params.threads !== undefined ? String(params.threads) : undefined,
        },
        { ...ctx.globalOpts, dryRun: ctx.dryRun, yes: true }
      );
      return {
        ok: true,
        action: 'download.filtered',
        ...(summary
          ? {
              channel_id: summary.channel_id,
              channel: summary.channel,
              range: typeof params.range === 'string' ? params.range : undefined,
              downloaded_count: summary.downloaded_count,
              failed_count: summary.failed_count,
              skipped_archive_count: summary.skipped_archive_count,
              total_bytes_downloaded: summary.total_bytes_downloaded,
              total_size_human: summary.total_size_human,
              outputPath: summary.outputPath ?? (typeof params.dir === 'string' ? params.dir : null),
            }
          : {}),
      };
    },
  },
  {
    name: 'backup.run',
    domain: 'backup',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Mirror/backup a source channel into a destination channel (adaptive forward or protected relay) using your connected user account (not a bot). Does NOT catch-up sync existing destinations (use backup.sync).',
    paramsSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Source channel title, ID, @username, or t.me link' },
        dest: { type: 'string', description: 'Destination channel title, ID, @username, or t.me link' },
        range: { type: 'string', description: 'Inclusive ID range like 100-500' },
        topic: { type: 'number', description: 'Optional Forum Topic ID in destination supergroup', minimum: 1 },
        relay: { type: 'boolean', description: 'Alias for relay_only: force download/re-upload relay mode' },
        relay_only: { type: 'boolean', description: 'Force download/re-upload relay mode' },
        rebrand: { type: 'boolean', description: 'Enable caption rebranding rules' },
        sync_list: { type: 'boolean', description: 'Sync linked Image List Channel after backup' },
      },
      required: ['source', 'dest'],
      additionalProperties: false,
    },
    validate: buildValidator({
      source: { type: 'string', required: true, maxLen: 200 },
      dest: { type: 'string', required: true, maxLen: 200 },
      range: { type: 'string', pattern: SAFE_RANGE_RE, patternHint: 'start-end' },
      topic: { type: 'int', min: 1 },
      relay: { type: 'boolean' },
      relay_only: { type: 'boolean' },
      rebrand: { type: 'boolean' },
      sync_list: { type: 'boolean' },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram backup run', [
        optFlag('-s', p.source),
        optFlag('-d', p.dest),
        optFlag('--range', p.range),
        optFlag('--topic', p.topic),
        boolFlag('--relay-only', p.relay_only === true || p.relay === true),
        boolFlag('--rebrand', p.rebrand),
        boolFlag('--sync-list', p.sync_list),
      ]),
    run: async (params, ctx) => {
      const argv = ['backup', 'run'];
      pushFlag(argv, '-s', params.source);
      pushFlag(argv, '-d', params.dest);
      pushFlag(argv, '--range', params.range);
      pushFlag(argv, '--topic', params.topic);
      if (params.relay_only === true || params.relay === true) argv.push('--relay-only');
      if (params.rebrand === true) argv.push('--rebrand');
      if (params.sync_list === true) argv.push('--sync-list');
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'backup.sync',
    domain: 'backup',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Catch-up sync one or all completed backup destination channels. Does NOT start a new full backup from scratch (use backup.run).',
    paramsSchema: {
      type: 'object',
      properties: {
        dest: { type: 'string', description: 'Specific destination channel to sync' },
        all: { type: 'boolean', description: 'Sync all completed destination pairs' },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      dest: { type: 'string', maxLen: 200 },
      all: { type: 'boolean' },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram backup sync', [
        optFlag('-d', p.dest),
        boolFlag('--all', p.all),
      ]),
    run: async (params, ctx) => {
      const argv = ['backup', 'sync'];
      pushFlag(argv, '-d', params.dest);
      if (params.all === true) argv.push('--all');
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'backup.audit',
    domain: 'backup',
    riskTier: 'read',
    status: 'core',
    summary: 'Audit backup cursors, completed/uncertain transfers, and channel pairs in SQLite (read-only unless retry/skip flags are explicitly requested).',
    paramsSchema: {
      type: 'object',
      properties: {
        dest: { type: 'string', description: 'Optional destination channel filter' },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      dest: { type: 'string', maxLen: 200 },
    }),
    buildCommand: (p) => formatFlagPairs('mirrorgram backup audit', [optFlag('-d', p.dest)]),
    run: async (params, ctx) => {
      const argv = ['backup', 'audit'];
      pushFlag(argv, '-d', params.dest);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'catalog.pdf',
    domain: 'catalog',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Generate an A4 Pure Photo Book or Visual Catalog PDF from a channel.',
    paramsSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Channel title, ID, @username, or t.me link' },
        mode: { type: 'string', description: 'PDF layout mode', enum: ['photo-book', 'catalog'], default: 'catalog' },
        photos_only: { type: 'boolean', description: 'Include only native Telegram photos' },
        output: { type: 'string', description: 'Output directory for PDF (default: Resources/PDFs)' },
      },
      required: ['source'],
      additionalProperties: false,
    },
    validate: buildValidator({
      source: { type: 'string', required: true, maxLen: 200 },
      mode: { type: 'string', enumValues: ['photo-book', 'catalog'] },
      photos_only: { type: 'boolean' },
      output: { type: 'string', maxLen: 260 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram catalog pdf', [
        optFlag('-s', p.source),
        optFlag('--mode', p.mode),
        boolFlag('--photos-only', p.photos_only),
        optFlag('-o', p.output),
      ]),
    run: async (params, ctx) => {
      const argv = ['catalog', 'pdf'];
      pushFlag(argv, '-s', params.source);
      pushFlag(argv, '--mode', params.mode);
      if (params.photos_only === true) argv.push('--photos-only');
      pushFlag(argv, '-o', params.output);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'catalog.list_channel',
    domain: 'catalog',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Populate or update a linked "<Channel> list" image index channel.',
    paramsSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Source channel title, ID, @username, or t.me link' },
        dest: { type: 'string', description: 'Optional existing list channel' },
        photos_only: { type: 'boolean', description: 'Index only native Telegram photos' },
        reset: { type: 'boolean', description: 'Reset saved cursor and re-index from post #1' },
      },
      required: ['source'],
      additionalProperties: false,
    },
    validate: buildValidator({
      source: { type: 'string', required: true, maxLen: 200 },
      dest: { type: 'string', maxLen: 200 },
      photos_only: { type: 'boolean' },
      reset: { type: 'boolean' },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram catalog list-channel', [
        optFlag('-s', p.source),
        optFlag('-d', p.dest),
        boolFlag('--photos-only', p.photos_only),
        boolFlag('--reset', p.reset),
      ]),
    run: async (params, ctx) => {
      const argv = ['catalog', 'list-channel'];
      pushFlag(argv, '-s', params.source);
      pushFlag(argv, '-d', params.dest);
      if (params.photos_only === true) argv.push('--photos-only');
      if (params.reset === true) argv.push('--reset');
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'export.chat',
    domain: 'export',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Export chat history to JSON, NDJSON, Markdown, or dark-mode HTML.',
    paramsSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Source channel/group title, ID, @username, or t.me link' },
        format: { type: 'string', description: 'Output format', enum: ['json', 'ndjson', 'md', 'html'], default: 'json' },
        range: { type: 'string', description: 'Inclusive ID range like 1-500' },
        with_media: { type: 'boolean', description: 'Also download media attachments into output/media/' },
        members: { type: 'boolean', description: 'Also export member directory' },
        output: { type: 'string', description: 'Output directory' },
        threads: { type: 'number', description: 'Parallel workers for --with-media (1-8)', minimum: 1, maximum: 8 },
      },
      required: ['source'],
      additionalProperties: false,
    },
    validate: buildValidator({
      source: { type: 'string', required: true, maxLen: 200 },
      format: { type: 'string', enumValues: ['json', 'ndjson', 'md', 'html'] },
      range: { type: 'string', pattern: SAFE_RANGE_RE, patternHint: 'start-end' },
      with_media: { type: 'boolean' },
      members: { type: 'boolean' },
      output: { type: 'string', maxLen: 260 },
      threads: { type: 'int', min: 1, max: 8 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram export run', [
        optFlag('-s', p.source),
        optFlag('--format', p.format),
        optFlag('--range', p.range),
        boolFlag('--with-media', p.with_media),
        boolFlag('--members', p.members),
        optFlag('-o', p.output),
        optFlag('--threads', p.threads),
      ]),
    run: async (params, ctx) => {
      const argv = ['export', 'run'];
      pushFlag(argv, '-s', params.source);
      pushFlag(argv, '--format', params.format);
      pushFlag(argv, '--range', params.range);
      if (params.with_media === true) argv.push('--with-media');
      if (params.members === true) argv.push('--members');
      pushFlag(argv, '-o', params.output);
      pushFlag(argv, '--threads', params.threads);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'watch.start',
    domain: 'watch',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Start real-time live mirroring daemon between a source and destination channel.',
    paramsSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Source channel title, ID, @username, or t.me link' },
        dest: { type: 'string', description: 'Destination channel title, ID, @username, or t.me link' },
        topic: { type: 'number', description: 'Optional Forum Topic ID', minimum: 1 },
        rebrand: { type: 'boolean', description: 'Apply caption rebranding rules' },
        sync_list: { type: 'boolean', description: 'Sync linked list channel after each post' },
        ai_filter: { type: 'string', description: 'Optional natural-language Gemini post filter criteria' },
        translate: { type: 'string', description: 'Optional target language to translate captions into' },
      },
      required: ['source', 'dest'],
      additionalProperties: false,
    },
    validate: buildValidator({
      source: { type: 'string', required: true, maxLen: 200 },
      dest: { type: 'string', required: true, maxLen: 200 },
      topic: { type: 'int', min: 1 },
      rebrand: { type: 'boolean' },
      sync_list: { type: 'boolean' },
      ai_filter: { type: 'string', allowShellMeta: true, maxLen: 240 },
      translate: { type: 'string', maxLen: 40 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram watch start', [
        optFlag('-s', p.source),
        optFlag('-d', p.dest),
        optFlag('--topic', p.topic),
        boolFlag('--rebrand', p.rebrand),
        boolFlag('--sync-list', p.sync_list),
        optFlag('--ai-filter', p.ai_filter),
        optFlag('--translate', p.translate),
      ]),
    run: async (params, ctx) => {
      const argv = ['watch', 'start'];
      pushFlag(argv, '-s', params.source);
      pushFlag(argv, '-d', params.dest);
      pushFlag(argv, '--topic', params.topic);
      if (params.rebrand === true) argv.push('--rebrand');
      if (params.sync_list === true) argv.push('--sync-list');
      pushFlag(argv, '--ai-filter', params.ai_filter);
      pushFlag(argv, '--translate', params.translate);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },

  // =========================================================================
  // TIER 3 — DESTRUCTIVE / BULK & ADDITIONAL CORE ACTIONS (gated strictly by riskTier)
  // =========================================================================
  {
    name: 'schedule.list',
    domain: 'schedule',
    riskTier: 'read',
    status: 'core',
    summary: 'List pending scheduled msgs (target="me" default; account="all" fans out).',
    paramsSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Target chat or "me"', default: 'me' },
        account: { type: 'string', description: 'Account selector or "all"' },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      target: { type: 'string', maxLen: 200 },
      account: { type: 'string', maxLen: 120 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram schedule list', [
        optFlag('-t', p.target || 'me'),
        optFlag('--account', p.account),
      ]),
    run: async (params, ctx) => {
      const argv = ['schedule', 'list', '-t', String(params.target || 'me')];
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'group.list',
    domain: 'group',
    riskTier: 'read',
    status: 'core',
    summary: 'List saved contact groups with member counts from SQLite. Read-only.',
    paramsSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    validate: buildValidator({}),
    buildCommand: () => 'mirrorgram group list',
    run: async (_params, ctx) => runCliSubcommandInProcess(['group', 'list'], ctx),
  },
  {
    name: 'group.show',
    domain: 'group',
    riskTier: 'read',
    status: 'core',
    summary: 'Show members and details of a saved contact group from SQLite. Read-only.',
    paramsSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Contact group name' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    validate: buildValidator({
      name: { type: 'string', required: true, maxLen: 120 },
    }),
    buildCommand: (p) => formatFlagPairs('mirrorgram group show', [p.name ? quoteCliArg(String(p.name)) : null]),
    run: async (params, ctx) => runCliSubcommandInProcess(['group', 'show', String(params.name)], ctx),
  },
  {
    name: 'group.create',
    domain: 'group',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Create a new saved contact group in SQLite for broadcast campaigns.',
    paramsSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'New group name' },
        description: { type: 'string', description: 'Optional group description' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    validate: buildValidator({
      name: { type: 'string', required: true, maxLen: 120 },
      description: { type: 'string', maxLen: 300 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram group create', [
        p.name ? quoteCliArg(String(p.name)) : null,
        optFlag('-d', p.description),
      ]),
    run: async (params, ctx) => {
      const argv = ['group', 'create', String(params.name)];
      pushFlag(argv, '-d', params.description);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'group.add',
    domain: 'group',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Add contacts (@usernames, phone numbers, numeric IDs, or recent DM dialogs) to a contact group.',
    paramsSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Existing contact group name' },
        users: { type: 'string', description: 'Comma-separated @usernames, phone numbers, or user IDs' },
        from_dialogs: { type: 'boolean', description: 'Pick contacts from recent private Telegram DMs' },
        mutual: { type: 'boolean', description: 'Restrict dialog contacts to mutual contacts only' },
        account: { type: 'string', description: 'Optional account selector to resolve contacts from' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    validate: buildValidator({
      name: { type: 'string', required: true, maxLen: 120 },
      users: { type: 'string', maxLen: 1000 },
      from_dialogs: { type: 'boolean' },
      mutual: { type: 'boolean' },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram group add', [
        p.name ? quoteCliArg(String(p.name)) : null,
        optFlag('--users', p.users),
        boolFlag('--from-dialogs', p.from_dialogs),
        boolFlag('--mutual', p.mutual),
        optFlag('--account', p.account),
      ]),
    run: async (params, ctx) => {
      const argv = ['group', 'add', String(params.name)];
      pushFlag(argv, '--users', params.users);
      if (params.from_dialogs === true) argv.push('--from-dialogs');
      if (params.mutual === true) argv.push('--mutual');
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'group.remove',
    domain: 'group',
    riskTier: 'destructive',
    status: 'core',
    summary: 'Remove specific members from a saved contact group (dry-run preview recommended).',
    paramsSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Contact group name' },
        users: { type: 'string', description: 'Comma-separated @usernames, phone numbers, or user IDs to remove' },
      },
      required: ['name', 'users'],
      additionalProperties: false,
    },
    validate: buildValidator({
      name: { type: 'string', required: true, maxLen: 120 },
      users: { type: 'string', required: true, maxLen: 1000 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram group remove', [
        p.name ? quoteCliArg(String(p.name)) : null,
        optFlag('--users', p.users),
      ]),
    run: async (params, ctx) => {
      const argv = ['group', 'remove', String(params.name)];
      pushFlag(argv, '--users', params.users);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'schedule.remove',
    domain: 'schedule',
    riskTier: 'destructive',
    status: 'core',
    summary: 'Cancel/delete pending server-side scheduled message IDs for a target chat or Saved Messages ("me").',
    paramsSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Target chat (@username, title, ID, or "me")', default: 'me' },
        id: { type: 'string', description: 'Comma-separated scheduled message IDs to cancel' },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    validate: buildValidator({
      target: { type: 'string', maxLen: 200 },
      id: { type: 'string', required: true, maxLen: 200 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram schedule remove', [
        optFlag('-t', p.target || 'me'),
        optFlag('--id', p.id),
        optFlag('--account', p.account),
      ]),
    run: async (params, ctx) => {
      const argv = ['schedule', 'remove', '-t', String(params.target || 'me')];
      pushFlag(argv, '--id', params.id);
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'ai.index',
    domain: 'ai',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Fetch and index messages from a channel or chat into the local SQLite FTS archive for `ai.ask`.',
    paramsSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Source channel/chat (ID, @username, t.me link, or title)' },
        range: { type: 'string', description: 'Optional message ID range (e.g. 1-500)' },
        limit: { type: 'number', description: 'Max messages to index (default 500)', minimum: 1, maximum: 5000 },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['source'],
      additionalProperties: false,
    },
    validate: buildValidator({
      source: { type: 'string', required: true, maxLen: 200 },
      range: { type: 'string', maxLen: 40 },
      limit: { type: 'int', min: 1, max: 5000 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram ai index', [
        optFlag('-s', p.source),
        optFlag('--range', p.range),
        optFlag('--limit', p.limit),
        optFlag('--account', p.account),
      ]),
    run: async (params, ctx) => {
      const argv = ['ai', 'index'];
      pushFlag(argv, '-s', params.source);
      pushFlag(argv, '--range', params.range);
      pushFlag(argv, '--limit', params.limit);
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'ai.ask',
    domain: 'ai',
    riskTier: 'read',
    status: 'core',
    summary: 'Ask a grounded question over locally indexed Telegram messages stored in SQLite FTS. Read-only.',
    paramsSchema: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'Question to answer from indexed messages' },
        source: { type: 'string', description: 'Optional source channel/chat filter' },
        top_k: { type: 'number', description: 'Max retrieved excerpts (default 12)', minimum: 1, maximum: 50 },
      },
      required: ['question'],
      additionalProperties: false,
    },
    validate: buildValidator({
      question: { type: 'string', required: true, allowShellMeta: true, maxLen: 600 },
      source: { type: 'string', maxLen: 200 },
      top_k: { type: 'int', min: 1, max: 50 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram ai ask', [
        p.question ? quoteCliArg(String(p.question)) : null,
        optFlag('-s', p.source),
        optFlag('--top-k', p.top_k),
      ]),
    run: async (params, ctx) => {
      const argv = ['ai', 'ask', String(params.question)];
      pushFlag(argv, '-s', params.source);
      pushFlag(argv, '--top-k', params.top_k);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'ai.digest',
    domain: 'ai',
    riskTier: 'read',
    status: 'core',
    summary: 'Generate a concise AI digest of unread dialogs or a specific channel/chat (read-only; does not send to Saved Messages).',
    paramsSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Optional specific channel/chat to digest' },
        type: { type: 'string', description: 'Unread dialog filter when source omitted', enum: ['all', 'dm', 'group', 'channel', 'bot'] },
        since: { type: 'string', description: 'Lookback window (e.g. 24h, 7d, 30m, YYYY-MM-DD)' },
        limit: { type: 'number', description: 'Max messages to include (default 150)', minimum: 1, maximum: 500 },
        lang: { type: 'string', description: 'Optional output language' },
        account: { type: 'string', description: 'Optional account selector' },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      source: { type: 'string', maxLen: 200 },
      type: { type: 'string', enumValues: ['all', 'dm', 'group', 'channel', 'bot'] },
      since: { type: 'string', maxLen: 40 },
      limit: { type: 'int', min: 1, max: 500 },
      lang: { type: 'string', maxLen: 60 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram ai digest', [
        optFlag('-s', p.source),
        optFlag('--type', p.type),
        optFlag('--since', p.since),
        optFlag('--limit', p.limit),
        optFlag('--lang', p.lang),
        optFlag('--account', p.account),
      ]),
    run: async (params, ctx) => {
      const argv = ['ai', 'digest'];
      pushFlag(argv, '-s', params.source);
      pushFlag(argv, '--type', params.type);
      pushFlag(argv, '--since', params.since);
      pushFlag(argv, '--limit', params.limit);
      pushFlag(argv, '--lang', params.lang);
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'ai.transcribe',
    domain: 'ai',
    riskTier: 'read',
    status: 'core',
    summary: 'Read-only. Transcribe a voice/audio message from Telegram or a local file using Gemini.',
    paramsSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Source channel/chat for Telegram audio' },
        id: { type: 'number', description: 'Specific message ID to transcribe', minimum: 1 },
        range: { type: 'string', description: 'Optional message range to scan' },
        file: { type: 'string', description: 'Local audio/video file path' },
        language: { type: 'string', description: 'Optional ISO language hint (e.g. en, hi)' },
        format: { type: 'string', description: 'Output format', enum: ['text', 'srt', 'json'] },
        account: { type: 'string', description: 'Optional account selector' },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      source: { type: 'string', maxLen: 200 },
      id: { type: 'int', min: 1 },
      range: { type: 'string', maxLen: 40 },
      file: { type: 'string', maxLen: 260 },
      language: { type: 'string', maxLen: 20 },
      format: { type: 'string', enumValues: ['text', 'srt', 'json'] },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram ai transcribe', [
        optFlag('-s', p.source),
        optFlag('--id', p.id),
        optFlag('--range', p.range),
        optFlag('-f', p.file),
        optFlag('--language', p.language),
        optFlag('--format', p.format),
        optFlag('--account', p.account),
      ]),
    run: async (params, ctx) => {
      const argv = ['ai', 'transcribe'];
      pushFlag(argv, '-s', params.source);
      pushFlag(argv, '--id', params.id);
      pushFlag(argv, '--range', params.range);
      pushFlag(argv, '-f', params.file);
      pushFlag(argv, '--language', params.language);
      pushFlag(argv, '--format', params.format);
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'clean.deleted_accounts_preview',
    domain: 'clean',
    riskTier: 'read',
    status: 'core',
    summary: 'Read-only: count/list ALL deleted-account DMs (up to 500 dialogs) without purging. Use count_only:true for counts.',
    paramsSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: 'Optional account selector' },
        count_only: { type: 'boolean', description: 'Return only {count, found} without listing objects', default: false },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      account: { type: 'string', maxLen: 100 },
      count_only: { type: 'boolean' },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram clean deleted-accounts', [
        optFlag('--account', p.account),
        boolFlag('--count-only', p.count_only),
        '--dry-run',
      ]),
    run: async (params, ctx) => {
      const argv = ['clean', 'deleted-accounts'];
      pushFlag(argv, '--account', params.account);
      if (params.count_only) argv.push('--count-only');
      return runCliSubcommandInProcess(argv, ctx, { forceDryRun: true });
    },
  },
  {
    name: 'clean.my_messages_preview',
    domain: 'clean',
    riskTier: 'read',
    status: 'core',
    summary: 'Read-only. Count and preview your own messages in a chat matching a date/regex WITHOUT deleting anything.',
    paramsSchema: {
      type: 'object',
      properties: {
        chat: { type: 'string', description: 'Target chat title, ID, @username, or "me"' },
        before: { type: 'string', description: 'Match messages strictly before YYYY-MM-DD' },
        match: { type: 'string', description: 'Only match messages matching regex' },
        limit: { type: 'number', description: 'Max messages to scan (1-2000)', default: 500, minimum: 1, maximum: 2000 },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['chat'],
      additionalProperties: false,
    },
    validate: buildValidator({
      chat: { type: 'string', required: true, maxLen: 200 },
      before: { type: 'string', pattern: SAFE_DATE_RE, patternHint: 'YYYY-MM-DD' },
      match: { type: 'string', allowShellMeta: true, maxLen: 200 },
      limit: { type: 'int', min: 1, max: 2000 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram clean my-messages', [
        optFlag('-c', p.chat),
        optFlag('--before', p.before),
        optFlag('--match', p.match),
        optFlag('--limit', p.limit),
        optFlag('--account', p.account),
        '--dry-run',
      ]),
    run: async (params, ctx) => {
      const argv = ['clean', 'my-messages'];
      pushFlag(argv, '-c', params.chat);
      pushFlag(argv, '--before', params.before);
      pushFlag(argv, '--match', params.match);
      pushFlag(argv, '--limit', params.limit);
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx, { forceDryRun: true });
    },
  },
  {
    name: 'clean.my_messages',
    domain: 'clean',
    riskTier: 'destructive',
    status: 'core',
    summary: 'Bulk delete your own messages in a chat before a date or matching a regex (dry-run preview mandatory; ignores -y in AI mode; standalone CLI --yes executes). Does NOT delete specific single IDs (use msg.delete).',
    paramsSchema: {
      type: 'object',
      properties: {
        chat: { type: 'string', description: 'Target chat title, ID, @username, or "me"' },
        before: { type: 'string', description: 'Delete messages strictly before YYYY-MM-DD' },
        match: { type: 'string', description: 'Only match messages matching regex' },
        limit: { type: 'number', description: 'Max messages to scan (1-2000)', default: 500, minimum: 1, maximum: 2000 },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['chat'],
      additionalProperties: false,
    },
    validate: buildValidator({
      chat: { type: 'string', required: true, maxLen: 200 },
      before: { type: 'string', pattern: SAFE_DATE_RE, patternHint: 'YYYY-MM-DD' },
      match: { type: 'string', allowShellMeta: true, maxLen: 200 },
      limit: { type: 'int', min: 1, max: 2000 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram clean my-messages', [
        optFlag('-c', p.chat),
        optFlag('--before', p.before),
        optFlag('--match', p.match),
        optFlag('--limit', p.limit),
        optFlag('--account', p.account),
        '--dry-run',
      ]),
    run: async (params, ctx) => {
      const argv = ['clean', 'my-messages'];
      pushFlag(argv, '-c', params.chat);
      pushFlag(argv, '--before', params.before);
      pushFlag(argv, '--match', params.match);
      pushFlag(argv, '--limit', params.limit);
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'clean.service',
    domain: 'clean',
    riskTier: 'destructive',
    status: 'core',
    summary: 'Bulk remove join/leave/pin service notices in a group or channel (dry-run preview mandatory; ignores -y in AI mode; standalone CLI --yes executes).',
    paramsSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Target channel or group' },
        limit: { type: 'number', description: 'Max messages to scan (1-2000)', default: 500, minimum: 1, maximum: 2000 },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['channel'],
      additionalProperties: false,
    },
    validate: buildValidator({
      channel: { type: 'string', required: true, maxLen: 200 },
      limit: { type: 'int', min: 1, max: 2000 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram clean service', [
        optFlag('-c', p.channel),
        optFlag('--limit', p.limit),
        optFlag('--account', p.account),
        '--dry-run',
      ]),
    run: async (params, ctx) => {
      const argv = ['clean', 'service'];
      pushFlag(argv, '-c', params.channel);
      pushFlag(argv, '--limit', params.limit);
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'clean.deleted_accounts',
    domain: 'clean',
    riskTier: 'destructive',
    status: 'core',
    summary: 'Purge dead DMs with deleted Telegram accounts (dry-run preview mandatory; ignores -y in AI mode; standalone CLI --yes executes).',
    paramsSchema: {
      type: 'object',
      properties: {
        remove_from_groups: { type: 'boolean', description: 'Also remove deleted users from saved contact groups' },
        account: { type: 'string', description: 'Optional account selector' },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      remove_from_groups: { type: 'boolean' },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram clean deleted-accounts', [
        boolFlag('--remove-from-groups', p.remove_from_groups),
        optFlag('--account', p.account),
        '--dry-run',
      ]),
    run: async (params, ctx) => {
      const argv = ['clean', 'deleted-accounts'];
      if (params.remove_from_groups === true) argv.push('--remove-from-groups');
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'broadcast.run',
    domain: 'broadcast',
    riskTier: 'destructive',
    status: 'core',
    summary: 'Send paced, spintax-personalized DM campaign to saved contact groups OR ad-hoc --to recipients (NEVER set group when using ad-hoc --to; dry-run preview mandatory; ignores -y in AI mode; standalone CLI --yes executes). Does NOT send a single DM (use msg.send).',
    paramsSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: 'Comma-separated EXISTING saved contact group names ONLY (omit when using "to")' },
        to: { type: 'string', description: 'Comma-separated @usernames or numeric user IDs for ad-hoc recipients' },
        message: { type: 'string', description: 'Message template' },
        limit: { type: 'number', description: 'Max recipients to send to', minimum: 1, maximum: 500 },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['message'],
      additionalProperties: false,
    },
    validate: buildValidator({
      group: { type: 'string', pattern: SAFE_LIST_RE },
      to: { type: 'string', pattern: SAFE_LIST_RE },
      message: { type: 'string', required: true, allowShellMeta: true, maxLen: 2000 },
      limit: { type: 'int', min: 1, max: 500 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram broadcast run', [
        !p.to ? optFlag('-g', p.group) : null,
        optFlag('--to', p.to),
        optFlag('-m', p.message),
        optFlag('--limit', p.limit),
        optFlag('--account', p.account),
        '--dry-run',
      ]),
    run: async (params, ctx) => {
      const argv = ['broadcast', 'run'];
      if (!params.to) pushFlag(argv, '-g', params.group);
      pushFlag(argv, '--to', params.to);
      pushFlag(argv, '-m', params.message);
      pushFlag(argv, '--limit', params.limit);
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'away.start',
    domain: 'away',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Start cooldown-protected incoming DM auto-responder.',
    paramsSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Auto-reply template' },
        cooldown: { type: 'number', description: 'Cooldown hours per user (1-168)', minimum: 1, maximum: 168 },
        until: { type: 'string', description: 'Auto-stop duration (e.g. 2h) or timestamp' },
        contacts_only: { type: 'boolean', description: 'Reply only to saved contacts' },
      },
      required: ['message'],
      additionalProperties: false,
    },
    validate: buildValidator({
      message: { type: 'string', required: true, allowShellMeta: true, maxLen: 1000 },
      cooldown: { type: 'int', min: 1, max: 168 },
      until: { type: 'string', maxLen: 40 },
      contacts_only: { type: 'boolean' },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram away start', [
        optFlag('-m', p.message),
        optFlag('--cooldown', p.cooldown),
        optFlag('--until', p.until),
        boolFlag('--contacts-only', p.contacts_only),
        '--dry-run',
      ]),
    run: async (params, ctx) => {
      const argv = ['away', 'start'];
      pushFlag(argv, '-m', params.message);
      pushFlag(argv, '--cooldown', params.cooldown);
      pushFlag(argv, '--until', params.until);
      if (params.contacts_only === true) argv.push('--contacts-only');
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'rebrand.toggle',
    domain: 'rebrand',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Enable or disable the rebrand engine and optionally set video cover mode (0=Off, 1=Hybrid, 2=Full).',
    paramsSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'true to enable rebrand engine, false to disable it' },
        cover_mode: { type: 'number', description: 'Video cover mode: 0 (Off), 1 (Hybrid), 2 (Full Video Rebrand)', minimum: 0, maximum: 2 },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      enabled: { type: 'boolean' },
      cover_mode: { type: 'int', min: 0, max: 2 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram rebrand toggle', [
        p.enabled === true ? '--enable' : p.enabled === false ? '--disable' : null,
        p.cover_mode !== undefined ? optFlag('--cover-mode', p.cover_mode) : null,
      ]),
    run: async (params, ctx) => {
      const argv = ['rebrand', 'toggle'];
      if (params.enabled === true) argv.push('--enable');
      else if (params.enabled === false) argv.push('--disable');
      if (params.cover_mode !== undefined) {
        argv.push('--cover-mode', String(params.cover_mode));
      }
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'rebrand.config',
    domain: 'rebrand',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Update rebrand rules (username/link swaps, remove swaps, custom footer, unlisted-link stripping, or cover mode).',
    paramsSchema: {
      type: 'object',
      properties: {
        swap: { type: 'array', items: { type: 'string' }, description: 'Add/update replacement rule(s) as old=new' },
        remove_swap: { type: 'array', items: { type: 'string' }, description: 'Remove existing replacement rule key(s)' },
        footer: { type: 'string', description: 'Custom caption footer text' },
        strip_unlisted: { type: 'boolean', description: 'Strip links not listed in replacements' },
        cover_mode: { type: 'number', description: 'Video cover mode: 0 (Off), 1 (Hybrid), 2 (Full Video Rebrand)', minimum: 0, maximum: 2 },
      },
      additionalProperties: false,
    },
    validate: (raw) => {
      const res = buildValidator({
        swap: { type: 'string[]', allowShellMeta: true, maxItems: 20, maxLen: 300 },
        remove_swap: { type: 'string[]', allowShellMeta: true, maxItems: 20, maxLen: 300 },
        footer: { type: 'string', allowShellMeta: true, maxLen: 1000 },
        strip_unlisted: { type: 'boolean' },
        cover_mode: { type: 'int', min: 0, max: 2 },
      })(raw);
      if (!res.ok) return res;
      const p = res.params;
      const swaps = Array.isArray(p.swap) ? (p.swap as string[]) : [];
      for (const s of swaps) {
        const idx = s.indexOf('=');
        if (idx <= 0) {
          return {
            ok: false,
            error: `Invalid swap rule "${s}". Expected <old=new> (for example @old=@new).`,
          };
        }
      }
      const hasChange =
        swaps.length > 0 ||
        (Array.isArray(p.remove_swap) && p.remove_swap.length > 0) ||
        p.footer !== undefined ||
        p.strip_unlisted !== undefined ||
        p.cover_mode !== undefined;
      if (!hasChange) {
        return {
          ok: false,
          error:
            'Provide at least one rebrand config change (swap, remove_swap, footer, strip_unlisted, or cover_mode).',
        };
      }
      return res;
    },
    buildCommand: (p) => {
      const parts: Array<string | null> = [];
      if (Array.isArray(p.swap)) {
        for (const s of p.swap) parts.push(optFlag('--swap', s));
      }
      if (Array.isArray(p.remove_swap)) {
        for (const r of p.remove_swap) parts.push(optFlag('--remove-swap', r));
      }
      parts.push(optFlag('--footer', p.footer));
      if (p.strip_unlisted !== undefined) {
        parts.push(optFlag('--strip-unlisted', p.strip_unlisted ? 'on' : 'off'));
      }
      if (p.cover_mode !== undefined) {
        parts.push(optFlag('--cover-mode', p.cover_mode));
      }
      return formatFlagPairs('mirrorgram rebrand config', parts);
    },
    run: async (params, ctx) => {
      const argv = ['rebrand', 'config'];
      if (Array.isArray(params.swap)) {
        for (const s of params.swap) pushFlag(argv, '--swap', s);
      }
      if (Array.isArray(params.remove_swap)) {
        for (const r of params.remove_swap) pushFlag(argv, '--remove-swap', r);
      }
      pushFlag(argv, '--footer', params.footer);
      if (params.strip_unlisted !== undefined) {
        pushFlag(argv, '--strip-unlisted', params.strip_unlisted ? 'on' : 'off');
      }
      if (params.cover_mode !== undefined) {
        pushFlag(argv, '--cover-mode', params.cover_mode);
      }
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'schedule.add',
    domain: 'schedule',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Queue a native server-side scheduled message.',
    paramsSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Target chat (@username, title, ID, or "me")' },
        at: { type: 'string', description: 'Delivery time (e.g. +30m, +2h, 2026-12-30 09:00)' },
        message: { type: 'string', description: 'Message text to schedule' },
        account: { type: 'string', description: 'Optional account selector (name, @username, or phone)' },
      },
      required: ['target', 'at', 'message'],
      additionalProperties: false,
    },
    validate: buildValidator({
      target: { type: 'string', required: true, maxLen: 200 },
      at: { type: 'string', required: true, maxLen: 40 },
      message: { type: 'string', required: true, allowShellMeta: true, maxLen: 2000 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram schedule add', [
        optFlag('-t', p.target),
        optFlag('--at', p.at),
        optFlag('-m', p.message),
        optFlag('--account', p.account),
        '--dry-run',
      ]),
    run: async (params, ctx) => {
      const argv = ['schedule', 'add'];
      pushFlag(argv, '-t', params.target);
      pushFlag(argv, '--at', params.at);
      pushFlag(argv, '-m', params.message);
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'note.add',
    domain: 'note',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Push a quick note or file straight to Saved Messages (me).',
    paramsSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Note text to save' },
        file: { type: 'string', description: 'Optional local file path to attach' },
        account: { type: 'string', description: 'Optional account selector (name, @username, or phone)' },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      text: { type: 'string', allowShellMeta: true, maxLen: 2000 },
      file: { type: 'string', maxLen: 260 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram note', [
        p.text ? quoteCliArg(String(p.text)) : null,
        optFlag('--file', p.file),
        optFlag('--account', p.account),
        '--dry-run',
      ]),
    run: async (params, ctx) => {
      const argv = ['note'];
      if (typeof params.text === 'string' && params.text.trim()) argv.push(params.text.trim());
      pushFlag(argv, '--file', params.file);
      pushFlag(argv, '--account', params.account);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'inbox.mark_read',
    domain: 'inbox',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Marks unread chats as read (clears unread badges ONLY). Does NOT read or show message contents—use inbox.unread or msg.read to view messages.',
    paramsSchema: {
      type: 'object',
      properties: {
        channels: { type: 'boolean', description: 'Mark all unread channels as read' },
        bots: { type: 'boolean', description: 'Mark all unread bot chats as read' },
        groups: { type: 'boolean', description: 'Mark all unread groups as read' },
        dms: { type: 'boolean', description: 'Mark all unread private DMs as read' },
        chat: { type: 'string', description: 'Mark a specific chat as read' },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      channels: { type: 'boolean' },
      bots: { type: 'boolean' },
      groups: { type: 'boolean' },
      dms: { type: 'boolean' },
      chat: { type: 'string', maxLen: 200 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram inbox mark-read', [
        boolFlag('--channels', p.channels),
        boolFlag('--bots', p.bots),
        boolFlag('--groups', p.groups),
        boolFlag('--dms', p.dms),
        optFlag('-c', p.chat),
        '--dry-run',
      ]),
    run: async (params, ctx) => {
      const argv = ['inbox', 'mark-read'];
      if (params.channels === true) argv.push('--channels');
      if (params.bots === true) argv.push('--bots');
      if (params.groups === true) argv.push('--groups');
      if (params.dms === true) argv.push('--dms');
      pushFlag(argv, '-c', params.chat);
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'inbox.mute',
    domain: 'inbox',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Mute or unmute one chat, multiple dialogs (peers), or inactive chats safely via notifications settings.',
    paramsSchema: {
      type: 'object',
      properties: {
        inactive: { type: 'string', description: 'Mute chats inactive longer than duration (e.g. 30d, 12h)' },
        chat: { type: 'string', description: 'Specific chat title, ID, @username, or t.me link' },
        peers: { type: 'array', items: { type: 'string' }, description: 'Batch list of dialog IDs, @usernames, or titles to mute/unmute' },
        unmute: { type: 'boolean', description: 'Unmute instead of muting' },
        account: { type: 'string', description: 'Optional account selector' },
      },
      additionalProperties: false,
    },
    validate: (raw) => {
      if (raw && typeof raw === 'object' && 'peers' in (raw as Record<string, unknown>)) {
        const rawPeers = (raw as Record<string, unknown>).peers;
        if (Array.isArray(rawPeers) && rawPeers.filter((x) => typeof x === 'string' && x.trim().length > 0).length === 0) {
          return { ok: false, error: 'Argument "peers" cannot be empty.' };
        }
      }
      return buildValidator({
        inactive: { type: 'string', pattern: SAFE_DURATION_RE, patternHint: 'e.g. 30d, 12h' },
        chat: { type: 'string', maxLen: 200 },
        peers: { type: 'string[]', maxItems: 50, maxLen: 200 },
        unmute: { type: 'boolean' },
        account: { type: 'string', maxLen: 100 },
      })(raw);
    },
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram inbox mute', [
        optFlag('--inactive', p.inactive),
        optFlag('-c', p.chat),
        Array.isArray(p.peers) ? optFlag('--peers', p.peers.join(',')) : optFlag('--peers', p.peers),
        boolFlag('--unmute', p.unmute),
        '--dry-run',
      ]),
    run: async (params, ctx) => {
      if (Array.isArray(params.peers) && params.peers.length > 0) {
        return mutePeersInAccount(params, ctx.pool, ctx.dryRun);
      }
      const argv = ['inbox', 'mute'];
      pushFlag(argv, '--inactive', params.inactive);
      pushFlag(argv, '-c', params.chat);
      if (params.unmute === true) argv.push('--unmute');
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'channel.import',
    domain: 'channel',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Add/import existing Telegram channel(s) from account dialogs or register ONE channel manually by ID, @username, or t.me link.',
    paramsSchema: {
      type: 'object',
      properties: {
        manual: { type: 'string', description: 'Optional -100 ID, raw ID, @username, or t.me link for single manual registration' },
        role: { type: 'string', description: 'Role to assign', enum: ['source', 'dest'] },
        account: { type: 'string', description: 'Optional account phone, @username, or name' },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      manual: { type: 'string', isTarget: true, maxLen: 200 },
      role: { type: 'string', enumValues: ['source', 'dest'] },
      account: { type: 'string', maxLen: 80 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram channel import', [
        typeof p.manual === 'string' && !isPlaceholderValue(p.manual)
          ? optFlag('--manual', p.manual)
          : null,
        optFlag('--role', p.role),
        optFlag('--account', p.account),
      ]),
    run: async (params, ctx) => {
      const argv = ['channel', 'import'];
      if (typeof params.manual === 'string' && params.manual.trim()) {
        argv.push('--manual', params.manual.trim());
      }
      if (params.role === 'source' || params.role === 'dest') {
        argv.push('--role', params.role);
      }
      if (typeof params.account === 'string' && params.account.trim()) {
        argv.push('--account', params.account.trim());
      }
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'channel.create',
    domain: 'channel',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Auto-create 1–20 new backup broadcast channels (+ optional list catalog channels) and promote other accounts to Co-Admin.',
    paramsSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Base title for new backup channel(s)' },
        source: { type: 'string', description: 'Optional source channel to clone naming/avatar from' },
        count: { type: 'number', description: 'Number of backup channels to create (1-20)', default: 1 },
        with_list: { type: 'boolean', description: 'Also create matching "<Title> list" image catalog channels' },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      title: { type: 'string', maxLen: 120 },
      source: { type: 'string', isTarget: true, maxLen: 200 },
      count: { type: 'int', min: 1, max: 20 },
      with_list: { type: 'boolean' },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram channel create', [
        optFlag('--title', p.title),
        optFlag('--source', p.source),
        optFlag('--count', p.count),
        boolFlag('--with-list', p.with_list),
      ]),
    run: async (params, ctx) => {
      const argv = ['channel', 'create'];
      if (typeof params.title === 'string' && params.title.trim()) {
        argv.push('--title', params.title.trim());
      }
      if (typeof params.source === 'string' && params.source.trim()) {
        argv.push('--source', params.source.trim());
      }
      if (typeof params.count === 'number') {
        argv.push('--count', String(params.count));
      }
      if (params.with_list === true) {
        argv.push('--with-list');
      }
      return runCliSubcommandInProcess(argv, ctx);
    },
  },
  {
    name: 'channel.repair',
    domain: 'channel',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Repairs Telegram access_hash / cached channel metadata or toggles role for ONE specific existing saved channel (requires non-empty target). Does NOT update, upgrade, or repair the MirrorGram CLI app itself—use update.check / update.apply for CLI updates.',
    paramsSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Saved channel title, ID, or @username' },
        toggle_role: { type: 'boolean', description: 'Switch role between SOURCE and DESTINATION' },
      },
      required: ['channel'],
      additionalProperties: false,
    },
    validate: buildValidator({
      channel: { type: 'string', required: true, isTarget: true, maxLen: 200 },
      toggle_role: { type: 'boolean' },
    }),
    buildCommand: (p) =>
      typeof p.channel === 'string' && !isPlaceholderValue(p.channel)
        ? formatFlagPairs('mirrorgram channel repair', [
            quoteCliArg(p.channel),
            boolFlag('--toggle-role', p.toggle_role),
            '--dry-run',
          ])
        : 'mirrorgram channel repair --help',
    run: async (params, ctx) => {
      const argv = ['channel', 'repair', String(params.channel)];
      if (params.toggle_role === true) argv.push('--toggle-role');
      return runCliSubcommandInProcess(argv, ctx);
    },
  },

  // =========================================================================
  // ATOMIC "LEGO BRICK" PRIMITIVES (Tier 1 read / Tier 2 confirm / Tier 3 destructive)
  // =========================================================================
  {
    name: 'chat.resolve',
    domain: 'chat',
    riskTier: 'read',
    status: 'core',
    summary: 'Fuzzy-resolve a person/DM, @username, group, channel, or "me" (Saved Messages) into cached peer metadata ONLY (does NOT inspect/search messages; use msg.search or msg.read).',
    paramsSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Name, @username, numeric ID, t.me link, or "me"' },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    outputsSchema: {
      peer: { type: 'string', description: 'Resolved canonical peer ID or "me"' },
      peerId: { type: 'string', description: 'Resolved peer ID' },
      title: { type: 'string', description: 'Display name or title' },
      username: { type: 'string', description: '@username if available' },
      type: { type: 'string', description: 'user | group | channel | me' },
      noforwards: { type: 'boolean', description: 'True when chat restricts native forwarding (requires relay bridge)' },
    },
    validate: buildValidator({
      query: { type: 'string', required: true, maxLen: 200 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram chat resolve', [
        optFlag('-q', p.query),
        optFlag('--account', p.account),
      ]),
    run: async (params, ctx) => {
      const r = await resolvePeerRecord(String(params.query), ctx.pool, {
        account: typeof params.account === 'string' ? params.account : undefined,
      });
      return {
        peer: r.peer,
        peerId: r.peerId,
        accessHashCached: r.accessHashCached,
        title: r.title,
        username: r.username,
        type: r.type,
        noforwards: Boolean(r.noforwards),
      };
    },
  },
  {
    name: 'msg.search',
    domain: 'msg',
    riskTier: 'read',
    status: 'core',
    summary: 'Search msgs (pass queries[] for 2-4 keywords in 1 call; account="all"/accounts[] fans out).',
    paramsSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Peer ID, @user, title, or "me"' },
        q: { type: 'string', description: 'Keyword query' },
        queries: { type: 'array', items: { type: 'string' }, description: '2-4 fallback queries in 1 call' },
        from: { type: 'string', description: 'Sender filter' },
        types: { type: 'array', items: { type: 'string' }, description: 'Media types' },
        ext: { type: 'array', items: { type: 'string' }, description: 'Extensions e.g. .pdf' },
        after: { type: 'string', description: 'YYYY-MM-DD' },
        before: { type: 'string', description: 'YYYY-MM-DD' },
        limit: { type: 'number', description: '1-50', default: 20, minimum: 1, maximum: 50 },
        account: { type: 'string', description: 'Account selector or "all"' },
        accounts: { type: 'array', items: { type: 'string' }, description: 'Multiple accounts to fan out' },
      },
      required: ['peer'],
      additionalProperties: false,
    },
    outputsSchema: {
      ids: { type: 'number[]', description: 'Matched IDs' },
      count: { type: 'number', description: 'Match count' },
      peer: { type: 'string', description: 'Resolved peer' },
    },
    validate: buildValidator({
      peer: { type: 'string', required: true, maxLen: 200 },
      q: { type: 'string', maxLen: 160 },
      queries: { type: 'string[]', maxItems: 4, maxLen: 120 },
      from: { type: 'string', maxLen: 120 },
      types: { type: 'string[]', maxItems: 10, maxLen: 20, enumValues: ['doc', 'document', 'file', 'pdf', 'photo', 'image', 'video', 'audio', 'music', 'voice', 'gif', 'animation', 'text'] },
      ext: { type: 'string[]', maxItems: 10, maxLen: 16, pattern: /^\.?[A-Za-z0-9]+$/, patternHint: 'e.g. .pdf or mp4' },
      after: { type: 'string', pattern: SAFE_DATE_RE, patternHint: 'YYYY-MM-DD' },
      before: { type: 'string', pattern: SAFE_DATE_RE, patternHint: 'YYYY-MM-DD' },
      limit: { type: 'int', min: 1, max: 50 },
      account: { type: 'string', maxLen: 120 },
      accounts: { type: 'string[]', maxItems: 12, maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram msg search', [
        optFlag('-p', p.peer),
        optFlag('-q', p.q),
        optFlag('--from', p.from),
        Array.isArray(p.types) ? optFlag('--types', p.types.join(',')) : optFlag('--types', p.types),
        Array.isArray(p.ext) ? optFlag('--ext', p.ext.join(',')) : optFlag('--ext', p.ext),
        optFlag('--after', p.after),
        optFlag('--before', p.before),
        optFlag('--limit', p.limit),
        optFlag('--account', p.account),
      ]),
    run: async (params, ctx) => searchMessagesInPeer(params, ctx.pool),
  },
  {
    name: 'msg.read',
    domain: 'msg',
    riskTier: 'read',
    status: 'core',
    summary: 'Read specific IDs/fromId/latest N msgs. Set aggregate_only:true for type counts without previews.',
    paramsSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Peer ID, @user, title, or "me"' },
        ids: { type: 'array', items: { type: 'number' }, description: 'IDs (max 25)' },
        fromId: { type: 'number', description: 'Start ID (inclusive)', minimum: 1 },
        limit: { type: 'number', description: '1-25 (up to 100 if aggregate_only)', default: 10, minimum: 1, maximum: 100 },
        aggregate_only: { type: 'boolean', description: 'Return {total, by_type, date_range} only', default: false },
        account: { type: 'string', description: 'Account selector' },
      },
      required: ['peer'],
      additionalProperties: false,
    },
    outputsSchema: {
      ids: { type: 'number[]', description: 'Fetched IDs' },
      count: { type: 'number', description: 'Message count' },
      peer: { type: 'string', description: 'Resolved peer' },
    },
    validate: buildValidator({
      peer: { type: 'string', required: true, maxLen: 200 },
      ids: { type: 'int[]', min: 1, maxItems: 25 },
      fromId: { type: 'int', min: 1 },
      limit: { type: 'int', min: 1, max: 100 },
      aggregate_only: { type: 'boolean' },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram msg read', [
        optFlag('-p', p.peer),
        Array.isArray(p.ids) ? optFlag('--ids', p.ids.join(',')) : optFlag('--ids', p.ids),
        optFlag('--from-id', p.fromId),
        optFlag('--limit', p.limit),
      ]),
    run: async (params, ctx) => readMessagesInPeer(params, ctx.pool),
  },
  {
    name: 'msg.scan_range',
    domain: 'msg',
    riskTier: 'read',
    status: 'core',
    summary: 'Scan <=500 msgs from fromId for exact totalSizeBinary, countsByType, largestItems, boundaries. Use aggregate_only:true for stats only.',
    paramsSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Peer ID, @user, title, or "me"' },
        fromId: { type: 'number', description: 'Start ID (inclusive)', minimum: 1 },
        toId: { type: 'number', description: 'End ID (inclusive)', minimum: 1 },
        direction: { type: 'string', enum: ['forward', 'backward'], description: 'Scan direction', default: 'forward' },
        maxMessages: { type: 'number', description: '1-500', default: 250, minimum: 1, maximum: 500 },
        aggregate_only: { type: 'boolean', description: 'Return compact counts/date/size only', default: false },
        stopOn: { type: 'array', items: { type: 'string' }, description: 'Stop markers' },
        account: { type: 'string', description: 'Account selector' },
      },
      required: ['peer', 'fromId'],
      additionalProperties: false,
    },
    outputsSchema: {
      peer: { type: 'string', description: 'Resolved peer' },
      title: { type: 'string', description: 'Peer title' },
      totalFetched: { type: 'number', description: 'Messages inspected' },
      totalSizeBytes: { type: 'string', description: 'Exact bytes' },
      totalSizeBinary: { type: 'string', description: 'Binary total size' },
      mediaCount: { type: 'number', description: 'Media count' },
      boundaryIds: { type: 'number[]', description: 'Boundary IDs' },
    },
    validate: buildValidator({
      peer: { type: 'string', required: true, maxLen: 200 },
      fromId: { type: 'int', required: true, min: 1 },
      toId: { type: 'int', min: 1 },
      direction: { type: 'string', enumValues: ['forward', 'backward'], maxLen: 16 },
      maxMessages: { type: 'int', min: 1, max: 500 },
      aggregate_only: { type: 'boolean' },
      stopOn: { type: 'string[]', maxItems: 10, maxLen: 30 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram msg scan-range', [
        optFlag('-p', p.peer),
        optFlag('--from', p.fromId),
        optFlag('--to', p.toId),
        optFlag('--direction', p.direction),
        optFlag('--max', p.maxMessages),
        Array.isArray(p.stopOn) ? optFlag('--stop-on', p.stopOn.join(',')) : optFlag('--stop-on', p.stopOn),
      ]),
    run: async (params, ctx) => scanMessageRangeInPeer(params, ctx.pool),
  },
  {
    name: 'msg.find_boundary',
    domain: 'msg',
    riskTier: 'read',
    status: 'core',
    summary: 'Find where a course/series ends locally (up to 2,000 msgs) without dumping posts. Returns {start_id, end_id, total_posts, total_videos, totalSizeBytes, totalSizeBinary, totalSizeDecimal, countsByType, boundaryReason, boundaryId, noforwards, sample_first, sample_last, next_topic_preview}.',
    paramsSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Peer ID, @user, or title' },
        fromId: { type: 'number', description: 'Course start msg ID (canonical)', minimum: 1 },
        start_id: { type: 'number', description: 'Alias for fromId (normalized to fromId)', minimum: 1 },
        query: { type: 'string', description: 'Optional course title search if fromId omitted' },
        anchor: { type: 'string', description: 'Optional course title anchor text' },
        maxMessages: { type: 'number', description: '20-2000 (default 1000)', default: 1000, minimum: 20, maximum: 2000 },
        account: { type: 'string', description: 'Account selector (canonical phone, @username, or user ID)' },
      },
      required: ['peer'],
      additionalProperties: false,
    },
    outputsSchema: {
      start_id: { type: 'number', description: 'First post ID' },
      end_id: { type: 'number', description: 'Last post ID' },
      total_posts: { type: 'number', description: 'Total course posts' },
      total_videos: { type: 'number', description: 'Total course videos' },
      total_size_mb: { type: 'number', description: 'Exact MB size' },
      totalSizeBytes: { type: 'string', description: 'Exact total bytes' },
      totalSizeBinary: { type: 'string', description: 'Formatted binary size (MiB/GiB)' },
      totalSizeDecimal: { type: 'string', description: 'Formatted decimal size (MB/GB)' },
      boundaryReason: { type: 'string', description: 'Why the boundary stopped' },
      boundaryId: { type: 'number', description: 'Boundary marker post ID when found' },
      noforwards: { type: 'boolean', description: 'True when source restricts native forwarding (use relay)' },
    },
    validate: (rawParams) => {
      let preprocessed: unknown = rawParams;
      if (isPlainObject(rawParams)) {
        const copy: Record<string, unknown> = { ...rawParams };
        if (copy.start_id !== undefined) {
          if (copy.fromId === undefined) copy.fromId = copy.start_id;
          delete copy.start_id;
        }
        preprocessed = copy;
      }
      return buildValidator({
        peer: { type: 'string', required: true, maxLen: 200 },
        fromId: { type: 'int', min: 1 },
        query: { type: 'string', maxLen: 160 },
        anchor: { type: 'string', maxLen: 160 },
        maxMessages: { type: 'int', min: 20, max: 2000 },
        account: { type: 'string', maxLen: 100 },
      })(preprocessed);
    },
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram msg scan-range', [
        optFlag('-p', p.peer),
        optFlag('--from', p.fromId ?? p.start_id),
        optFlag('--max', p.maxMessages ?? 500),
      ]),
    run: async (params, ctx) => findCourseBoundaryInPeer(params, ctx.pool),
  },
  {
    name: 'member.list',
    domain: 'chat',
    riskTier: 'read',
    status: 'core',
    summary: 'List accessible participants of a group/channel (compact cap <=50 + total count).',
    paramsSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Group/channel ID, @username, or title' },
        q: { type: 'string', description: 'Optional search filter' },
        limit: { type: 'number', description: 'Max members (1-50)', default: 25, minimum: 1, maximum: 50 },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['peer'],
      additionalProperties: false,
    },
    outputsSchema: {
      count: { type: 'number', description: 'Returned members count' },
      total: { type: 'number', description: 'Total reported members' },
      ids: { type: 'string[]', description: 'Member user IDs' },
    },
    validate: buildValidator({
      peer: { type: 'string', required: true, maxLen: 200 },
      q: { type: 'string', maxLen: 100 },
      limit: { type: 'int', min: 1, max: 50 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram chat members', [
        optFlag('-p', p.peer),
        optFlag('-q', p.q),
        optFlag('--limit', p.limit),
      ]),
    run: async (params, ctx) => listMembersInPeer(params, ctx.pool),
  },
  {
    name: 'update.check',
    domain: 'update',
    riskTier: 'read',
    status: 'core',
    summary: 'Check GitHub Releases for a newer MirrorGram CLI version (read-only).',
    paramsSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    outputsSchema: {
      latest_version: { type: 'string', description: 'Latest release version' },
      update_available: { type: 'boolean', description: 'Whether an update is available' },
    },
    validate: buildValidator({}),
    buildCommand: () => 'mirrorgram update --check',
    run: async (_params, ctx) => {
      const version = typeof packageJson?.version === 'string' ? packageJson.version : '1.0.0';
      return await runSelfUpdate({
        currentVersion: version,
        checkOnly: true,
        progress: ctx.globalOpts.json
          ? false
          : { json: ctx.globalOpts.json, color: ctx.globalOpts.color, noAnim: ctx.globalOpts.noAnim },
      });
    },
  },
  {
    name: 'msg.send',
    domain: 'msg',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Send one immediate text message (optional reply_to or local file) to a single resolved peer. Does NOT send bulk campaigns (use broadcast.run).',
    paramsSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient peer ID, @username, name, or "me"' },
        text: { type: 'string', description: 'Message text or caption' },
        reply_to: { type: 'number', description: 'Optional message ID to reply to', minimum: 1 },
        file: { type: 'string', description: 'Optional local file path to attach' },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['to'],
      additionalProperties: false,
    },
    outputsSchema: {
      id: { type: 'number', description: 'Sent message ID' },
      peer: { type: 'string', description: 'Recipient peer ID' },
    },
    validate: buildValidator({
      to: { type: 'string', required: true, maxLen: 200 },
      text: { type: 'string', allowShellMeta: true, maxLen: 4000 },
      reply_to: { type: 'int', min: 1 },
      file: { type: 'string', maxLen: 260 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram msg send', [
        optFlag('-t', p.to),
        optFlag('-m', p.text),
        optFlag('--reply-to', p.reply_to),
        optFlag('--file', p.file),
      ]),
    run: async (params, ctx) => sendMessageToPeer(params, ctx.pool, ctx.dryRun),
  },
  {
    name: 'msg.forward',
    domain: 'msg',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Forward or copy (drop_author:true) specific message IDs between peers (including "me"). Automatically falls back to protected-content download & re-upload relay when source restricts forwarding (noforwards).',
    paramsSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Source peer ID, @username, title, or "me"' },
        to: { type: 'string', description: 'Destination peer ID, @username, title, or "me"' },
        ids: { type: 'array', items: { type: 'number' }, description: 'Message IDs to forward' },
        drop_author: { type: 'boolean', description: 'Copy without forwarded-from header' },
        relay_fallback: { type: 'boolean', description: 'Auto-switch to download & re-upload relay on noforwards/CHAT_FORWARDS_RESTRICTED (default true)' },
        rebrand: { type: 'boolean', description: 'Apply active rebrand_rules.json when relaying' },
        no_rebrand: { type: 'boolean', description: 'Disable rebrand_rules.json when relaying' },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['from', 'to', 'ids'],
      additionalProperties: false,
    },
    outputsSchema: {
      ids: { type: 'number[]', description: 'Forwarded/relayed message IDs' },
      count: { type: 'number', description: 'Number of requested messages' },
      from: { type: 'string', description: 'Source peer ID' },
      fromTitle: { type: 'string', description: 'Source chat title' },
      to: { type: 'string', description: 'Destination peer ID' },
      toTitle: { type: 'string', description: 'Destination chat title' },
      method: { type: 'string', description: 'native | relay' },
      relayReason: { type: 'string', description: 'noforwards when relayed' },
      relayedCount: { type: 'number', description: 'Messages relayed via download & re-upload' },
      failedCount: { type: 'number', description: 'Messages that failed to relay' },
    },
    validate: buildValidator({
      from: { type: 'string', required: true, maxLen: 200 },
      to: { type: 'string', required: true, maxLen: 200 },
      ids: { type: 'int[]', required: true, min: 1, maxItems: 50 },
      drop_author: { type: 'boolean' },
      relay_fallback: { type: 'boolean' },
      rebrand: { type: 'boolean' },
      no_rebrand: { type: 'boolean' },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram msg forward', [
        optFlag('--from', p.from),
        optFlag('--to', p.to),
        Array.isArray(p.ids) ? optFlag('--ids', p.ids.join(',')) : optFlag('--ids', p.ids),
        boolFlag('--drop-author', p.drop_author),
        boolFlag('--rebrand', p.rebrand),
        boolFlag('--no-rebrand', p.no_rebrand),
        boolFlag('--no-relay-fallback', p.relay_fallback === false),
        optFlag('--account', p.account),
      ]),
    run: async (params, ctx) => forwardMessagesBetweenPeers(params, ctx.pool, ctx.dryRun),
  },
  {
    name: 'msg.edit',
    domain: 'msg',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Edit text or caption of an outgoing/permitted message.',
    paramsSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Peer ID, @username, title, or "me"' },
        id: { type: 'number', description: 'Message ID to edit', minimum: 1 },
        text: { type: 'string', description: 'New message text/caption' },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['peer', 'id', 'text'],
      additionalProperties: false,
    },
    outputsSchema: {
      id: { type: 'number', description: 'Edited message ID' },
      peer: { type: 'string', description: 'Resolved peer ID' },
    },
    validate: buildValidator({
      peer: { type: 'string', required: true, maxLen: 200 },
      id: { type: 'int', required: true, min: 1 },
      text: { type: 'string', required: true, allowShellMeta: true, maxLen: 4000 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram msg edit', [
        optFlag('-p', p.peer),
        optFlag('--id', p.id),
        optFlag('-m', p.text),
      ]),
    run: async (params, ctx) => editMessageInPeer(params, ctx.pool, ctx.dryRun),
  },
  {
    name: 'msg.pin',
    domain: 'msg',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Pin or unpin a specific message ID inside a peer.',
    paramsSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Peer ID, @username, title, or "me"' },
        id: { type: 'number', description: 'Message ID to pin/unpin', minimum: 1 },
        unpin: { type: 'boolean', description: 'Unpin instead of pin' },
        silent: { type: 'boolean', description: 'Pin silently (default true)', default: true },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['peer', 'id'],
      additionalProperties: false,
    },
    outputsSchema: {
      id: { type: 'number', description: 'Pinned message ID' },
      peer: { type: 'string', description: 'Resolved peer ID' },
    },
    validate: buildValidator({
      peer: { type: 'string', required: true, maxLen: 200 },
      id: { type: 'int', required: true, min: 1 },
      unpin: { type: 'boolean' },
      silent: { type: 'boolean' },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram msg pin', [
        optFlag('-p', p.peer),
        optFlag('--id', p.id),
        boolFlag('--unpin', p.unpin),
      ]),
    run: async (params, ctx) => pinMessageInPeer(params, ctx.pool, ctx.dryRun),
  },
  {
    name: 'msg.react',
    domain: 'msg',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Add or clear a reaction emoji on a message ID.',
    paramsSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Peer ID, @username, title, or "me"' },
        id: { type: 'number', description: 'Message ID', minimum: 1 },
        emoji: { type: 'string', description: 'Reaction emoji (empty string clears reaction)' },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['peer', 'id'],
      additionalProperties: false,
    },
    outputsSchema: {
      id: { type: 'number', description: 'Reacted message ID' },
      peer: { type: 'string', description: 'Resolved peer ID' },
    },
    validate: buildValidator({
      peer: { type: 'string', required: true, maxLen: 200 },
      id: { type: 'int', required: true, min: 1 },
      emoji: { type: 'string', maxLen: 16 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram msg react', [
        optFlag('-p', p.peer),
        optFlag('--id', p.id),
        optFlag('--emoji', p.emoji),
      ]),
    run: async (params, ctx) => reactToMessageInPeer(params, ctx.pool, ctx.dryRun),
  },
  {
    name: 'chat.unread_flag',
    domain: 'chat',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Manually mark a dialog unread (or clear the unread flag). Does NOT list incoming messages (use inbox.unread) or bulk-mark chats read (use inbox.mark_read).',
    paramsSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Peer ID, @username, or title' },
        unread: { type: 'boolean', description: 'true=mark unread, false=clear flag', default: true },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['peer'],
      additionalProperties: false,
    },
    outputsSchema: {
      peer: { type: 'string', description: 'Resolved peer ID' },
      unread: { type: 'boolean', description: 'Applied unread flag' },
    },
    validate: buildValidator({
      peer: { type: 'string', required: true, maxLen: 200 },
      unread: { type: 'boolean' },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram chat unread-flag', [
        optFlag('-p', p.peer),
        p.unread === false ? '--read' : '--unread',
      ]),
    run: async (params, ctx) => setDialogUnreadFlag(params, ctx.pool, ctx.dryRun),
  },
  {
    name: 'chat.audit_dialogs',
    domain: 'chat',
    riskTier: 'read',
    status: 'core',
    summary: 'Audit joined dialogs for noisy/high-unread/inactive chats (account="all"/accounts[] fans out). Marks isSavedInDb.',
    paramsSchema: {
      type: 'object',
      properties: {
        account: { type: 'string', description: 'Account selector or "all"' },
        accounts: { type: 'array', items: { type: 'string' }, description: 'Multiple accounts to fan out' },
        filter: { type: 'string', enum: ['all', 'channels', 'groups', 'bots', 'dms'], description: 'Category', default: 'channels' },
        sortBy: { type: 'string', enum: ['noise', 'unread', 'activity', 'inactive'], description: 'Ranking', default: 'noise' },
        includeArchived: { type: 'boolean', description: 'Include archived', default: false },
        unmutedOnly: { type: 'boolean', description: 'Unmuted only', default: false },
        minUnread: { type: 'number', description: 'Min unread', minimum: 0 },
        sampleActivity: { type: 'boolean', description: 'Estimate posts/day', default: true },
        limit: { type: 'number', description: '1-100', default: 25, minimum: 1, maximum: 100 },
      },
      additionalProperties: false,
    },
    outputsSchema: {
      totalScanned: { type: 'number', description: 'Dialogs scanned' },
      unmutedNoisyCount: { type: 'number', description: 'Noisy unmuted' },
      highUnreadCount: { type: 'number', description: '>=50 unread' },
      inactiveCount: { type: 'number', description: 'Inactive >=30d' },
      archivedCount: { type: 'number', description: 'Archived' },
    },
    validate: buildValidator({
      account: { type: 'string', maxLen: 120 },
      accounts: { type: 'string[]', maxItems: 12, maxLen: 100 },
      filter: { type: 'string', enumValues: ['all', 'channels', 'groups', 'bots', 'dms'], maxLen: 16 },
      sortBy: { type: 'string', enumValues: ['noise', 'unread', 'activity', 'inactive'], maxLen: 16 },
      includeArchived: { type: 'boolean' },
      unmutedOnly: { type: 'boolean' },
      minUnread: { type: 'int', min: 0, max: 1_000_000 },
      sampleActivity: { type: 'boolean' },
      limit: { type: 'int', min: 1, max: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram chat audit-dialogs', [
        optFlag('--filter', p.filter),
        optFlag('--sort', p.sortBy),
        boolFlag('--include-archived', p.includeArchived),
        boolFlag('--unmuted-only', p.unmutedOnly),
        optFlag('--min-unread', p.minUnread),
        optFlag('--limit', p.limit),
      ]),
    run: async (params, ctx) => auditDialogsInAccount(params, ctx.pool),
  },
  {
    name: 'chat.archive',
    domain: 'chat',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Archive (folderId: 1) or unarchive (folderId: 0) one or more dialogs via folders.editPeerFolders.',
    paramsSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Single peer ID, @username, or title' },
        peers: { type: 'array', items: { type: 'string' }, description: 'Batch list of peer IDs, @usernames, or titles' },
        archive: { type: 'boolean', description: 'true=archive (folderId 1), false=unarchive (folderId 0)', default: true },
        account: { type: 'string', description: 'Optional account selector' },
      },
      additionalProperties: false,
    },
    outputsSchema: {
      folder_id: { type: 'number', description: 'Assigned folder ID (1 or 0)' },
      updated: { type: 'number', description: 'Number of dialogs updated' },
    },
    validate: (raw) => {
      const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const hasPeersKey = 'peers' in obj;
      const validPeersArr = Array.isArray(obj.peers)
        ? obj.peers.filter((x) => typeof x === 'string' && x.trim().length > 0)
        : [];
      const hasPeer = typeof obj.peer === 'string' && obj.peer.trim().length > 0;
      if (hasPeersKey && Array.isArray(obj.peers) && validPeersArr.length === 0) {
        return { ok: false, error: 'Argument "peers" cannot be empty.' };
      }
      if (!hasPeer && validPeersArr.length === 0) {
        return { ok: false, error: 'Provide either "peer" or a non-empty "peers" array.' };
      }
      return buildValidator({
        peer: { type: 'string', maxLen: 200 },
        peers: { type: 'string[]', maxItems: 50, maxLen: 200 },
        archive: { type: 'boolean' },
        account: { type: 'string', maxLen: 100 },
      })(raw);
    },
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram chat archive', [
        optFlag('-p', p.peer),
        Array.isArray(p.peers) ? optFlag('--peers', p.peers.join(',')) : optFlag('--peers', p.peers),
        p.archive === false ? '--unarchive' : '--archive',
        '--dry-run',
      ]),
    run: async (params, ctx) => archivePeersInAccount(params, ctx.pool, ctx.dryRun),
  },
  {
    name: 'chat.folder',
    domain: 'chat',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Archive/unarchive (folder_id: 1 or 0) or move one or more peers to a Telegram folder ID.',
    paramsSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Peer ID, @username, or title' },
        peers: { type: 'array', items: { type: 'string' }, description: 'Batch list of peer IDs, @usernames, or titles' },
        folder_id: { type: 'number', description: '0=main/unarchive, 1=archive', default: 1, minimum: 0, maximum: 255 },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['folder_id'],
      additionalProperties: false,
    },
    outputsSchema: {
      folder_id: { type: 'number', description: 'Assigned folder ID' },
      updated: { type: 'number', description: 'Number of dialogs updated' },
    },
    validate: (raw) => {
      const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      const validPeersArr = Array.isArray(obj.peers)
        ? obj.peers.filter((x) => typeof x === 'string' && x.trim().length > 0)
        : [];
      const hasPeer = typeof obj.peer === 'string' && obj.peer.trim().length > 0;
      if ('peers' in obj && Array.isArray(obj.peers) && validPeersArr.length === 0) {
        return { ok: false, error: 'Argument "peers" cannot be empty.' };
      }
      if (!hasPeer && validPeersArr.length === 0) {
        return { ok: false, error: 'Provide either "peer" or a non-empty "peers" array.' };
      }
      return buildValidator({
        peer: { type: 'string', maxLen: 200 },
        peers: { type: 'string[]', maxItems: 50, maxLen: 200 },
        folder_id: { type: 'int', required: true, min: 0, max: 255 },
        account: { type: 'string', maxLen: 100 },
      })(raw);
    },
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram chat folder', [
        optFlag('-p', p.peer),
        Array.isArray(p.peers) ? optFlag('--peers', p.peers.join(',')) : optFlag('--peers', p.peers),
        optFlag('--folder-id', p.folder_id),
      ]),
    run: async (params, ctx) => setPeersFolderId(params, ctx.pool, ctx.dryRun),
  },
  {
    name: 'chat.join',
    domain: 'chat',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Join a public @username channel/group or private t.me/+ invite hash.',
    paramsSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: '@username, public t.me link, or private invite hash/link' },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['target'],
      additionalProperties: false,
    },
    outputsSchema: {
      peer: { type: 'string', description: 'Joined peer ID' },
      peerId: { type: 'string', description: 'Joined peer ID' },
      title: { type: 'string', description: 'Chat title' },
    },
    validate: buildValidator({
      target: { type: 'string', required: true, maxLen: 200 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram chat join', [optFlag('-t', p.target)]),
    run: async (params, ctx) => joinChatOrInvite(params, ctx.pool, ctx.dryRun),
  },
  {
    name: 'update.apply',
    domain: 'update',
    riskTier: 'confirm',
    status: 'core',
    summary: 'Download, SHA-256 verify, and install the latest MirrorGram CLI release in-place.',
    paramsSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean', description: 'Reinstall even if already on latest version' },
        full: { type: 'boolean', description: 'Skip delta patching and download the full release' },
      },
      additionalProperties: false,
    },
    outputsSchema: {
      updated: { type: 'boolean', description: 'Whether binary was updated' },
      latest_version: { type: 'string', description: 'Target release version' },
      method: { type: 'string', description: 'Update method used (delta, gzip, raw, or none)' },
    },
    validate: buildValidator({
      force: { type: 'boolean' },
      full: { type: 'boolean' },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram update', [
        boolFlag('--force', p.force),
        boolFlag('--full', p.full),
      ]),
    run: async (params, ctx) => {
      const version = typeof packageJson?.version === 'string' ? packageJson.version : '1.0.0';
      return await runSelfUpdate({
        currentVersion: version,
        checkOnly: false,
        dryRun: ctx.dryRun,
        force: Boolean(params.force),
        full: Boolean(params.full),
        progress: ctx.globalOpts.json
          ? false
          : { json: ctx.globalOpts.json, color: ctx.globalOpts.color, noAnim: ctx.globalOpts.noAnim },
      });
    },
  },
  {
    name: 'msg.delete',
    domain: 'msg',
    riskTier: 'destructive',
    status: 'core',
    summary: 'Delete specific message IDs (revoke:true for DMs/basic groups, channels.deleteMessages for channels). Dry-run preview mandatory; ignores -y in AI mode. Does NOT bulk-clean by date/regex (use clean.my_messages).',
    paramsSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Peer ID, @username, title, or "me"' },
        ids: { type: 'array', items: { type: 'number' }, description: 'Message IDs to delete' },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['peer', 'ids'],
      additionalProperties: false,
    },
    outputsSchema: {
      ids: { type: 'number[]', description: 'Deleted message IDs' },
      method: { type: 'string', description: 'MTProto delete method used' },
    },
    validate: buildValidator({
      peer: { type: 'string', required: true, maxLen: 200 },
      ids: { type: 'int[]', required: true, min: 1, maxItems: 50 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram msg delete', [
        optFlag('-p', p.peer),
        Array.isArray(p.ids) ? optFlag('--ids', p.ids.join(',')) : optFlag('--ids', p.ids),
        '--dry-run',
      ]),
    run: async (params, ctx) => deleteMessagesInPeer(params, ctx.pool, ctx.dryRun),
  },
  {
    name: 'chat.leave',
    domain: 'chat',
    riskTier: 'destructive',
    status: 'core',
    summary: 'Leave a Telegram channel or group. Dry-run preview mandatory in ask/smart (lists exact title + ID and notes if saved in local DB); ignores -y in AI mode.',
    paramsSchema: {
      type: 'object',
      properties: {
        peer: { type: 'string', description: 'Channel/group ID, @username, or title' },
        account: { type: 'string', description: 'Optional account selector' },
      },
      required: ['peer'],
      additionalProperties: false,
    },
    outputsSchema: {
      peer: { type: 'string', description: 'Left peer ID' },
      title: { type: 'string', description: 'Chat title' },
    },
    validate: buildValidator({
      peer: { type: 'string', required: true, maxLen: 200 },
      account: { type: 'string', maxLen: 100 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram chat leave', [optFlag('-p', p.peer), '--dry-run']),
    run: async (params, ctx) => leaveChatPeer(params, ctx.pool, ctx.dryRun),
  },
  ...APP_CONTROLS.map<AgentActionDef>((ctrl) => ({
    name: `app.${ctrl.id}`,
    domain: 'app',
    riskTier: ctrl.permissionPolicy === 'auto_safe' ? 'read' : 'confirm',
    status: 'core',
    summary: ctrl.summary,
    paramsSchema: ctrl.paramsSchema,
    validate: ctrl.validate,
    buildCommand: (p) => `mirrorgram do ${quoteCliArg(formatAppControlSlashCommand(ctrl.id, p))}`,
    run: async () => ({
      ok: false,
      controlId: ctrl.id,
      error: `App control "app.${ctrl.id}" must execute via the active session app-control dispatcher.`,
    }),
  })),
  {
    name: 'session.recall',
    domain: 'app',
    riskTier: 'read',
    status: 'core',
    summary: 'Search RAM-only full-session archive and entity ledger (links, #IDs, channels, files, folders, turns) when the user asks about earlier conversation. Zero network.',
    paramsSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional keywords, #ID, URL, or role (omit for compact session recap)' },
        kind: {
          type: 'string',
          enum: ['all', 'link', 'msg', 'channel', 'file', 'folder', 'turn'],
          description: 'Optional entity kind filter',
          default: 'all',
        },
        limit: { type: 'number', description: 'Max entries to return (1-8)', default: 5, minimum: 1, maximum: 8 },
      },
      additionalProperties: false,
    },
    validate: buildValidator({
      query: { type: 'string', maxLen: 200 },
      kind: {
        type: 'string',
        enumValues: ['all', 'link', 'msg', 'channel', 'file', 'folder', 'turn'],
        maxLen: 16,
      },
      limit: { type: 'int', min: 1, max: 8 },
    }),
    buildCommand: (p) =>
      formatFlagPairs('mirrorgram do /memory', [
        optFlag('--query', p.query),
      ]),
    run: async (params, ctx) => {
      if (!ctx.sessionMemory) {
        return {
          ok: true,
          mode: 'targeted',
          found: false,
          query: String(params.query || ''),
          totalArchivedTurns: 0,
          totalTrackedEntities: 0,
          indexMode: 'memory',
          matches: [],
          turns: [],
          note: 'No RAM session archive is active for this one-shot call.',
        };
      }
      return ctx.sessionMemory.recall(params as SessionRecallParams);
    },
  },
];

// Structurally guard every registered action's buildCommand() against empty/placeholder required args
for (const action of ACTION_REGISTRY) {
  (action as { buildCommand: AgentActionDef['buildCommand'] }).buildCommand =
    wrapActionBuildCommand(action);
}

const ACTION_MAP = new Map<string, AgentActionDef>(
  ACTION_REGISTRY.map((a) => [a.name, a])
);

export function getActionByName(name: string): AgentActionDef | undefined {
  return ACTION_MAP.get(name);
}

/**
 * Returns the scoped subset of actions for Stage 2:
 * - All actions belonging to the selected domains
 * - Plus universal read-only helpers (channel.list, chat.resolve, account.list, fs.inspect_folder)
 * Every implemented action is enabled by default; safety is enforced strictly by riskTier.
 */
const OUTPUT_DIR_DOMAINS: ReadonlySet<string> = new Set([
  'fs',
  'download',
  'export',
  'catalog',
]);

export function getScopedActionsForDomains(
  domains: readonly string[]
): {
  readTools: AgentActionDef[];
  planActions: AgentActionDef[];
  allAllowedNames: Set<string>;
} {
  const domainSet = new Set<string>(domains);
  const universalSet = new Set<string>(UNIVERSAL_READ_ONLY_ACTIONS);
  const includeEnsureOutputDir = domains.some((d) => OUTPUT_DIR_DOMAINS.has(d));

  const readTools: AgentActionDef[] = [];
  const planActions: AgentActionDef[] = [];
  const allAllowedNames = new Set<string>();

  for (const action of ACTION_REGISTRY) {
    const inScope =
      domainSet.has(action.domain) ||
      universalSet.has(action.name) ||
      (includeEnsureOutputDir && action.name === 'fs.ensure_output_dir');
    if (!inScope) continue;

    allAllowedNames.add(action.name);
    if (action.riskTier === 'read') {
      readTools.push(action);
    } else {
      planActions.push(action);
    }
  }

  return { readTools, planActions, allAllowedNames };
}

/**
 * Extra implemented CLI subcommands wired directly in `src/commands/` (not separate
 * ACTION_REGISTRY entries) so exploratory AI answers never falsely report them missing.
 */
const SUPPLEMENTAL_CLI_SUBCOMMANDS: Readonly<Partial<Record<ActionDomain, readonly string[]>>> = {
  channel: ['import', 'create'],
  ai: ['setup', 'model', 'status'],
};

/**
 * Builds a compact, token-light inventory of installed MirrorGram domains and tool names
 * auto-generated straight from ACTION_REGISTRY (plus implemented CLI subcommands).
 */
export function buildCompactFeatureInventory(): string {
  const byDomain = new Map<string, Set<string>>();

  for (const domain of ACTION_DOMAINS) {
    byDomain.set(domain, new Set<string>());
  }

  for (const action of ACTION_REGISTRY) {
    const bucket = byDomain.get(action.domain) ?? new Set<string>();
    const shortName = action.name.includes('.')
      ? action.name.slice(action.name.indexOf('.') + 1)
      : action.name;
    bucket.add(shortName);
    byDomain.set(action.domain, bucket);
  }

  for (const [domain, extras] of Object.entries(SUPPLEMENTAL_CLI_SUBCOMMANDS)) {
    const bucket = byDomain.get(domain) ?? new Set<string>();
    for (const item of extras ?? []) {
      bucket.add(item);
    }
    byDomain.set(domain, bucket);
  }

  const parts: string[] = [];
  for (const [domain, items] of byDomain.entries()) {
    if (items.size === 0) continue;
    parts.push(`${domain}: ${Array.from(items).join(',')}`);
  }
  return parts.join(' | ');
}

/**
 * Validates that a confirmed Gemini API key exists (used before invoking AI flows).
 */
export function isGeminiReadyForAgent(): boolean {
  try {
    return resolveAiConfig().configured;
  } catch {
    return false;
  }
}
