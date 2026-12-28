import { redactText } from '../../server/paths.ts';
import { loadRebrandRules } from '../../server/rebrand.ts';
import {
  getActionByName,
  getScopedActionsForDomains,
  parseStepReference,
  type ActionDomain,
} from './action_registry.ts';
import {
  ACCOUNT_DECLUTTER_FOLLOW_UP_OPTIONS,
  DEFAULT_MAX_AGENT_TURNS_V2,
  DEFAULT_MAX_READ_TOOLS_PER_TURN,
  Stage2ValidationError,
  buildDomainActionPicker,
  buildStage2SystemPrompt,
  detectCliSelfIntentMismatch,
  detectDeterministicHandoff,
  detectLocalGreetingOrHelp,
  detectLocalReadOnlyOneLiner,
  detectUnsafeLocalFileRequest,
  extractAccountSelectorFromPrompt,
  isAccountDeclutterIntent,
  isExploratoryOrMetaQuestion,
  isImperativeActionRequest,
  isPassiveDeflectionReply,
  isSessionRecallRequest,
  parseStage2DecisionText,
  resolveHandoffTarget,
  runStage1DomainRouter,
  stripDryRunFlag,
  type AssistantRuntimeMeta,
  type Stage1RouteResult,
  type Stage2AskUserDecision,
  type Stage2ConfirmPlanDecision,
  type Stage2Decision,
} from './agent_router.ts';
import {
  isAffirmativeFollowUp,
  type SessionMemory,
  type SessionRecallParams,
  type SessionRecallResult,
} from './agent_session.ts';
import {
  callAiChat,
  recordAiUsageSafe,
  refreshRuntimeLineInSystemText,
  type AiChatMessage,
  type AiChatResponse,
  type AiFailoverEvent,
  type ResolvedAiConfig,
} from './ai_client.ts';
import type { AgentChatUiAdapter } from './chat_ui.ts';
import { db } from './db.ts';
import {
  formatAppControlSlashCommand,
  getAppControlBySlash,
  matchDirectAppControlIntent,
  requiresAppControlConfirmation,
  type AppControlDispatcher,
  type AppControlExecutionResult,
  type AppControlId,
} from './app_controls.ts';
import {
  resolveCanonicalAccountIdentifier,
  selectActiveAccountRecord,
} from './broadcaster.ts';
import { shouldConfirmPlan, type ExecutionMode } from './execution_mode.ts';
import {
  MissingPrerequisiteError,
  checkPrerequisitesForDomainOrAction,
  detectLocalMissingAccountIntent,
  isMissingPrerequisiteError,
  isQuestionAboutFeatureOrUsage,
  matchLocalActionIntent,
} from './prerequisites.ts';

export const MAX_LLM_CALLS_PER_TURN = 6;
export const SOFT_TOKENS_WARNING_PER_TURN = 10_000;
export const MAX_TOKENS_PER_TURN = 15_000;

export const ALLOWED_READ_ONLY_TOOLS = [
  'list_channels',
  'search_channel_videos',
  'inspect_range_preflight',
  'inspect_folder',
  'list_saved_accounts',
] as const;

export type ReadOnlyToolName = (typeof ALLOWED_READ_ONLY_TOOLS)[number];

const READ_ONLY_TOOL_SET = new Set<string>(ALLOWED_READ_ONLY_TOOLS);

export const ALLOWED_PLAN_ACTIONS = [
  'download_range',
  'backup_run',
  'other_supported',
] as const;

export type PlanActionType = (typeof ALLOWED_PLAN_ACTIONS)[number];

const PLAN_ACTION_SET = new Set<string>(ALLOWED_PLAN_ACTIONS);

export interface CallToolDecision {
  type: 'call_tool';
  tool: ReadOnlyToolName;
  args: Record<string, unknown>;
  thought_summary: string;
}

export interface AskUserDecision {
  type: 'ask_user';
  question: string;
  options: string[];
  allow_custom: boolean;
}

export interface ConfirmPlanDecision {
  type: 'confirm_plan';
  summary: string;
  equivalent_command: string;
  action: PlanActionType;
  params: Record<string, unknown>;
  warnings: string[];
}

export interface AbortDecision {
  type: 'abort';
  reason: string;
}

export type AgentDecision =
  | CallToolDecision
  | AskUserDecision
  | ConfirmPlanDecision
  | AbortDecision;

export type AgentReadOnlyTools = Record<
  ReadOnlyToolName,
  (args: Record<string, unknown>) => Promise<unknown>
>;

export interface SanitizedExecutionError {
  code: string;
  message: string;
}

export interface AgentLoopHistoryEntry {
  step: number;
  decision: AgentDecision;
  toolResult?: unknown;
  userReply?: string;
  confirmed?: boolean;
}

export interface AgentLoopResult {
  status: 'confirmed' | 'dry_run_plan' | 'aborted' | 'cancelled' | 'max_turns' | 'error';
  plan?: ConfirmPlanDecision;
  reason?: string;
  turnsUsed: number;
  toolCallsMade: number;
  messages: AiChatMessage[];
  history: AgentLoopHistoryEntry[];
}

export const DEFAULT_MAX_AGENT_TURNS = 6;
export const DEFAULT_MAX_CONSECUTIVE_TOOLS = 3;

export function buildAgentSystemPrompt(): string {
  return [
    'You are MirrorGram Smart Employee — a careful, honest Telegram operations assistant.',
    'STRICT RULES:',
    '1. NEVER invent channel IDs, message IDs, file counts, filenames, disk sizes, or account names.',
    '2. ALWAYS inspect real state first using ONLY the read-only tools provided.',
    '3. NEVER output shell commands for arbitrary execution. Only reference MirrorGram CLI equivalents in confirm_plan.equivalent_command.',
    '4. NEVER ask for, repeat, or expose API hashes, StringSessions, login codes, passwords, or AI keys.',
    '5. If anything is missing, ambiguous (multiple matching channels/videos), reversed (start > end), risky (low disk space, missing/unwritable folder), or unexpected (PDFs/non-videos mixed with videos), ask ONE concise, focused counter-question via ask_user.',
    '6. Keep your output compact and STRICTLY valid JSON matching ONE of these 4 exact shapes (no prose outside JSON):',
    '   a) {"type":"call_tool","tool":"list_channels"|"search_channel_videos"|"inspect_range_preflight"|"inspect_folder"|"list_saved_accounts","args":{...},"thought_summary":"short reason"}',
    '   b) {"type":"ask_user","question":"one clear question","options":["choice 1","choice 2"],"allow_custom":true}',
    '   c) {"type":"confirm_plan","summary":"concise plan","equivalent_command":"mirrorgram ...","action":"download_range"|"backup_run"|"other_supported","params":{...},"warnings":["..."]}',
    '   d) {"type":"abort","reason":"why task cannot proceed or was cancelled"}',
    'AVAILABLE READ-ONLY TOOLS:',
    '- list_channels: args {"query"?: string, "role"?: "source"|"dest"}',
    '- search_channel_videos: args {"channel": string, "keyword"?: string, "limit"?: number}',
    '- inspect_range_preflight: args {"channel": string, "from"?: string|number, "to"?: string|number, "dir"?: string, "videos_only"?: boolean}',
    '- inspect_folder: args {"dir": string}',
    '- list_saved_accounts: args {}',
    'When emitting confirm_plan with action="download_range", include params: { channel, from, to, dir, types, threads, accounts } (omit unused keys).',
    'When emitting confirm_plan with action="backup_run", include params: { source, dest, range, relay_only, rebrand, sync_list } (omit unused keys).',
  ].join('\n');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates that a parsed JSON value strictly conforms to the AgentDecision union schema.
 * Rejects unknown types, non-read-only/unknown tool names, and missing required fields.
 */
export function validateAgentDecision(rawInput: unknown): AgentDecision {
  if (!isPlainObject(rawInput)) {
    throw new Error('Agent decision must be a JSON object.');
  }
  let raw = rawInput;
  if (typeof raw.type !== 'string' || !raw.type.trim()) {
    const keys = Object.keys(raw);
    const known = new Set(['call_tool', 'ask_user', 'confirm_plan', 'direct_reply', 'abort']);
    if (keys.length === 1 && known.has(keys[0].toLowerCase())) {
      const k = keys[0];
      const inner = raw[k];
      if (isPlainObject(inner)) {
        raw = { ...inner, type: k.toLowerCase() };
      } else if (typeof inner === 'string' && k.toLowerCase() === 'direct_reply') {
        raw = { type: 'direct_reply', message: inner };
      }
    } else if (typeof raw.tool === 'string' && raw.tool.trim()) {
      raw = { ...raw, type: 'call_tool', args: isPlainObject(raw.args) ? raw.args : {} };
    } else if (typeof raw.summary === 'string' && Array.isArray(raw.steps)) {
      raw = { ...raw, type: 'confirm_plan' };
    } else if (typeof raw.question === 'string' && (Array.isArray(raw.options) || raw.allow_custom === true)) {
      raw = { ...raw, type: 'ask_user' };
    }
  }
  const type = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : raw.type;
  if (typeof type !== 'string') {
    throw new Error('Agent decision missing string field "type".');
  }

  if (type === 'call_tool') {
    const tool = raw.tool;
    if (typeof tool !== 'string' || !READ_ONLY_TOOL_SET.has(tool)) {
      throw new Error(
        `Agent attempted disallowed or unknown tool "${String(tool)}". Allowed read-only tools: ${ALLOWED_READ_ONLY_TOOLS.join(', ')}.`
      );
    }
    const args = raw.args === undefined ? {} : raw.args;
    if (!isPlainObject(args)) {
      throw new Error('call_tool "args" must be a JSON object.');
    }
    const thoughtSummary =
      typeof raw.thought_summary === 'string' && raw.thought_summary.trim()
        ? raw.thought_summary.trim().slice(0, 200)
        : `Inspecting via ${tool}`;
    return {
      type: 'call_tool',
      tool: tool as ReadOnlyToolName,
      args,
      thought_summary: thoughtSummary,
    };
  }

  if (type === 'ask_user') {
    const question = typeof raw.question === 'string' ? raw.question.trim() : '';
    if (!question) {
      throw new Error('ask_user requires a non-empty "question" string.');
    }
    const rawOptions = Array.isArray(raw.options) ? raw.options : [];
    const options = rawOptions
      .filter((opt): opt is string => typeof opt === 'string' && opt.trim().length > 0)
      .map((opt) => opt.trim())
      .slice(0, 8);
    if (options.length === 0 && raw.allow_custom !== true) {
      throw new Error('ask_user must provide at least one option or allow_custom: true.');
    }
    return {
      type: 'ask_user',
      question,
      options,
      allow_custom: raw.allow_custom !== false,
    };
  }

  if (type === 'confirm_plan') {
    const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
    if (!summary) {
      throw new Error('confirm_plan requires a non-empty "summary" string.');
    }
    const equivalentCommand =
      typeof raw.equivalent_command === 'string' && raw.equivalent_command.trim()
        ? raw.equivalent_command.trim()
        : 'mirrorgram download --pick';
    const action = raw.action;
    if (typeof action !== 'string' || !PLAN_ACTION_SET.has(action)) {
      throw new Error(
        `confirm_plan invalid action "${String(action)}". Allowed: ${ALLOWED_PLAN_ACTIONS.join(', ')}.`
      );
    }
    const params = raw.params === undefined ? {} : raw.params;
    if (!isPlainObject(params)) {
      throw new Error('confirm_plan "params" must be a JSON object.');
    }
    const warnings = Array.isArray(raw.warnings)
      ? raw.warnings
          .filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
          .map((w) => redactText(w.trim()))
      : [];
    return {
      type: 'confirm_plan',
      summary: redactText(summary),
      equivalent_command: redactText(equivalentCommand),
      action: action as PlanActionType,
      params,
      warnings,
    };
  }

  if (type === 'abort') {
    const reason =
      typeof raw.reason === 'string' && raw.reason.trim()
        ? raw.reason.trim()
        : 'Task aborted.';
    return {
      type: 'abort',
      reason: redactText(reason),
    };
  }

  throw new Error(`Unsupported agent decision type "${type}".`);
}

export function parseAgentDecisionText(text: string): AgentDecision {
  const cleaned = String(text || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(
      `AI returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return validateAgentDecision(parsed);
}

const KNOWN_ERROR_CODE_RE =
  /\b(CHAT_FORWARDS_RESTRICTED|CHANNEL_PRIVATE|FILE_REFERENCE_INVALID|FILE_REFERENCE_EXPIRED|FloodWaitError|FLOOD_WAIT_\d+|PEER_ID_INVALID|AUTH_KEY_UNREGISTERED|CHAT_ADMIN_REQUIRED|CHAT_WRITE_FORBIDDEN|USER_PRIVACY_RESTRICTED|MESSAGE_ID_INVALID|USER_BANNED_IN_CHANNEL|EACCES|ENOSPC|EPERM|ENOENT|EROFS)\b/i;

export type ClassifiedErrorKind =
  | 'telegram_restricted_forward'
  | 'telegram_deterministic'
  | 'ai_or_network';

export interface ClassifiedExecutionError {
  kind: ClassifiedErrorKind;
  code: string;
  explanation: string;
  nextStep: string;
}

/**
 * Classifies runtime errors so deterministic Telegram MTProto errors NEVER fall into
 * Gemini model-failover / "Change model" / blind duplicate retry menus.
 */
export function classifyExecutionError(err: unknown): ClassifiedExecutionError {
  const sanitized = sanitizeErrorForLlm(err);
  const code = sanitized.code;

  if (code === 'CHAT_FORWARDS_RESTRICTED') {
    return {
      kind: 'telegram_restricted_forward',
      code,
      explanation: 'Telegram blocked native forwarding because the source chat restricts forwarding (noforwards).',
      nextStep: 'Retry using MirrorGram download & re-upload relay, or download locally instead.',
    };
  }
  if (code === 'CHAT_WRITE_FORBIDDEN') {
    return {
      kind: 'telegram_deterministic',
      code,
      explanation: 'Telegram denied posting permission in the destination chat (CHAT_WRITE_FORBIDDEN).',
      nextStep: 'Grant post/admin permission to this account in the destination chat, or pick another account/destination.',
    };
  }
  if (code === 'CHANNEL_PRIVATE') {
    return {
      kind: 'telegram_deterministic',
      code,
      explanation: 'Telegram denied access to this channel (CHANNEL_PRIVATE) — you may not be a member or access expired.',
      nextStep: 'Join/re-verify channel access with `mirrorgram channel repair`, or switch to a connected account with access.',
    };
  }
  if (code === 'USER_PRIVACY_RESTRICTED') {
    return {
      kind: 'telegram_deterministic',
      code,
      explanation: 'The user’s Telegram privacy settings block this action (USER_PRIVACY_RESTRICTED).',
      nextStep: 'Skip this recipient or contact them via an allowed method.',
    };
  }
  if (code === 'MESSAGE_ID_INVALID') {
    return {
      kind: 'telegram_deterministic',
      code,
      explanation: 'One or more requested message IDs do not exist or were deleted in that chat (MESSAGE_ID_INVALID).',
      nextStep: 'Re-scan the chat range with `msg.find_boundary` or `msg.read` to confirm valid message IDs.',
    };
  }
  if (code === 'CHAT_ADMIN_REQUIRED') {
    return {
      kind: 'telegram_deterministic',
      code,
      explanation: 'Telegram requires admin rights in this chat to perform this action (CHAT_ADMIN_REQUIRED).',
      nextStep: 'Use an admin account or grant admin permissions in Telegram.',
    };
  }
  if (code === 'USER_BANNED_IN_CHANNEL') {
    return {
      kind: 'telegram_deterministic',
      code,
      explanation: 'This account is banned or restricted in the target channel (USER_BANNED_IN_CHANNEL).',
      nextStep: 'Switch to a different connected account that has access.',
    };
  }
  if (code === 'PEER_ID_INVALID') {
    return {
      kind: 'telegram_deterministic',
      code,
      explanation: 'Telegram could not find that chat or user handle for the active account (PEER_ID_INVALID).',
      nextStep: 'Refresh dialogs or resolve the exact channel/username with `chat.resolve`.',
    };
  }
  if (code === 'FloodWaitError') {
    return {
      kind: 'telegram_deterministic',
      code,
      explanation: `Telegram rate-limited this request (${sanitized.message}).`,
      nextStep: 'Wait out the FloodWait cooldown before retrying, or switch to a standby account.',
    };
  }

  return {
    kind: 'ai_or_network',
    code,
    explanation: sanitized.message,
    nextStep: 'Retry, switch AI model mode, or check network connectivity.',
  };
}

/**
 * Extracts a safe, sanitized error code and message for passing to the LLM during recovery.
 * Strips API hashes, StringSessions, Bearer tokens, and registered AI keys.
 */
export function sanitizeErrorForLlm(err: unknown): SanitizedExecutionError {
  const rawMessage = err instanceof Error ? err.message : String(err ?? 'Unknown error');
  const rawErrorObj = err as { errorMessage?: string; code?: string | number; seconds?: number; name?: string };
  const candidateSources = [
    rawErrorObj?.errorMessage || '',
    typeof rawErrorObj?.code === 'string' ? rawErrorObj.code : '',
    rawErrorObj?.name || '',
    rawMessage,
  ].filter(Boolean);

  let code = 'UNKNOWN_ERROR';
  for (const src of candidateSources) {
    const m = src.match(KNOWN_ERROR_CODE_RE);
    if (m) {
      const token = m[1];
      if (/^FLOOD_WAIT_/i.test(token) || /^FloodWaitError$/i.test(token)) {
        code = 'FloodWaitError';
      } else if (/^E(ACCES|NOSPC|PERM|NOENT|ROFS)$/i.test(token)) {
        code = token.toUpperCase();
      } else {
        code = token.toUpperCase();
      }
      break;
    }
  }

  let extra = '';
  if (code === 'FloodWaitError' && typeof rawErrorObj?.seconds === 'number' && rawErrorObj.seconds > 0) {
    extra = ` (wait ${Math.ceil(rawErrorObj.seconds)}s)`;
  }

  const redacted = redactText(rawMessage).replace(/\s+/g, ' ').trim().slice(0, 320);
  return {
    code,
    message: `${redacted}${extra}`.trim(),
  };
}

const UNUSED_METADATA_KEYS = new Set([
  'raw',
  'rawMessage',
  'accessHash',
  'access_hash',
  'replyMarkup',
  'entities',
  'media_raw',
  'mediaRaw',
  'peer',
  'inputEntity',
  'fileReference',
  'file_reference',
  'thumb',
  'thumbs',
  'thumbnail',
  'strippedThumb',
  'dcId',
  'dc_id',
  'documentId',
  'document_id',
  'account',
  'channel_account',
  'accountName',
  'mimeType',
  'mime_type',
  'replyTo',
  'editDate',
  'edit_date',
  'reactions',
  'groupedId',
  'grouped_id',
]);

const CAPTION_KEYS = new Set(['caption', 'text', 'message', 'description', 'preview', 'snippet']);
const COMPACT_ARRAY_CAP = 25;
const COMPACT_CAPTION_LEN = 60;

/**
 * Compacts tool outputs before passing them back to Gemini:
 * truncates captions/texts to ~60 chars, caps arrays to 25 items + count, and drops unused metadata.
 */
export function compactToolResultForLlm(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[...]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    const clean = redactText(value).replace(/\s+/g, ' ').trim();
    return clean.length > 200 ? `${clean.slice(0, 197)}...` : clean;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const sliced = value.slice(0, COMPACT_ARRAY_CAP).map((item) => compactToolResultForLlm(item, depth + 1));
    if (value.length > COMPACT_ARRAY_CAP) {
      return {
        items: sliced,
        total: value.length,
        truncated: value.length - COMPACT_ARRAY_CAP,
      };
    }
    return sliced;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (UNUSED_METADATA_KEYS.has(k) || v === undefined || v === null) continue;
      if (v === '' && (CAPTION_KEYS.has(k) || k === 'username' || k === 'filename' || k === 'error')) {
        continue;
      }
      if ((k === 'sizeMB' || k === 'total_size_mb') && v === 0) continue;
      if (CAPTION_KEYS.has(k) && typeof v === 'string') {
        const clean = redactText(v).replace(/\s+/g, ' ').trim();
        if (!clean) continue;
        out[k] = clean.length > COMPACT_CAPTION_LEN ? `${clean.slice(0, COMPACT_CAPTION_LEN - 3)}...` : clean;
      } else {
        out[k] = compactToolResultForLlm(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function estimateTokensFromText(text: string): number {
  const clean = String(text || '');
  if (!clean) return 0;
  return Math.ceil(clean.length / 4);
}

export function measurePromptBreakdown(messages: readonly AiChatMessage[]): {
  systemTokens: number;
  userTokens: number;
  toolResultTokens: number;
  totalTokens: number;
} {
  let systemTokens = 0;
  let userTokens = 0;
  let toolResultTokens = 0;
  for (const msg of messages) {
    const est = estimateTokensFromText(msg.content);
    if (msg.role === 'system') {
      systemTokens += est;
    } else if (msg.role === 'user' && msg.content.startsWith('TOOL_RESULT (')) {
      toolResultTokens += est;
    } else {
      userTokens += est;
    }
  }
  return {
    systemTokens,
    userTokens,
    toolResultTokens,
    totalTokens: systemTokens + userTokens + toolResultTokens,
  };
}

function summarizeOldToolResult(content: string): string {
  const m = content.match(/^TOOL_RESULT \(([^)]+)\):\s*(.*)$/s);
  if (!m) return content.slice(0, 160);
  const toolName = m[1];
  const body = m[2];
  const ids = Array.from(body.matchAll(/"(?:id|channel_id|msg_id|msgId|account_id)"\s*:\s*"?(-?\d+)"?/g))
    .slice(0, 6)
    .map((x) => x[1]);
  const totalMatch = body.match(/"(?:total|totalFetched|count)"\s*:\s*(\d+)/);
  const typeMatch = body.match(/"type"\s*:\s*"([^"]{1,24})"/);
  const titleMatch = body.match(/"(?:filename|title|preview|caption|text)"\s*:\s*"([^"]{1,48})"/);
  const countPart = totalMatch ? ` total=${totalMatch[1]}` : '';
  const countsMatch = body.match(/"countsByType"\s*:\s*(\{[^}]*\})/);
  const countsPart = countsMatch ? ` counts=${countsMatch[1]}` : '';
  const boundaryMatch = body.match(/"boundaryCandidates"\s*:\s*(\[[^\]]{0,200}\])/);
  const boundaryPart = boundaryMatch ? ` boundaries=${boundaryMatch[1]}` : '';
  if (ids.length === 1 && !totalMatch && (typeMatch || titleMatch)) {
    const label = [typeMatch?.[1], titleMatch ? `"${titleMatch[1]}"` : ''].filter(Boolean).join(' ');
    return `TOOL_RESULT (${toolName}): ${toolName}(#${ids[0]}) -> ${label}`;
  }
  const idPart = ids.length > 0 ? ` ids=[${ids.join(',')}]` : '';
  return `TOOL_RESULT (${toolName}): [summary${countPart}${idPart}${countsPart}${boundaryPart}]`;
}

/**
 * Keeps system prompt + original user request + full compact output for the latest 2
 * TOOL_RESULT messages. Earlier TOOL_RESULT JSON payloads are collapsed to 1-line
 * summaries retaining resolved IDs/counts/boundary candidates to keep token usage lean.
 */
export function pruneAgentHistory(
  messages: AiChatMessage[],
  maxTurns = 4,
  keepFullToolResults = 2
): AiChatMessage[] {
  const toolResultIndices: number[] = [];
  for (let i = 2; i < messages.length; i++) {
    if (messages[i].role === 'user' && messages[i].content.startsWith('TOOL_RESULT (')) {
      toolResultIndices.push(i);
    }
  }
  const keepFullSet = new Set(
    keepFullToolResults > 0 ? toolResultIndices.slice(-keepFullToolResults) : []
  );

  const condensed = messages.map((msg, idx) => {
    if (idx >= 2 && msg.role === 'user' && msg.content.startsWith('TOOL_RESULT (')) {
      if (!keepFullSet.has(idx)) {
        return { role: 'user' as const, content: summarizeOldToolResult(msg.content) };
      }
    }
    return msg;
  });

  const keepRecentCount = Math.max(2, maxTurns * 2);
  if (condensed.length <= 2 + keepRecentCount) {
    return condensed;
  }
  const head = condensed.slice(0, 2);
  const middle = condensed.slice(2, condensed.length - keepRecentCount).map((msg) => {
    if (msg.role === 'user' && msg.content.startsWith('TOOL_RESULT (')) {
      return msg;
    }
    if (msg.content.length > 260) {
      return { role: msg.role, content: `${msg.content.slice(0, 250)}...` };
    }
    return msg;
  });
  const tail = condensed.slice(condensed.length - keepRecentCount);
  const compactMiddle = middle.slice(-4);
  return [...head, ...compactMiddle, ...tail];
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const mapped = value.map(canonicalizeValue);
    if (mapped.every((x) => typeof x === 'number' && Number.isFinite(x))) {
      return [...(mapped as number[])].sort((a, b) => a - b);
    }
    if (mapped.every((x) => typeof x === 'string')) {
      return [...(mapped as string[])].sort();
    }
    return mapped;
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined) continue;
      sorted[key] = canonicalizeValue(v);
    }
    return sorted;
  }
  return value;
}

export interface CachedReadToolResult {
  raw: unknown;
  serialized: string;
}

export function canonicalizeAccountSelector(raw?: string): string | undefined {
  const clean = typeof raw === 'string' ? raw.trim() : '';
  if (!clean) return undefined;
  if (clean.toLowerCase() === 'all') return 'all';
  try {
    const matched = selectActiveAccountRecord(clean);
    if (matched) return resolveCanonicalAccountIdentifier(matched);
  } catch {
    // DB unavailable in unit tests — keep raw trimmed value
  }
  return clean;
}

function normalizePeerAliasValue(raw: unknown, peerAliasMap?: Map<string, string>): unknown {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (peerAliasMap) {
    const mapped = peerAliasMap.get(trimmed.toLowerCase());
    if (mapped) return mapped;
  }
  return trimmed.toLowerCase();
}

export function buildCanonicalToolCallKey(
  toolName: string,
  args: Record<string, unknown>,
  peerAliasMap?: Map<string, string>
): string {
  const normalizedArgs: Record<string, unknown> = { ...(args || {}) };
  if (toolName === 'msg.find_boundary' || toolName === 'msg.scan_range') {
    if (normalizedArgs.start_id !== undefined && normalizedArgs.fromId === undefined) {
      normalizedArgs.fromId = normalizedArgs.start_id;
    }
    if (normalizedArgs.from_id !== undefined && normalizedArgs.fromId === undefined) {
      normalizedArgs.fromId = normalizedArgs.from_id;
    }
    delete normalizedArgs.start_id;
    delete normalizedArgs.from_id;
    if (normalizedArgs.to_id !== undefined && normalizedArgs.toId === undefined) {
      normalizedArgs.toId = normalizedArgs.to_id;
    }
    delete normalizedArgs.to_id;
  }
  if (typeof normalizedArgs.account === 'string' && normalizedArgs.account.trim()) {
    normalizedArgs.account = (
      canonicalizeAccountSelector(normalizedArgs.account) ?? normalizedArgs.account.trim()
    ).toLowerCase();
  }
  for (const key of ['peer', 'channel', 'source'] as const) {
    if (normalizedArgs[key] !== undefined) {
      normalizedArgs[key] = normalizePeerAliasValue(normalizedArgs[key], peerAliasMap);
    }
  }
  return `${toolName}:${JSON.stringify(canonicalizeValue(normalizedArgs))}`;
}

const SCAN_REQUEST_RE = /\b(?:scan|find\s+(?:where|the\s+end|boundary)|course\s+end|ends?\b|boundary|total\s+size|how\s+big|size\s+of)\b/i;
const VAGUE_SAVE_RE = /\b(?:help\s+me\s+save|save\s+(?:it|this|them|the\s+course)|back\s+(?:it|this|them)\s+up\s*(?:somehow)?|archive\s+(?:it|this)|keep\s+a\s+copy)\b/i;
const EXPLICIT_SAVE_METHOD_RE = /\b(?:download\s+locally|download\s+(?:it|to)|relay\s+(?:it|to)|mirror\s+(?:it|to)|export\s+(?:as|to)|as\s+html|as\s+pdf|both\s+download)\b/i;
const EXPLICIT_DEST_RE = /(?:[a-zA-Z]:[\\/]|~[\\/]|\b(?:into|to|folder|dir|directory|path)\s+["']?(?:[a-zA-Z]:[\\/]|~[\\/]|\.\/|\/|@[A-Za-z0-9_]{3,}|-100\d+)|--dir\b|--dest\b)/i;

export function hasAmbiguousSaveRequest(userRequest: string): boolean {
  const clean = String(userRequest || '').trim();
  if (!clean) return false;
  if (!SCAN_REQUEST_RE.test(clean) || !VAGUE_SAVE_RE.test(clean)) return false;
  const hasMethod = EXPLICIT_SAVE_METHOD_RE.test(clean);
  const hasDest = EXPLICIT_DEST_RE.test(clean);
  return !(hasMethod && hasDest);
}

const SAVE_MUTATION_TOOLS = new Set([
  'download.range',
  'download.filtered',
  'backup.run',
  'backup.sync',
  'fs.ensure_output_dir',
  'export.html',
  'export.md',
  'export.json',
  'catalog.pdf',
]);

export function buildScanFindingsAskUserDecision(
  history: TwoStageLoopResult['history']
): Stage2AskUserDecision {
  let boundary: Record<string, unknown> | null = null;
  let scan: Record<string, unknown> | null = null;
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (entry.decision.type !== 'call_tool' || !entry.toolResult || typeof entry.toolResult !== 'object') {
      continue;
    }
    const res = entry.toolResult as Record<string, unknown>;
    if (res.error) continue;
    if (!boundary && entry.decision.tool === 'msg.find_boundary') boundary = res;
    if (!scan && (entry.decision.tool === 'msg.scan_range' || entry.decision.tool === 'download.preflight')) {
      scan = res;
    }
  }

  const lines: string[] = [];
  if (boundary) {
    const title = String(boundary.title || boundary.peer || 'the course');
    const startId = boundary.start_id ?? boundary.fromId;
    const endId = boundary.end_id;
    const reason = boundary.boundaryReason ?? boundary.boundary_reason ?? 'end_of_scan';
    const bId = boundary.boundaryId;
    const sizeBin = boundary.totalSizeBinary ?? boundary.total_size_binary;
    const sizeDec = boundary.totalSizeDecimal;
    const sizeMb = boundary.total_size_mb;
    const totalPosts = boundary.total_posts;
    const counts = boundary.countsByType as Record<string, number> | undefined;
    const breakdown = counts && typeof counts === 'object'
      ? Object.entries(counts)
          .filter(([, v]) => typeof v === 'number' && v > 0)
          .map(([k, v]) => `${v} ${k}`)
          .join(', ')
      : '';
    lines.push(
      `Scan complete for "${title}": posts #${startId}–#${endId} (${totalPosts} post(s)${breakdown ? `: ${breakdown}` : ''}).`
    );
    lines.push(
      `Boundary: ${reason}${bId ? ` at #${bId}` : ''}. Total size: ${sizeBin || `${sizeMb ?? 0} MiB`}${sizeDec && sizeDec !== sizeBin ? ` (${sizeDec})` : ''}.`
    );
  } else if (scan) {
    const total = scan.total ?? (scan.scannedRange as { totalFetched?: number } | undefined)?.totalFetched;
    const sizeBin = scan.totalSizeBinary ?? scan.total_size_binary;
    lines.push(
      `Scan complete${total !== undefined ? `: ${total} message(s)` : ''}${sizeBin ? `, total size ${sizeBin}` : ''}.`
    );
  }

  const prefix = lines.length > 0 ? `${lines.join('\n')}\n\n` : '';
  return {
    type: 'ask_user',
    question: `${prefix}How and where would you like to save this?`,
    options: [
      'Download locally to a folder',
      'Relay/mirror to a backup channel',
      'Both (download + relay backup)',
      'Export as offline HTML archive',
    ],
    allow_custom: true,
  };
}

export function shouldInterceptVagueSavePlan(
  plan: Stage2ConfirmPlanDecision,
  userRequest: string,
  history: TwoStageLoopResult['history']
): boolean {
  if (!hasAmbiguousSaveRequest(userRequest)) return false;
  const userAlreadyAnswered = history.some(
    (h) => h.decision.type === 'ask_user' && typeof h.userReply === 'string' && h.userReply.trim().length > 0
  );
  if (userAlreadyAnswered) return false;
  return plan.steps.some((step) => SAVE_MUTATION_TOOLS.has(step.tool));
}

function buildPartialFindingsSummary(history: TwoStageLoopResult['history']): string {
  const lines: string[] = [];
  for (const entry of history) {
    if (entry.decision.type !== 'call_tool' || entry.toolResult === undefined) continue;
    const raw = serializeToolResultForLlm(entry.toolResult);
    const compact = raw.length > 240 ? `${raw.slice(0, 237)}...` : raw;
    lines.push(`- ${entry.decision.tool}: ${compact}`);
  }
  if (lines.length === 0) return 'No tool results were gathered before stopping.';
  const recent = lines.slice(-6);
  return `Partial findings gathered so far (${lines.length} tool call(s)):\n${recent.join('\n')}`;
}

function serializeToolResultForLlm(result: unknown): string {
  const compacted = compactToolResultForLlm(result);
  const raw = JSON.stringify(compacted);
  const redacted = redactText(raw || 'null');
  if (redacted.length > 6000) {
    return `${redacted.slice(0, 5950)}...[truncated]`;
  }
  return redacted;
}

export function buildConnectedContextSummary(): string {
  const sections: string[] = [];
  try {
    const accounts = db.listAccountsDTO().slice(0, 12);
    if (accounts.length > 0) {
      const accLines = accounts.map((a) => {
        const label = a.first_name?.trim() || 'Account';
        const handle = a.username ? ` @${a.username.replace(/^@/, '')}` : '';
        const status = a.has_session ? (a.account_status || 'active') : 'no-session';
        return `${label}${handle} (${a.masked_phone}, ${status})`;
      });
      sections.push(`Accounts (${accounts.length}): ${accLines.join('; ')}`);
    } else {
      sections.push('Accounts (0): none connected');
    }
  } catch {
    // DB not initialized in unit test or read-only context
  }

  try {
    const channels = db.listChannelsDTO().slice(0, 20);
    if (channels.length > 0) {
      const chLines = channels.map((ch) => {
        const role = ch.channel_type ? `, ${ch.channel_type}` : '';
        return `${ch.title || ch.channel_id} (${ch.channel_id}${role})`;
      });
      sections.push(`Saved Channels (${channels.length}): ${chLines.join('; ')}`);
    } else {
      sections.push('Saved Channels (0): none saved');
    }
  } catch {
    // ignore
  }

  try {
    const rules = loadRebrandRules();
    sections.push(`Rebrand: ${rules.enabled ? 'enabled' : 'disabled'}`);
  } catch {
    // ignore
  }

  try {
    const stats = db.getAiArchiveStats();
    sections.push(
      `AI Index: ${stats.indexed_messages} messages across ${stats.chats} chat(s), ${stats.transcripts} transcript(s), FTS5=${stats.fts5_enabled ? 'on' : 'off'}`
    );
  } catch {
    // ignore
  }

  return sections.join('\n');
}

const EXPLICIT_MULTI_ACCOUNT_RE =
  /\b(?:all\s+accounts?|every\s+account|across\s+(?:all\s+)?accounts?|both\s+accounts?|each\s+account)\b/i;

export function applyPinnedAccountToArgs(
  toolName: string,
  args: Record<string, unknown>,
  pinnedAccount?: string,
  userRequest?: string,
  sessionActiveAccount?: string
): { args: Record<string, unknown>; changed: boolean; canonicalAccount?: string } {
  const def = getActionByName(toolName);
  if (!def) return { args, changed: false };
  const props = (def.paramsSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
  if (!props || !Object.prototype.hasOwnProperty.call(props, 'account')) {
    return { args, changed: false };
  }
  const wantsAllAccounts =
    typeof userRequest === 'string' && EXPLICIT_MULTI_ACCOUNT_RE.test(userRequest);
  const existing = args.account;

  const cleanPin = canonicalizeAccountSelector(pinnedAccount);
  const cleanSession = canonicalizeAccountSelector(sessionActiveAccount);

  if (typeof existing === 'string' && existing.trim().length > 0) {
    if (existing.trim().toLowerCase() === 'all' && !wantsAllAccounts && cleanPin) {
      const next: Record<string, unknown> = { ...args, account: cleanPin };
      if ('accounts' in next) delete next.accounts;
      return { args: next, changed: true, canonicalAccount: cleanPin };
    }
    const canonicalExisting = canonicalizeAccountSelector(existing);
    if (canonicalExisting && canonicalExisting !== existing.trim()) {
      return {
        args: { ...args, account: canonicalExisting },
        changed: true,
        canonicalAccount: canonicalExisting !== 'all' ? canonicalExisting : undefined,
      };
    }
    return {
      args,
      changed: false,
      canonicalAccount: canonicalExisting && canonicalExisting !== 'all' ? canonicalExisting : undefined,
    };
  }
  if (existing !== undefined && existing !== null && typeof existing !== 'string') {
    return { args, changed: false };
  }

  const fallback = cleanPin || (!wantsAllAccounts ? cleanSession : undefined);
  if (!fallback) return { args, changed: false };
  const next: Record<string, unknown> = { ...args, account: fallback };
  if ('accounts' in next && !wantsAllAccounts) delete next.accounts;
  return { args: next, changed: true, canonicalAccount: fallback !== 'all' ? fallback : undefined };
}

export async function runAgentLoop(options: {
  userRequest: string;
  config: ResolvedAiConfig;
  tools: AgentReadOnlyTools;
  askUser: (decision: AskUserDecision) => Promise<string | null>;
  confirmPlan: (decision: ConfirmPlanDecision) => Promise<boolean>;
  callAi?: (messages: AiChatMessage[], config: ResolvedAiConfig) => Promise<AiChatResponse>;
  maxTurns?: number;
  maxConsecutiveTools?: number;
  dryRun?: boolean;
  onThought?: (summary: string, tool: ReadOnlyToolName) => void;
  onError?: (msg: string) => void;
}): Promise<AgentLoopResult> {
  const maxTurns = Math.max(1, Math.min(20, options.maxTurns ?? DEFAULT_MAX_AGENT_TURNS));
  const maxTools = Math.max(1, Math.min(5, options.maxConsecutiveTools ?? DEFAULT_MAX_CONSECUTIVE_TOOLS));
  const invokeAi =
    options.callAi ??
    ((messages: AiChatMessage[], config: ResolvedAiConfig) =>
      callAiChat({
        messages,
        config,
        jsonMode: true,
        temperature: 0.1,
        maxTokens: 1536,
      }));

  const messages: AiChatMessage[] = [
    { role: 'system', content: buildAgentSystemPrompt() },
    { role: 'user', content: redactText(String(options.userRequest || '').trim()) },
  ];

  const history: AgentLoopHistoryEntry[] = [];
  let turnsUsed = 0;
  let toolCallsMade = 0;
  let consecutiveTools = 0;
  let schemaRetryUsed = false;

  while (turnsUsed < maxTurns) {
    let aiResp: AiChatResponse;
    try {
      aiResp = await invokeAi(messages, options.config);
    } catch (err) {
      const msg = redactText(err instanceof Error ? err.message : String(err));
      options.onError?.(msg);
      return {
        status: 'error',
        reason: msg,
        turnsUsed,
        toolCallsMade,
        messages,
        history,
      };
    }

    let decision: AgentDecision;
    try {
      decision = parseAgentDecisionText(aiResp.text);
      schemaRetryUsed = false;
    } catch (err) {
      const parseErr = err instanceof Error ? err.message : String(err);
      if (!schemaRetryUsed) {
        schemaRetryUsed = true;
        messages.push({ role: 'assistant', content: aiResp.text.slice(0, 800) });
        messages.push({
          role: 'user',
          content: `Your previous reply was rejected (${parseErr}). Respond ONLY with one valid JSON object matching the schema and allowed read-only tools.`,
        });
        continue;
      }
      return {
        status: 'error',
        reason: parseErr,
        turnsUsed,
        toolCallsMade,
        messages,
        history,
      };
    }

    messages.push({ role: 'assistant', content: JSON.stringify(decision) });

    if (decision.type === 'call_tool') {
      if (consecutiveTools >= maxTools) {
        messages.push({
          role: 'user',
          content: `Tool limit (${maxTools} consecutive inspection calls) reached for this turn. Either ask_user for clarification, emit confirm_plan, or abort.`,
        });
        turnsUsed++;
        consecutiveTools = 0;
        continue;
      }

      consecutiveTools++;
      toolCallsMade++;
      options.onThought?.(decision.thought_summary, decision.tool);

      let toolOutput: unknown;
      try {
        toolOutput = await options.tools[decision.tool](decision.args);
      } catch (err) {
        const sanitized = sanitizeErrorForLlm(err);
        toolOutput = { error: true, code: sanitized.code, message: sanitized.message };
      }

      history.push({ step: history.length + 1, decision, toolResult: toolOutput });
      messages.push({
        role: 'user',
        content: `TOOL_RESULT (${decision.tool}): ${serializeToolResultForLlm(toolOutput)}`,
      });
      continue;
    }

    // Non-tool decisions consume a conversational turn
    consecutiveTools = 0;
    turnsUsed++;

    if (decision.type === 'ask_user') {
      const answer = await options.askUser(decision);
      if (answer === null) {
        history.push({ step: history.length + 1, decision, userReply: undefined });
        return {
          status: 'cancelled',
          reason: 'User cancelled prompt.',
          turnsUsed,
          toolCallsMade,
          messages,
          history,
        };
      }
      const cleanAnswer = redactText(answer.trim());
      history.push({ step: history.length + 1, decision, userReply: cleanAnswer });
      messages.push({
        role: 'user',
        content: `USER_REPLY: ${cleanAnswer}`,
      });
      continue;
    }

    if (decision.type === 'confirm_plan') {
      if (options.dryRun) {
        history.push({ step: history.length + 1, decision, confirmed: false });
        return {
          status: 'dry_run_plan',
          plan: decision,
          turnsUsed,
          toolCallsMade,
          messages,
          history,
        };
      }

      const confirmed = await options.confirmPlan(decision);
      history.push({ step: history.length + 1, decision, confirmed });
      if (!confirmed) {
        return {
          status: 'cancelled',
          plan: decision,
          reason: 'Plan declined by user.',
          turnsUsed,
          toolCallsMade,
          messages,
          history,
        };
      }
      return {
        status: 'confirmed',
        plan: decision,
        turnsUsed,
        toolCallsMade,
        messages,
        history,
      };
    }

    // decision.type === 'abort'
    history.push({ step: history.length + 1, decision });
    return {
      status: 'aborted',
      reason: decision.reason,
      turnsUsed,
      toolCallsMade,
      messages,
      history,
    };
  }

  return {
    status: 'max_turns',
    reason: `Reached maximum clarification limit (${maxTurns} turns) without a confirmed plan.`,
    turnsUsed,
    toolCallsMade,
    messages,
    history,
  };
}

function defaultRecoveryDecision(err: SanitizedExecutionError): AskUserDecision {
  switch (err.code) {
    case 'CHAT_FORWARDS_RESTRICTED':
      return {
        type: 'ask_user',
        question: 'Source restricts forwarding (CHAT_FORWARDS_RESTRICTED). Native forwarding cannot work here — how would you like to continue?',
        options: [
          'Retry using download & re-upload relay',
          'Download locally instead',
          'Cancel',
        ],
        allow_custom: false,
      };
    case 'CHAT_WRITE_FORBIDDEN':
      return {
        type: 'ask_user',
        question: 'Telegram denied posting in the destination chat (CHAT_WRITE_FORBIDDEN). Grant post permission or pick another destination/account.',
        options: [
          'Choose a different destination',
          'Try another saved account',
          'Cancel',
        ],
        allow_custom: false,
      };
    case 'USER_PRIVACY_RESTRICTED':
      return {
        type: 'ask_user',
        question: 'The recipient’s privacy settings blocked this action (USER_PRIVACY_RESTRICTED).',
        options: ['Cancel'],
        allow_custom: false,
      };
    case 'MESSAGE_ID_INVALID':
      return {
        type: 'ask_user',
        question: 'Requested message IDs were invalid or deleted (MESSAGE_ID_INVALID). Re-scan the chat to verify valid IDs.',
        options: ['Cancel'],
        allow_custom: false,
      };
    case 'CHANNEL_PRIVATE':
      return {
        type: 'ask_user',
        question: `Telegram denied access to this channel (${err.code}). How would you like to proceed?`,
        options: [
          'Run channel repair / refresh access',
          'Try another saved account',
          'Stop here',
        ],
        allow_custom: false,
      };
    case 'FILE_REFERENCE_INVALID':
    case 'FILE_REFERENCE_EXPIRED':
      return {
        type: 'ask_user',
        question: `Telegram expired a media reference (${err.code}). How would you like to continue?`,
        options: [
          'Retry download (refresh file references)',
          'Stop and keep .part resume files',
        ],
        allow_custom: false,
      };
    case 'FloodWaitError':
      return {
        type: 'ask_user',
        question: `Telegram rate-limited this request (${err.code}: ${err.message}). How would you like to proceed?`,
        options: [
          'Wait out FloodWait and retry',
          'Try another saved account',
          'Stop and keep .part resume files',
        ],
        allow_custom: false,
      };
    case 'EACCES':
    case 'EPERM':
    case 'EROFS':
      return {
        type: 'ask_user',
        question: `Cannot write to the destination folder (${err.code}). What would you like to do?`,
        options: [
          'Choose a different destination folder',
          'Stop here',
        ],
        allow_custom: true,
      };
    case 'ENOSPC':
      return {
        type: 'ask_user',
        question: `Disk is full (${err.code}). How would you like to proceed?`,
        options: [
          'Choose a different destination folder',
          'Stop and keep completed files',
        ],
        allow_custom: true,
      };
    default:
      return {
        type: 'ask_user',
        question: `Execution stopped with ${err.code}: ${err.message}. How would you like to proceed?`,
        options: [
          'Retry once',
          'Stop and keep .part resume files',
        ],
        allow_custom: false,
      };
  }
}

/**
 * Asks the configured BYOK LLM to explain a sanitized runtime error in plain English
 * and propose safe recovery choices via `ask_user` (never passing secrets or sessions).
 */
export async function runAgentErrorRecovery(options: {
  err: unknown;
  stateSummary: Record<string, unknown>;
  config: ResolvedAiConfig;
  callAi?: (messages: AiChatMessage[], config: ResolvedAiConfig) => Promise<AiChatResponse>;
}): Promise<{ sanitizedError: SanitizedExecutionError; decision: AskUserDecision | AbortDecision }> {
  const sanitizedError = sanitizeErrorForLlm(options.err);
  const safeState = redactText(JSON.stringify(options.stateSummary || {}));

  const invokeAi =
    options.callAi ??
    ((messages: AiChatMessage[], config: ResolvedAiConfig) =>
      callAiChat({
        messages,
        config,
        jsonMode: true,
        temperature: 0.1,
        maxTokens: 1024,
      }));

  try {
    const resp = await invokeAi(
      [
        {
          role: 'system',
          content: [
            'You are MirrorGram Smart Employee handling a runtime error.',
            'Explain the error in ONE plain-English sentence and ask the user how to proceed.',
            'Respond STRICTLY with JSON matching {"type":"ask_user","question":"...","options":["..."],"allow_custom":false} OR {"type":"abort","reason":"..."}.',
            'Never request or output secrets, tokens, API hashes, or shell commands.',
          ].join('\n'),
        },
        {
          role: 'user',
          content: JSON.stringify({
            error: sanitizedError,
            state: safeState,
          }),
        },
      ],
      options.config
    );
    const parsed = parseAgentDecisionText(resp.text);
    if (parsed.type === 'ask_user' || parsed.type === 'abort') {
      return { sanitizedError, decision: parsed };
    }
  } catch {
    // Fall back to deterministic recovery prompt below
  }

  return {
    sanitizedError,
    decision: defaultRecoveryDecision(sanitizedError),
  };
}

export interface AgentLoopUsageTotals {
  promptTokens: number;
  cachedTokens?: number;
  outputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
  retriedTokens?: number;
  calls?: number;
}

export interface TwoStageLoopResult {
  status:
    | 'confirmed'
    | 'dry_run_plan'
    | 'handoff'
    | 'direct_reply'
    | 'local_tool'
    | 'missing_prerequisite'
    | 'needs_input'
    | 'needs_confirmation'
    | 'aborted'
    | 'cancelled'
    | 'max_turns'
    | 'error';
  domains: ActionDomain[];
  plan?: Stage2ConfirmPlanDecision;
  handoff?: { command: string; reason: string };
  directReply?: string;
  needsInput?: Stage2AskUserDecision;
  localToolName?: string;
  localToolResult?: unknown;
  localFastPath?: boolean;
  appControl?: AppControlExecutionResult;
  missingPrerequisite?: MissingPrerequisiteError;
  reason?: string;
  partialSummary?: string;
  turnsUsed: number;
  toolCallsMade: number;
  llmCallsMade?: number;
  usage?: AgentLoopUsageTotals;
  activeModel?: string;
  failoverFrom?: string;
  history: Array<{
    step: number;
    decision: Stage2Decision;
    toolResult?: unknown;
    userReply?: string;
    confirmed?: boolean;
  }>;
}

function summarizeLocalToolForMemory(toolName: string, value: unknown): string {
  if (toolName === 'session.recall' && value && typeof value === 'object') {
    const r = value as Partial<SessionRecallResult>;
    if (!r.found) return 'Session recall: no matching entry recorded in this session.';
    if (r.mode === 'recap') {
      return `Session recall recap (${r.totalArchivedTurns ?? 0} exchanges, ${r.totalTrackedEntities ?? 0} entities).`;
    }
    const top = Array.isArray(r.matches) && r.matches.length > 0 ? r.matches[0] : null;
    if (top) {
      return `Session recall matched (turn ${top.turnIndex}) ${top.value}.`;
    }
    return `Session recall found ${Array.isArray(r.turns) ? r.turns.length : 0} turn(s).`;
  }
  if (toolName === 'update.check' && value && typeof value === 'object') {
    const info = value as { update_available?: boolean; latest_version?: string; current_version?: string };
    if (info.update_available && info.latest_version) {
      return `Update check: v${info.latest_version} available.`;
    }
    if (info.latest_version) {
      return `Update check: up to date (v${info.latest_version}).`;
    }
    return 'Checked GitHub Releases for updates.';
  }
  if (toolName === 'channel.list' && value && typeof value === 'object') {
    const raw = (value as { channels?: unknown[] }).channels;
    const list = Array.isArray(raw) ? raw : [];
    if (list.length === 0) return 'Listed 0 saved channels.';
    const names = list
      .slice(0, 2)
      .map((ch) => {
        if (ch && typeof ch === 'object') {
          const obj = ch as { title?: string; channel_id?: string | number };
          return String(obj.title || obj.channel_id || '');
        }
        return '';
      })
      .filter(Boolean);
    return `Listed ${list.length} channel(s)${names.length > 0 ? `: ${names.join(', ')}` : ''}.`;
  }
  if (toolName === 'account.list' && value && typeof value === 'object') {
    const raw = (value as { accounts?: unknown[]; count?: number }).accounts;
    const count = typeof (value as { count?: number }).count === 'number'
      ? (value as { count: number }).count
      : Array.isArray(raw)
        ? raw.length
        : 0;
    return `Listed ${count} connected Telegram account(s).`;
  }
  if (toolName === 'chat.audit_dialogs' && value && typeof value === 'object') {
    const r = value as {
      totalScanned?: number;
      unmutedNoisyCount?: number;
      summaryLines?: string[];
    };
    const head = Array.isArray(r.summaryLines) ? r.summaryLines.slice(0, 5).join('\n') : '';
    return `Audited ${r.totalScanned ?? 0} joined dialogs (${r.unmutedNoisyCount ?? 0} unmuted noisy).${head ? `\n${head}` : ''}`;
  }
  return `Ran ${toolName} locally.`;
}

/**
 * Deterministically resolves typed `$step<N>.<outputKey>` pipe references against
 * recorded prior step outputs. Pure lookup (no eval/code execution).
 */
export function resolveStepReferences(
  params: Record<string, unknown>,
  stepOutputs: Map<number, Record<string, unknown>>
): Record<string, unknown> {
  const resolved: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    const ref = parseStepReference(value);
    if (!ref) {
      resolved[key] = value;
      continue;
    }
    const prior = stepOutputs.get(ref.stepIndex);
    if (!prior) {
      throw new Error(
        `Cannot resolve pipe reference "${ref.raw}" for parameter "${key}": step ${ref.stepIndex} produced no output.`
      );
    }
    if (!(ref.outputKey in prior) || prior[ref.outputKey] === undefined) {
      const available = Object.keys(prior).join(', ') || '(none)';
      throw new Error(
        `Cannot resolve pipe reference "${ref.raw}" for parameter "${key}": output "${ref.outputKey}" missing from step ${ref.stepIndex} (available: ${available}).`
      );
    }
    resolved[key] = prior[ref.outputKey];
  }
  return resolved;
}

export async function runTwoStageAgentLoop(options: {
  userRequest: string;
  config: ResolvedAiConfig;
  sessionMemory?: SessionMemory;
  executionMode?: ExecutionMode;
  dryRun?: boolean;
  maxTurns?: number;
  maxReadToolsPerTurn?: number;
  runReadTool: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
  askUser: (decision: Stage2AskUserDecision) => Promise<string | null>;
  confirmPlan: (decision: Stage2ConfirmPlanDecision) => Promise<boolean | 'run' | 'dry_run' | 'cancel'>;
  callAiStage1?: (messages: AiChatMessage[], config: ResolvedAiConfig) => Promise<AiChatResponse>;
  callAiStage2?: (messages: AiChatMessage[], config: ResolvedAiConfig) => Promise<AiChatResponse>;
  onThought?: (summary: string, tool: string) => void;
  onError?: (msg: string) => void;
  onFailover?: (event: AiFailoverEvent) => void;
  checkPrerequisites?: (target: {
    domains?: readonly ActionDomain[];
    tool?: string;
    userRequest?: string;
  }) => MissingPrerequisiteError | null;
  ui?: AgentChatUiAdapter;
  onAppControl?: AppControlDispatcher;
  nonInteractive?: boolean;
  connectedContext?: string;
  pinnedAccount?: string;
  initialToolCalls?: number;
  initialLlmCalls?: number;
  initialTokens?: number;
  initialRetriedTokens?: number;
  readCache?: Map<string, CachedReadToolResult>;
  peerAliasMap?: Map<string, string>;
}): Promise<TwoStageLoopResult> {
  const prereqCheck = options.checkPrerequisites ?? checkPrerequisitesForDomainOrAction;
  const rawRequest = String(options.userRequest || '').trim();
  const pendingIntent = options.sessionMemory?.getPendingIntent() ?? null;
  const lastIntent = options.sessionMemory?.getLastIntent() ?? null;
  const usedFollowUp =
    isAffirmativeFollowUp(rawRequest) && Boolean(pendingIntent || lastIntent);
  const effectiveRequest = usedFollowUp
    ? (pendingIntent?.request || lastIntent?.request || rawRequest)
    : rawRequest;
  const inheritedDomains: ActionDomain[] = usedFollowUp && lastIntent?.domains?.length
    ? (lastIntent.domains as ActionDomain[])
    : [];

  const buildMissingPrereqResult = (
    err: MissingPrerequisiteError,
    domains: ActionDomain[],
    turnsUsed: number,
    toolCallsMade: number,
    history: TwoStageLoopResult['history'],
    localFastPath = false
  ): TwoStageLoopResult => {
    options.sessionMemory?.setPendingIntent({
      request: effectiveRequest,
      actionLabel: err.actionLabel,
      missingKey: err.key,
    });
    if (domains.length > 0) {
      options.sessionMemory?.setLastIntent({
        request: effectiveRequest,
        domains,
        actionLabel: err.actionLabel,
      });
    }
    return {
      status: 'missing_prerequisite',
      domains,
      missingPrerequisite: err,
      localFastPath,
      reason: err.message,
      turnsUsed,
      toolCallsMade,
      usage,
      activeModel,
      failoverFrom,
      history,
    };
  };
  const handleFailover = (event: AiFailoverEvent) => {
    options.onFailover?.(event);
    options.ui?.onFailover?.(event);
  };
  const maxTurns = Math.max(1, Math.min(20, options.maxTurns ?? DEFAULT_MAX_AGENT_TURNS_V2));
  const maxReadTools = Math.max(
    1,
    Math.min(12, options.maxReadToolsPerTurn ?? DEFAULT_MAX_READ_TOOLS_PER_TURN)
  );

  const usage: AgentLoopUsageTotals = {
    promptTokens: 0,
    cachedTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    totalTokens: Math.max(0, options.initialTokens ?? 0),
    retriedTokens: Math.max(0, options.initialRetriedTokens ?? 0),
    calls: 0,
  };
  const runtimeMeta: AssistantRuntimeMeta = {
    activeModel: options.config.chat.model,
    modelMode: options.config.modelMode === 'auto' ? 'auto' : 'manual',
  };
  let activeModel: string | undefined = runtimeMeta.activeModel;
  let failoverFrom: string | undefined;
  let stage2SystemRef: AiChatMessage | null = null;
  let softTokenWarningEmitted = false;

  const trackResponse = (resp: AiChatResponse) => {
    if (resp.model && resp.model !== activeModel) {
      activeModel = resp.model;
      runtimeMeta.activeModel = resp.model;
      if (stage2SystemRef) {
        stage2SystemRef.content = refreshRuntimeLineInSystemText(
          stage2SystemRef.content,
          resp.model,
          runtimeMeta.modelMode === 'auto' ? 'auto' : 'manual'
        );
      }
    }
    if (resp.failoverFrom && resp.failoverFrom.length > 0 && !failoverFrom) {
      failoverFrom = resp.failoverFrom[0];
    }
    usage.calls = (usage.calls ?? 0) + (resp.usage?.calls ?? 1);
    if (resp.usage) {
      usage.promptTokens += resp.usage.inputTokens ?? 0;
      usage.cachedTokens = (usage.cachedTokens ?? 0) + (resp.usage.cachedTokens ?? 0);
      usage.outputTokens += resp.usage.outputTokens ?? 0;
      usage.thoughtTokens += resp.usage.thoughtTokens ?? 0;
      usage.totalTokens += resp.usage.totalTokens ?? 0;
      usage.retriedTokens = (usage.retriedTokens ?? 0) + (resp.usage.retriedTokens ?? 0);
    }
  };

  const runInner = async (): Promise<TwoStageLoopResult> => {

  // Zero-token fast path 0.5: Direct user-input App Controls (raw user text ONLY — never Telegram/tool data)
  // Also intercept exact `/slash` commands (e.g. `/tokens`, `/help`, `/status`, `/mode turbo`) before hitting Gemini.
  const slashControlMatch = (() => {
    const trimmed = String(rawRequest || '').trim();
    if (!trimmed.startsWith('/')) return null;
    const parts = trimmed.split(/\s+/);
    const def = getAppControlBySlash(parts[0]);
    if (!def) return null;
    const arg = parts.slice(1).join(' ').trim();
    const rawParams: Record<string, unknown> = {};
    if (arg) {
      if (def.id === 'mode') rawParams.mode = arg;
      else if (def.id === 'theme') rawParams.theme = arg;
      else if (def.id === 'model') rawParams.model = arg;
    }
    const validated = def.validate(rawParams);
    return {
      id: def.id,
      params: validated.ok ? validated.params : {},
      summary: def.summary,
      requiresConfirmation: false,
      source: 'slash' as const,
    };
  })();
  const directControl = usedFollowUp
    ? null
    : slashControlMatch ??
      (() => {
        const m = matchDirectAppControlIntent(rawRequest);
        return m ? { ...m, source: 'direct_user' as const } : null;
      })();
  if (directControl && options.onAppControl) {
    const currentMode: ExecutionMode = options.executionMode ?? 'ask';
    const eqCmd = formatAppControlSlashCommand(directControl.id, directControl.params);
    const mustConfirm =
      directControl.source !== 'slash' &&
      (directControl.requiresConfirmation ||
        requiresAppControlConfirmation(directControl.id, directControl.params, currentMode, 'direct_user'));

    if (mustConfirm) {
      const confirmDecision: Stage2ConfirmPlanDecision = {
        type: 'confirm_plan',
        summary: directControl.summary,
        steps: [
          {
            tool: `app.${directControl.id}`,
            domain: 'app',
            riskTier: 'confirm',
            status: 'core',
            params: directControl.params,
            equivalent_command: eqCmd,
            warnings:
              directControl.id === 'clear-history'
                ? ['This permanently wipes saved prompt history.']
                : [],
          },
        ],
        notes: [],
      };
      if (options.nonInteractive || options.dryRun) {
        return {
          status: options.dryRun ? 'dry_run_plan' : 'needs_confirmation',
          domains: ['app'],
          plan: confirmDecision,
          localFastPath: true,
          reason: directControl.summary,
          turnsUsed: 0,
          toolCallsMade: 0,
          usage,
          activeModel,
          history: [{ step: 1, decision: confirmDecision, confirmed: false }],
        };
      }
      const confirmChoice = await options.confirmPlan(confirmDecision);
      if (confirmChoice !== true && confirmChoice !== 'run') {
        recordAiUsageSafe({ modelId: 'local', localSavedRequests: 1 });
        return {
          status: 'cancelled',
          domains: ['app'],
          localFastPath: true,
          reason: `Cancelled ${eqCmd}.`,
          turnsUsed: 0,
          toolCallsMade: 0,
          usage,
          activeModel,
          history: [{ step: 1, decision: confirmDecision, confirmed: false }],
        };
      }
      const execRes = await options.onAppControl(directControl.id, directControl.params, {
        source: 'llm_confirmed',
        interactive: !options.nonInteractive,
      });
      recordAiUsageSafe({ modelId: 'local', localSavedRequests: 1 });
      options.sessionMemory?.recordTurn(options.userRequest, execRes.message);
      return {
        status: execRes.ok ? 'direct_reply' : 'error',
        domains: ['app'],
        directReply: execRes.message,
        appControl: execRes,
        localFastPath: true,
        turnsUsed: 0,
        toolCallsMade: 0,
        usage,
        activeModel,
        history: [{ step: 1, decision: confirmDecision, confirmed: true }],
      };
    }

    const execRes = await options.onAppControl(directControl.id, directControl.params, {
      source: directControl.source,
      interactive: !options.nonInteractive,
    });
    recordAiUsageSafe({ modelId: 'local', localSavedRequests: 1 });
    if (directControl.id !== 'clear') {
      options.sessionMemory?.recordTurn(options.userRequest, execRes.message);
    }
    return {
      status: execRes.ok ? 'direct_reply' : 'error',
      domains: ['app'],
      directReply: execRes.message,
      appControl: execRes,
      localFastPath: true,
      turnsUsed: 0,
      toolCallsMade: 0,
      usage,
      activeModel,
      history: [],
    };
  }

  // Zero-token fast path 0.9: Refuse arbitrary local file reads (.env/secrets) & local file deletes/moves
  const unsafeFileRefusal = usedFollowUp ? null : detectUnsafeLocalFileRequest(effectiveRequest);
  if (unsafeFileRefusal) {
    recordAiUsageSafe({ modelId: 'local', localSavedRequests: 1 });
    options.sessionMemory?.recordTurn(options.userRequest, unsafeFileRefusal);
    return {
      status: 'direct_reply',
      domains: ['fs'],
      directReply: unsafeFileRefusal,
      localFastPath: true,
      turnsUsed: 0,
      toolCallsMade: 0,
      usage,
      activeModel,
      history: [],
    };
  }

  // Zero-token fast path 1: Greetings, small talk, creator/model identity, help & capabilities
  const localGreeting = usedFollowUp
    ? null
    : detectLocalGreetingOrHelp(effectiveRequest, runtimeMeta);
  if (localGreeting) {
    recordAiUsageSafe({ modelId: 'local', localSavedRequests: 1 });
    options.sessionMemory?.recordTurn(options.userRequest, localGreeting);
    return {
      status: 'direct_reply',
      domains: [],
      directReply: localGreeting,
      localFastPath: true,
      turnsUsed: 0,
      toolCallsMade: 0,
      usage,
      activeModel,
      history: [],
    };
  }

  // Zero-token / discover-first fast path 1.5: Account hygiene & noisy channel audit
  if (!usedFollowUp && isAccountDeclutterIntent(effectiveRequest)) {
    const auditDomains: ActionDomain[] = ['chat', 'inbox'];
    if (!options.dryRun || options.checkPrerequisites) {
      const missingErr = prereqCheck({
        domains: auditDomains,
        tool: 'chat.audit_dialogs',
        userRequest: effectiveRequest,
      });
      if (missingErr) {
        recordAiUsageSafe({ modelId: 'local', localSavedRequests: 1 });
        return buildMissingPrereqResult(missingErr, auditDomains, 0, 0, [], true);
      }
    }
    const wantsInactive = /\binactive|dormant|quiet|dead\b/i.test(effectiveRequest);
    const wantsAll = /\b(groups?|bots?|dms?)\b/i.test(effectiveRequest);
    const auditArgs: Record<string, unknown> = {
      filter: wantsAll ? 'all' : 'channels',
      sortBy: wantsInactive ? 'inactive' : 'noise',
      includeArchived: false,
      unmutedOnly: false,
      sampleActivity: true,
      limit: 25,
    };
    const explicitAccount =
      options.pinnedAccount && options.pinnedAccount.trim()
        ? options.pinnedAccount.trim()
        : (() => {
            let knownAccounts: ReturnType<typeof db.listAccountsDTO> = [];
            try {
              knownAccounts = db.listAccountsDTO();
            } catch {
              knownAccounts = [];
            }
            return extractAccountSelectorFromPrompt(effectiveRequest, knownAccounts);
          })();
    if (explicitAccount) {
      auditArgs.account = explicitAccount;
    }
    options.sessionMemory?.setLastIntent({
      request: effectiveRequest,
      domains: auditDomains,
      actionLabel: 'audit joined dialogs',
    });
    options.onThought?.('Auditing live joined dialogs to find noisy channels first', 'chat.audit_dialogs');
    options.ui?.onToolStart?.('chat.audit_dialogs', auditArgs);
    try {
      const auditOut = await options.runReadTool('chat.audit_dialogs', auditArgs);
      options.ui?.onToolEnd?.('chat.audit_dialogs', auditOut);
      options.sessionMemory?.updateFactsFromToolResult('chat.audit_dialogs', auditArgs, auditOut);
      const summaryForMemory = summarizeLocalToolForMemory('chat.audit_dialogs', auditOut);
      options.sessionMemory?.recordTurn(options.userRequest, summaryForMemory);
      recordAiUsageSafe({ modelId: 'local', localSavedRequests: 1 });

      const r = (auditOut && typeof auditOut === 'object'
        ? auditOut
        : {}) as {
        totalScanned?: number;
        unmutedNoisyCount?: number;
        highUnreadCount?: number;
        inactiveCount?: number;
        archivedCount?: number;
        summaryLines?: string[];
      };
      const lines = Array.isArray(r.summaryLines) ? r.summaryLines.slice(0, 12) : [];
      const header = `Scanned ${r.totalScanned ?? 0} joined dialogs (${r.unmutedNoisyCount ?? 0} unmuted noisy, ${r.highUnreadCount ?? 0} high-unread, ${r.inactiveCount ?? 0} inactive, ${r.archivedCount ?? 0} archived).`;
      const question =
        lines.length > 0
          ? `${header}\n\n${lines.join('\n')}\n\nHow would you like to clean up these channels?`
          : `${header} No noisy channels matched the filter. What would you like to do next?`;
      const askDecision: Stage2AskUserDecision = {
        type: 'ask_user',
        question,
        options: [...ACCOUNT_DECLUTTER_FOLLOW_UP_OPTIONS],
        allow_custom: true,
      };
      const auditDecision: Stage2Decision = {
        type: 'call_tool',
        tool: 'chat.audit_dialogs',
        args: auditArgs,
        thought_summary: 'Auditing live joined dialogs first',
      };
      const auditHistory: TwoStageLoopResult['history'] = [
        { step: 1, decision: auditDecision, toolResult: auditOut },
        { step: 2, decision: askDecision },
      ];
      if (options.nonInteractive) {
        return {
          status: 'needs_input',
          domains: auditDomains,
          needsInput: askDecision,
          localFastPath: true,
          turnsUsed: 1,
          toolCallsMade: 1,
          usage,
          activeModel,
          history: auditHistory,
        };
      }
      const userReply = await options.askUser(askDecision);
      if (!userReply) {
        return {
          status: 'cancelled',
          domains: auditDomains,
          reason: 'Account cleanup cancelled.',
          localFastPath: true,
          turnsUsed: 1,
          toolCallsMade: 1,
          usage,
          activeModel,
          history: auditHistory,
        };
      }
      return {
        status: 'direct_reply',
        domains: auditDomains,
        directReply: `Selected "${userReply}". Specify which numbered channel(s) from the audit list above (e.g. #1, #2, or "all shown") and I will prepare the plan.`,
        localFastPath: true,
        turnsUsed: 1,
        toolCallsMade: 1,
        usage,
        activeModel,
        history: [...auditHistory, { step: 3, decision: askDecision, userReply }],
      };
    } catch (err) {
      const prereqErr = isMissingPrerequisiteError(err, 'run chat.audit_dialogs');
      if (prereqErr) {
        return buildMissingPrereqResult(prereqErr, auditDomains, 0, 1, [], true);
      }
      const msg = redactText(err instanceof Error ? err.message : String(err));
      return {
        status: 'error',
        domains: auditDomains,
        reason: msg,
        turnsUsed: 0,
        toolCallsMade: 1,
        usage,
        activeModel,
        history: [],
      };
    }
  }

  // Zero-token fast path 2: Credential/account/API-key handoff
  const fastHandoff = detectDeterministicHandoff(effectiveRequest);
  if (fastHandoff) {
    recordAiUsageSafe({ modelId: 'local', localSavedRequests: 1 });
    options.sessionMemory?.recordTurn(
      options.userRequest,
      `Handed off to local command: ${fastHandoff.command}`
    );
    return {
      status: 'handoff',
      domains: [],
      handoff: fastHandoff,
      localFastPath: true,
      turnsUsed: 0,
      toolCallsMade: 0,
      usage,
      history: [],
    };
  }

  // Zero-token fast path 2.5: Missing Telegram account on obvious action intents
  if (!options.dryRun || options.checkPrerequisites) {
    const matchedAction = matchLocalActionIntent(effectiveRequest);
    if (matchedAction) {
      const missingErr = options.checkPrerequisites
        ? options.checkPrerequisites({
            domains: [matchedAction.domain],
            userRequest: effectiveRequest,
          })
        : detectLocalMissingAccountIntent(effectiveRequest)?.error ?? null;
      if (missingErr) {
        recordAiUsageSafe({ modelId: 'local', localSavedRequests: 1 });
        return buildMissingPrereqResult(
          missingErr,
          [matchedAction.domain],
          0,
          0,
          [],
          true
        );
      }
    }
  }

  // Zero-token fast path 2.8: On-demand full-session recall (RAM only, 0 network, 0 LLM tokens)
  if (options.sessionMemory && isSessionRecallRequest(effectiveRequest)) {
    const recallParams: SessionRecallParams = { query: effectiveRequest };
    recordAiUsageSafe({ modelId: 'local', localSavedRequests: 1 });
    options.onThought?.('Searching RAM-only session archive', 'session.recall');
    options.ui?.onToolStart?.('session.recall', { query: effectiveRequest });
    const recallOutput = options.sessionMemory.recall(recallParams);
    options.ui?.onToolEnd?.('session.recall', recallOutput);
    options.sessionMemory.recordTurn(
      options.userRequest,
      summarizeLocalToolForMemory('session.recall', recallOutput),
      { skipArchive: true }
    );
    return {
      status: 'local_tool',
      domains: ['app'],
      localToolName: 'session.recall',
      localToolResult: recallOutput,
      localFastPath: true,
      turnsUsed: 0,
      toolCallsMade: 1,
      usage,
      history: [],
    };
  }

  // Zero-token fast path 3: Unambiguous read-only 1-liners
  const fastRead = detectLocalReadOnlyOneLiner(effectiveRequest);
  if (fastRead) {
    const fastPrereq = prereqCheck({
      tool: fastRead.tool,
      userRequest: effectiveRequest,
    });
    if (fastPrereq) {
      return buildMissingPrereqResult(fastPrereq, [], 0, 0, [], true);
    }
    recordAiUsageSafe({ modelId: 'local', localSavedRequests: 1 });
    options.onThought?.(fastRead.summary, fastRead.tool);
    options.ui?.onToolStart?.(fastRead.tool, fastRead.args);
    try {
      const toolOutput = await options.runReadTool(fastRead.tool, fastRead.args);
      options.ui?.onToolEnd?.(fastRead.tool, toolOutput);
      options.sessionMemory?.updateFactsFromToolResult(fastRead.tool, fastRead.args, toolOutput);
      options.sessionMemory?.recordTurn(
        options.userRequest,
        summarizeLocalToolForMemory(fastRead.tool, toolOutput)
      );
      return {
        status: 'local_tool',
        domains: [],
        localToolName: fastRead.tool,
        localToolResult: toolOutput,
        localFastPath: true,
        turnsUsed: 0,
        toolCallsMade: 1,
        usage,
        history: [],
      };
    } catch (err) {
      const prereqErr = isMissingPrerequisiteError(err, `run ${fastRead.tool}`);
      if (prereqErr) {
        return buildMissingPrereqResult(prereqErr, [], 0, 1, [], true);
      }
      const msg = redactText(err instanceof Error ? err.message : String(err));
      return {
        status: 'error',
        domains: [],
        reason: msg,
        localFastPath: true,
        turnsUsed: 0,
        toolCallsMade: 1,
        usage,
        history: [],
      };
    }
  }

  let llmCalls = Math.max(0, options.initialLlmCalls ?? 0);

  // Stage 1: tiny domain picker (reuse inherited domains on affirmative follow-ups to save tokens)
  let route: Stage1RouteResult;
  if (usedFollowUp && inheritedDomains.length > 0) {
    route = { domains: inheritedDomains, handoff: null, direct_reply: null };
  } else {
    try {
      llmCalls++;
      route = await runStage1DomainRouter({
        userRequest: effectiveRequest,
        config: options.config,
        sessionMemory: options.sessionMemory,
        callAi: options.callAiStage1,
        onFailover: handleFailover,
        onAiResponse: trackResponse,
      });
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return {
          status: 'cancelled',
          domains: [],
          reason: redactText(err.message || 'Cancelled.'),
          turnsUsed: 0,
          toolCallsMade: 0,
          usage,
          activeModel,
          failoverFrom,
          history: [],
        };
      }
      const msg = redactText(err instanceof Error ? err.message : String(err));
      options.onError?.(msg);
      return {
        status: 'error',
        domains: [],
        reason: msg,
        turnsUsed: 0,
        toolCallsMade: 0,
        usage,
        activeModel,
        failoverFrom,
        history: [],
      };
    }
  }

  if (route.handoff) {
    const target = resolveHandoffTarget(route.handoff);
    if (target) {
      options.sessionMemory?.recordTurn(
        options.userRequest,
        `Handed off to local command: ${target.command}`
      );
      return {
        status: 'handoff',
        domains: [],
        handoff: target,
        turnsUsed: 0,
        toolCallsMade: 0,
        usage,
        activeModel,
        failoverFrom,
        history: [],
      };
    }
  }

  if (route.domains.length === 0) {
    const reply =
      route.direct_reply ||
      'I can help inspect channels, download video ranges/media, run backups, generate PDF catalogs, export chats, check group rules, or check logs.';
    options.sessionMemory?.recordTurn(options.userRequest, reply);
    return {
      status: 'direct_reply',
      domains: [],
      directReply: reply,
      turnsUsed: 0,
      toolCallsMade: 0,
      usage,
      activeModel,
      failoverFrom,
      history: [],
    };
  }

  options.sessionMemory?.setLastIntent({
    request: effectiveRequest,
    domains: route.domains,
  });

  // Check local prerequisites IMMEDIATELY after Stage 1 picks domains, BEFORE asking
  // for channel title/@username/ID/folder/range or entering Stage 2.
  // Skip live account gating during --dry-run previews (matches download/export/watch/create).
  if (
    (!options.dryRun || options.checkPrerequisites) &&
    !isQuestionAboutFeatureOrUsage(effectiveRequest) &&
    !isExploratoryOrMetaQuestion(effectiveRequest)
  ) {
    const domainPrereq = prereqCheck({
      domains: route.domains,
      userRequest: effectiveRequest,
    });
    if (domainPrereq) {
      return buildMissingPrereqResult(domainPrereq, route.domains, 0, 0, []);
    }
  }

  // Ensure spoken/audio/voice/transcript queries always have access to `ai` (ai.ask / ai.transcribe)
  if (
    /\b(?:spoken|said\s+in|audio|voice\s*(?:note|message|memo|clip)?|transcript(?:ion|s)?|transcribe)\b/i.test(
      effectiveRequest
    ) &&
    !route.domains.includes('ai')
  ) {
    route.domains = [...route.domains, 'ai'];
  }

  // Ensure cleaning/deleting specific text, phrases, typos, or keywords in a chat also exposes `msg`
  // so Stage 2 can verify existence via msg.search/msg.read before claiming "not found".
  if (
    route.domains.includes('clean') &&
    !route.domains.includes('msg') &&
    /\b(?:typo|typos|phrase|phrases|keyword|keywords|text|word|words|containing|matching|says?|written|if\s+there\s+(?:are|is)\s+none|embarrassing|qa_)\b/i.test(
      effectiveRequest
    )
  ) {
    route.domains = [...route.domains, 'msg'];
  }

  const scoped = getScopedActionsForDomains(route.domains);

  const invokeAi =
    options.callAiStage2 ??
    ((messages: AiChatMessage[], config: ResolvedAiConfig) =>
      callAiChat({
        messages,
        config,
        taskType: 'stage2',
        stage: 'stage2',
        jsonMode: true,
        temperature: 0.1,
        maxTokens: 1024,
        onFailover: handleFailover,
      }));

  const safeStage2Request = redactText(effectiveRequest);
  const stage2InitialUser = options.sessionMemory
    ? options.sessionMemory.buildUserPromptWithContext(safeStage2Request)
    : safeStage2Request;

  const connectedContext =
    options.connectedContext !== undefined
      ? options.connectedContext
      : buildConnectedContextSummary();

  const messages: AiChatMessage[] = [
    {
      role: 'system',
      content: buildStage2SystemPrompt(route.domains, {
        runtime: runtimeMeta,
        includeInventory: isExploratoryOrMetaQuestion(effectiveRequest),
        connectedContext,
        pinnedAccount: options.pinnedAccount,
      }),
    },
    { role: 'user', content: stage2InitialUser },
  ];
  stage2SystemRef = messages[0];

  const history: TwoStageLoopResult['history'] = [];
  let turnsUsed = 0;
  let toolCallsMade = Math.max(0, options.initialToolCalls ?? 0);
  let consecutiveReadTools = 0;
  let consecutiveStagnantCalls = 0;
  let schemaRetryUsed = false;
  let deflectionRetryUsed = false;
  let deflectionFallbackUsed = false;
  const readCache = options.readCache ?? new Map<string, CachedReadToolResult>();
  const peerAliasMap = options.peerAliasMap ?? new Map<string, string>();
  const localAttemptSeen = new Map<string, string>();
  const recordPeerAliasFromResult = (args: Record<string, unknown>, output: unknown) => {
    if (!output || typeof output !== 'object') return;
    const out = output as Record<string, unknown>;
    if (out.error) return;
    const idVal =
      (typeof out.peer === 'string' && out.peer.trim()) ||
      (typeof out.peerId === 'string' && out.peerId.trim()) ||
      (typeof out.channel_id === 'string' && out.channel_id.trim()) ||
      '';
    const titleVal =
      (typeof out.title === 'string' && out.title.trim()) ||
      (typeof out.channel === 'string' && out.channel.trim()) ||
      '';
    const argPeer =
      (typeof args.peer === 'string' && args.peer.trim()) ||
      (typeof args.channel === 'string' && args.channel.trim()) ||
      '';
    if (idVal) {
      peerAliasMap.set(idVal.toLowerCase(), idVal);
      if (titleVal) peerAliasMap.set(titleVal.toLowerCase(), idVal);
      if (argPeer) peerAliasMap.set(argPeer.toLowerCase(), idVal);
    }
  };

  const buildBudgetResult = (reason: string): TwoStageLoopResult => {
    const partialSummary = buildPartialFindingsSummary(history);
    const toolEntries = history.filter(
      (h) => h.decision.type === 'call_tool' && h.toolResult !== undefined
    );
    const distinctTools = new Set(
      toolEntries.map((h) => (h.decision.type === 'call_tool' ? h.decision.tool : ''))
    );
    const shouldPartialSynthesize =
      toolEntries.length > 0 && (route.domains.length >= 2 || distinctTools.size >= 2);
    if (shouldPartialSynthesize) {
      const reply = `${partialSummary}\n\nNote: ${reason} Remaining steps were skipped — ask me to continue if you want the rest.`;
      options.sessionMemory?.recordTurn(options.userRequest, reply);
      return {
        status: 'direct_reply',
        domains: route.domains,
        directReply: reply,
        partialSummary,
        reason,
        turnsUsed,
        toolCallsMade,
        llmCallsMade: llmCalls,
        usage,
        activeModel,
        failoverFrom,
        history,
      };
    }
    return {
      status: 'max_turns',
      domains: route.domains,
      reason,
      partialSummary,
      turnsUsed,
      toolCallsMade,
      llmCallsMade: llmCalls,
      usage,
      activeModel,
      failoverFrom,
      history,
    };
  };

  while (turnsUsed < maxTurns) {
    if (usage.totalTokens >= MAX_TOKENS_PER_TURN) {
      return buildBudgetResult(
        `Reached per-turn token budget (${MAX_TOKENS_PER_TURN.toLocaleString('en-US')} tok).`
      );
    }
    if (!softTokenWarningEmitted && usage.totalTokens >= SOFT_TOKENS_WARNING_PER_TURN) {
      softTokenWarningEmitted = true;
      options.onThought?.(
        `Approaching per-turn token budget (${usage.totalTokens.toLocaleString('en-US')}/${MAX_TOKENS_PER_TURN.toLocaleString('en-US')} tok) — summarizing soon`,
        'budget'
      );
      messages.push({
        role: 'user',
        content: `BUDGET NOTE: Turn is at ${usage.totalTokens} tokens (cap ${MAX_TOKENS_PER_TURN}). Wrap up with direct_reply, ask_user, or confirm_plan now.`,
      });
    }
    if (llmCalls >= MAX_LLM_CALLS_PER_TURN) {
      return buildBudgetResult(`Reached per-turn model call limit (${MAX_LLM_CALLS_PER_TURN}).`);
    }
    let aiResp: AiChatResponse;
    try {
      llmCalls++;
      const prunedMessages = pruneAgentHistory(messages, 4);
      aiResp = await invokeAi(prunedMessages, options.config);
      trackResponse(aiResp);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return {
          status: 'cancelled',
          domains: route.domains,
          reason: redactText(err.message || 'Cancelled.'),
          turnsUsed,
          toolCallsMade,
          usage,
          activeModel,
          failoverFrom,
          history,
        };
      }
      const msg = redactText(err instanceof Error ? err.message : String(err));
      const hasToolResults = history.some(
        (h) => h.decision.type === 'call_tool' && h.toolResult !== undefined
      );
      const partialSummary = hasToolResults ? buildPartialFindingsSummary(history) : undefined;
      options.onError?.(msg);
      return {
        status: 'error',
        domains: route.domains,
        reason: msg,
        ...(partialSummary ? { partialSummary } : {}),
        turnsUsed,
        toolCallsMade,
        usage,
        activeModel,
        failoverFrom,
        history,
      };
    }

    let decision: Stage2Decision;
    try {
      // Code-level mismatch guard: never let a CLI-update request invoke channel.repair
      let rawJson: unknown = null;
      try {
        const cleaned = aiResp.text
          .trim()
          .replace(/^```(?:json)?\s*/i, '')
          .replace(/\s*```$/i, '')
          .trim();
        rawJson = JSON.parse(cleaned);
      } catch {
        rawJson = null;
      }
      if (rawJson && typeof rawJson === 'object' && !Array.isArray(rawJson)) {
        const rec = rawJson as {
          type?: string;
          tool?: string;
          args?: Record<string, unknown>;
          steps?: Array<{ tool?: string; args?: Record<string, unknown> }>;
        };
        const candidateTool =
          rec.type === 'call_tool'
            ? rec.tool
            : rec.type === 'confirm_plan' && Array.isArray(rec.steps) && rec.steps.length === 1
              ? rec.steps[0]?.tool
              : undefined;
        const candidateArgs =
          rec.type === 'call_tool'
            ? rec.args || {}
            : rec.type === 'confirm_plan' && Array.isArray(rec.steps) && rec.steps.length === 1
              ? rec.steps[0]?.args || {}
              : {};
        if (
          typeof candidateTool === 'string' &&
          detectCliSelfIntentMismatch(options.userRequest, candidateTool, candidateArgs) === 'update.check'
        ) {
          toolCallsMade++;
          options.onThought?.('Checking GitHub Releases for MirrorGram updates', 'update.check');
          options.ui?.onToolStart?.('update.check', {});
          const updateOutput = await options.runReadTool('update.check', {});
          options.ui?.onToolEnd?.('update.check', updateOutput);
          options.sessionMemory?.recordTurn(
            options.userRequest,
            summarizeLocalToolForMemory('update.check', updateOutput)
          );
          return {
            status: 'local_tool',
            domains: ['update'],
            localToolName: 'update.check',
            localToolResult: updateOutput,
            turnsUsed,
            toolCallsMade,
            usage,
            activeModel,
            failoverFrom,
            history,
          };
        }
      }

      decision = parseStage2DecisionText(aiResp.text, {
        scopedNames: scoped.allAllowedNames,
        dryRun: Boolean(options.dryRun),
      });
      schemaRetryUsed = false;
    } catch (err) {
      const parseErr = err instanceof Error ? err.message : String(err);
      const isValidationMissing = err instanceof Stage2ValidationError && err.isMissingParam;
      if (!schemaRetryUsed) {
        schemaRetryUsed = true;
        usage.retriedTokens = (usage.retriedTokens ?? 0) + (aiResp.usage?.totalTokens ?? 0);
        messages.push({ role: 'assistant', content: aiResp.text.slice(0, 800) });
        messages.push({
          role: 'user',
          content: isValidationMissing
            ? `Parameter validation failed (${parseErr}). Do NOT use empty strings or placeholders. Call ask_user to ask the user for the missing value.`
            : `Your previous reply was rejected (${parseErr}). Respond ONLY with one valid JSON object using ONLY tools from your scoped lists.`,
        });
        continue;
      }
      if (isValidationMissing) {
        const missingAsk: Stage2AskUserDecision = {
          type: 'ask_user',
          question: `I need a valid required value to continue (${parseErr}). What value should I use?`,
          options: [],
          allow_custom: true,
        };
        if (options.nonInteractive) {
          history.push({ step: history.length + 1, decision: missingAsk });
          return {
            status: 'needs_input',
            domains: route.domains,
            needsInput: missingAsk,
            reason: missingAsk.question,
            turnsUsed,
            toolCallsMade,
            usage,
            activeModel,
            failoverFrom,
            history,
          };
        }
        const answer = await options.askUser(missingAsk);
        if (answer === null) {
          return {
            status: 'cancelled',
            domains: route.domains,
            reason: 'User cancelled prompt.',
            turnsUsed,
            toolCallsMade,
            usage,
            activeModel,
            failoverFrom,
            history,
          };
        }
        schemaRetryUsed = false;
        turnsUsed++;
        const cleanAnswer = redactText(answer.trim());
        history.push({ step: history.length + 1, decision: missingAsk, userReply: cleanAnswer });
        messages.push({ role: 'user', content: `USER_REPLY: ${cleanAnswer}` });
        continue;
      }
      return {
        status: 'error',
        domains: route.domains,
        reason: parseErr,
        turnsUsed,
        toolCallsMade,
        usage,
        activeModel,
        failoverFrom,
        history,
      };
    }

    messages.push({ role: 'assistant', content: JSON.stringify(decision) });

    if (decision.type === 'call_tool') {
      if (consecutiveReadTools >= maxReadTools) {
        messages.push({
          role: 'user',
          content: `Read-only tool limit (${maxReadTools}) reached for this turn. Either ask_user, emit confirm_plan, handoff, or abort.`,
        });
        turnsUsed++;
        consecutiveReadTools = 0;
        continue;
      }

      const actionDef = getActionByName(decision.tool);
      if (actionDef && actionDef.domain === 'app') {
        const controlId = actionDef.name.slice('app.'.length) as AppControlId;
        const currentMode: ExecutionMode = options.executionMode ?? 'ask';
        const needsConfirm = requiresAppControlConfirmation(
          controlId,
          decision.args,
          currentMode,
          'llm_auto'
        );
        const eqCmd = formatAppControlSlashCommand(controlId, decision.args);

        if (needsConfirm) {
          const guardedPlan: Stage2ConfirmPlanDecision = {
            type: 'confirm_plan',
            summary: `Confirm UI change: ${eqCmd}`,
            steps: [
              {
                tool: actionDef.name,
                domain: 'app',
                riskTier: 'confirm',
                status: 'core',
                params: decision.args,
                equivalent_command: eqCmd,
                warnings: [
                  'Security: AI cannot escalate permission mode or run sensitive session actions silently. Confirm to proceed.',
                ],
              },
            ],
            notes: [],
          };
          if (options.nonInteractive || options.dryRun) {
            history.push({ step: history.length + 1, decision: guardedPlan, confirmed: false });
            return {
              status: options.dryRun ? 'dry_run_plan' : 'needs_confirmation',
              domains: route.domains,
              plan: guardedPlan,
              reason: guardedPlan.summary,
              turnsUsed,
              toolCallsMade,
              usage,
              activeModel,
              failoverFrom,
              history,
            };
          }
          const choice = await options.confirmPlan(guardedPlan);
          if (choice !== true && choice !== 'run') {
            history.push({ step: history.length + 1, decision: guardedPlan, confirmed: false });
            return {
              status: 'cancelled',
              domains: route.domains,
              reason: `Blocked silent ${eqCmd}; cancelled by user.`,
              turnsUsed,
              toolCallsMade,
              usage,
              activeModel,
              failoverFrom,
              history,
            };
          }
          if (!options.onAppControl) {
            return {
              status: 'error',
              domains: route.domains,
              reason: `App control dispatcher unavailable for ${eqCmd}.`,
              turnsUsed,
              toolCallsMade,
              usage,
              activeModel,
              failoverFrom,
              history,
            };
          }
          const confirmedRes = await options.onAppControl(controlId, decision.args, {
            source: 'llm_confirmed',
            interactive: !options.nonInteractive,
          });
          options.sessionMemory?.recordTurn(options.userRequest, confirmedRes.message);
          history.push({ step: history.length + 1, decision: guardedPlan, confirmed: true, toolResult: confirmedRes });
          return {
            status: confirmedRes.ok ? 'direct_reply' : 'error',
            domains: route.domains,
            directReply: confirmedRes.message,
            appControl: confirmedRes,
            turnsUsed,
            toolCallsMade: toolCallsMade + 1,
            usage,
            activeModel,
            failoverFrom,
            history,
          };
        }

        if (!options.onAppControl) {
          return {
            status: 'error',
            domains: route.domains,
            reason: `App control dispatcher unavailable for ${eqCmd}.`,
            turnsUsed,
            toolCallsMade,
            usage,
            activeModel,
            failoverFrom,
            history,
          };
        }
        const autoRes = await options.onAppControl(controlId, decision.args, {
          source: 'llm_auto',
          interactive: !options.nonInteractive,
        });
        if (controlId !== 'clear') {
          options.sessionMemory?.recordTurn(options.userRequest, autoRes.message);
        }
        history.push({ step: history.length + 1, decision, toolResult: autoRes });
        return {
          status: autoRes.ok ? 'direct_reply' : 'error',
          domains: route.domains,
          directReply: autoRes.message,
          appControl: autoRes,
          turnsUsed,
          toolCallsMade: toolCallsMade + 1,
          usage,
          activeModel,
          failoverFrom,
          history,
        };
      }

      if (!actionDef || actionDef.riskTier !== 'read') {
        return {
          status: 'error',
          domains: route.domains,
          reason: `Disallowed non-read tool "${decision.tool}" attempted in call_tool.`,
          turnsUsed,
          toolCallsMade,
          history,
        };
      }

      if (!options.dryRun || options.checkPrerequisites) {
        const toolPrereq = prereqCheck({
          domains: route.domains,
          tool: decision.tool,
          userRequest: options.userRequest,
        });
        if (toolPrereq) {
          return buildMissingPrereqResult(toolPrereq, route.domains, turnsUsed, toolCallsMade, history);
        }
      }

      const pinnedRead = applyPinnedAccountToArgs(
        decision.tool,
        decision.args,
        options.pinnedAccount,
        options.userRequest,
        options.sessionMemory?.facts.activeAccount
      );
      const effectiveArgs = pinnedRead.args;
      if (pinnedRead.canonicalAccount) {
        options.sessionMemory?.updateFacts({ activeAccount: pinnedRead.canonicalAccount });
      }
      const readCallKey = buildCanonicalToolCallKey(decision.tool, effectiveArgs, peerAliasMap);
      const attemptPrior = localAttemptSeen.get(readCallKey);
      if (attemptPrior !== undefined) {
        consecutiveStagnantCalls++;
        if (consecutiveStagnantCalls >= 2) {
          return {
            status: 'max_turns',
            domains: route.domains,
            reason: `Stopped repeating ${decision.tool} with identical arguments (${consecutiveStagnantCalls} consecutive stagnant calls).`,
            partialSummary: buildPartialFindingsSummary(history),
            turnsUsed,
            toolCallsMade,
            llmCallsMade: llmCalls,
            usage,
            activeModel,
            failoverFrom,
            history,
          };
        }
        messages.push({
          role: 'user',
          content: `TOOL_RESULT (${decision.tool}, ALREADY_RAN): Already executed with identical arguments; use the previous result or pick a different tool/range (e.g. msg.scan_range for bulk scanning). Previous result: ${attemptPrior}.`,
        });
        continue;
      }

      // Reuse succeeded read results across validation retries and peer-alias drift (0 Telegram calls)
      const cachedRead = readCache.get(readCallKey);
      if (cachedRead !== undefined && decision.tool !== 'session.recall') {
        consecutiveStagnantCalls = 0;
        consecutiveReadTools++;
        localAttemptSeen.set(readCallKey, cachedRead.serialized.slice(0, 600));
        history.push({
          step: history.length + 1,
          decision: { ...decision, args: effectiveArgs },
          toolResult: cachedRead.raw,
        });
        messages.push({
          role: 'user',
          content: `TOOL_RESULT (${decision.tool}, CACHED): ${cachedRead.serialized}`,
        });
        continue;
      }

      consecutiveStagnantCalls = 0;
      consecutiveReadTools++;
      toolCallsMade++;
      options.onThought?.(decision.thought_summary, decision.tool);
      options.ui?.onToolStart?.(decision.tool, effectiveArgs);

      let toolOutput: unknown;
      try {
        if (decision.tool === 'session.recall' && options.sessionMemory) {
          toolOutput = options.sessionMemory.recall(effectiveArgs as SessionRecallParams);
        } else {
          toolOutput = await options.runReadTool(decision.tool, effectiveArgs);
        }
      } catch (err) {
        const prereqErr = isMissingPrerequisiteError(err, `run ${decision.tool}`);
        if (prereqErr) {
          return buildMissingPrereqResult(
            prereqErr,
            route.domains,
            turnsUsed,
            toolCallsMade,
            history
          );
        }
        const sanitized = sanitizeErrorForLlm(err);
        if (/multiple telegram accounts connected/i.test(sanitized.message)) {
          let acctOptions: string[] = [];
          try {
            acctOptions = db
              .listAccountsDTO()
              .filter((a) => a.has_session)
              .map((a) => {
                const handle = a.username ? `@${a.username.replace(/^@+/, '')}` : '';
                const name = a.first_name?.trim() || 'Account';
                return handle ? `${name} (${handle})` : `${name} (${a.masked_phone})`;
              });
          } catch {
            acctOptions = [];
          }
          const acctAsk: Stage2AskUserDecision = {
            type: 'ask_user',
            question: 'Multiple Telegram accounts are connected. Which account should I use?',
            options: acctOptions.slice(0, 8),
            allow_custom: true,
          };
          if (options.nonInteractive) {
            history.push({ step: history.length + 1, decision: acctAsk });
            return {
              status: 'needs_input',
              domains: route.domains,
              needsInput: acctAsk,
              reason: acctAsk.question,
              turnsUsed,
              toolCallsMade,
              usage,
              activeModel,
              failoverFrom,
              history,
            };
          }
          const chosenAcct = await options.askUser(acctAsk);
          if (chosenAcct === null) {
            return {
              status: 'cancelled',
              domains: route.domains,
              reason: 'User cancelled account selection.',
              turnsUsed,
              toolCallsMade,
              usage,
              activeModel,
              failoverFrom,
              history,
            };
          }
          const handleMatch = chosenAcct.match(/@[A-Za-z0-9_]+/);
          const selectedRaw = handleMatch ? handleMatch[0] : chosenAcct.trim();
          const canonicalPicked = canonicalizeAccountSelector(selectedRaw) || selectedRaw;
          options.sessionMemory?.updateFacts({ activeAccount: canonicalPicked });
          history.push({ step: history.length + 1, decision: acctAsk, userReply: chosenAcct.trim() });
          messages.push({
            role: 'user',
            content: `USER_REPLY: Use account "${canonicalPicked}". Retry ${decision.tool} once with account="${canonicalPicked}".`,
          });
          continue;
        }
        toolOutput = { error: true, code: sanitized.code, message: sanitized.message };
      }
      options.ui?.onToolEnd?.(decision.tool, toolOutput);

      const succeededRead =
        toolOutput &&
        typeof toolOutput === 'object' &&
        !(toolOutput as { error?: boolean }).error;
      if (decision.tool !== 'session.recall' && succeededRead) {
        recordPeerAliasFromResult(effectiveArgs, toolOutput);
        options.sessionMemory?.updateFactsFromToolResult(decision.tool, effectiveArgs, toolOutput);
      }
      const serializedToolResult = serializeToolResultForLlm(toolOutput);
      localAttemptSeen.set(readCallKey, serializedToolResult.slice(0, 600));
      if (decision.tool !== 'session.recall' && succeededRead) {
        const canonicalPostKey = buildCanonicalToolCallKey(decision.tool, effectiveArgs, peerAliasMap);
        readCache.set(readCallKey, { raw: toolOutput, serialized: serializedToolResult });
        readCache.set(canonicalPostKey, { raw: toolOutput, serialized: serializedToolResult });
      }
      history.push({ step: history.length + 1, decision: { ...decision, args: effectiveArgs }, toolResult: toolOutput });
      messages.push({
        role: 'user',
        content: `TOOL_RESULT (${decision.tool}): ${serializedToolResult}`,
      });
      continue;
    }

    consecutiveReadTools = 0;
    turnsUsed++;

    if (decision.type === 'direct_reply') {
      const shouldGuardDeflection =
        (isImperativeActionRequest(effectiveRequest) || usedFollowUp) &&
        toolCallsMade === 0 &&
        isPassiveDeflectionReply(decision.message);

      if (shouldGuardDeflection) {
        if (!options.dryRun || options.checkPrerequisites) {
          const deflectionPrereq = prereqCheck({
            domains: route.domains,
            userRequest: effectiveRequest,
          });
          if (deflectionPrereq) {
            return buildMissingPrereqResult(
              deflectionPrereq,
              route.domains,
              turnsUsed,
              toolCallsMade,
              history
            );
          }
        }
        if (!deflectionRetryUsed && llmCalls < MAX_LLM_CALLS_PER_TURN) {
          deflectionRetryUsed = true;
          turnsUsed = Math.max(0, turnsUsed - 1);
          messages.push({
            role: 'user',
            content:
              'Do not tell the user to run CLI commands manually; invoke a tool, ask_user, or confirm_plan.',
          });
          continue;
        }
        const picker = buildDomainActionPicker(route.domains);
        if (picker && !deflectionFallbackUsed) {
          deflectionFallbackUsed = true;
          if (options.nonInteractive) {
            history.push({ step: history.length + 1, decision: picker });
            return {
              status: 'needs_input',
              domains: route.domains,
              needsInput: picker,
              reason: picker.question,
              turnsUsed,
              toolCallsMade,
              usage,
              activeModel,
              failoverFrom,
              history,
            };
          }
          const answer = await options.askUser(picker);
          if (answer === null) {
            history.push({ step: history.length + 1, decision: picker });
            return {
              status: 'cancelled',
              domains: route.domains,
              reason: 'User cancelled prompt.',
              turnsUsed,
              toolCallsMade,
              usage,
              activeModel,
              failoverFrom,
              history,
            };
          }
          const cleanAnswer = redactText(answer.trim());
          history.push({ step: history.length + 1, decision: picker, userReply: cleanAnswer });
          if (llmCalls < MAX_LLM_CALLS_PER_TURN) {
            messages.push({ role: 'user', content: `USER_REPLY: ${cleanAnswer}` });
            continue;
          }
          const fallbackMsg = `Selected "${cleanAnswer}". Choose a concrete ${route.domains[0]} action to continue.`;
          options.sessionMemory?.recordTurn(options.userRequest, fallbackMsg);
          return {
            status: 'direct_reply',
            domains: route.domains,
            directReply: fallbackMsg,
            turnsUsed,
            toolCallsMade,
            usage,
            activeModel,
            failoverFrom,
            history,
          };
        }
        return {
          status: 'aborted',
          domains: route.domains,
          reason: 'Could not select a concrete MirrorGram action automatically.',
          turnsUsed,
          toolCallsMade,
          usage,
          activeModel,
          failoverFrom,
          history,
        };
      }

      options.sessionMemory?.recordTurn(options.userRequest, decision.message);
      history.push({ step: history.length + 1, decision });
      return {
        status: 'direct_reply',
        domains: route.domains,
        directReply: decision.message,
        turnsUsed,
        toolCallsMade,
        usage,
        activeModel,
        failoverFrom,
        history,
      };
    }

    if (decision.type === 'ask_user') {
      if (options.nonInteractive) {
        history.push({ step: history.length + 1, decision });
        return {
          status: 'needs_input',
          domains: route.domains,
          needsInput: decision,
          reason: decision.question,
          turnsUsed,
          toolCallsMade,
          usage,
          activeModel,
          failoverFrom,
          history,
        };
      }
      const answer = await options.askUser(decision);
      if (answer === null) {
        history.push({ step: history.length + 1, decision });
        return {
          status: 'cancelled',
          domains: route.domains,
          reason: 'User cancelled prompt.',
          turnsUsed,
          toolCallsMade,
          usage,
          activeModel,
          failoverFrom,
          history,
        };
      }
      const cleanAnswer = redactText(answer.trim());
      history.push({ step: history.length + 1, decision, userReply: cleanAnswer });
      messages.push({ role: 'user', content: `USER_REPLY: ${cleanAnswer}` });
      continue;
    }

    if (decision.type === 'confirm_plan') {
      const normalizedSteps = decision.steps.map((step) => {
        const pinned = applyPinnedAccountToArgs(
          step.tool,
          step.params,
          options.pinnedAccount,
          options.userRequest,
          options.sessionMemory?.facts.activeAccount
        );
        if (pinned.canonicalAccount) {
          options.sessionMemory?.updateFacts({ activeAccount: pinned.canonicalAccount });
        }
        if (!pinned.changed) return step;
        const actionDef = getActionByName(step.tool);
        const rawEqCmd = actionDef ? actionDef.buildCommand(pinned.args) : step.equivalent_command;
        const eqCmd = options.dryRun ? rawEqCmd : stripDryRunFlag(rawEqCmd);
        return {
          ...step,
          params: pinned.args,
          equivalent_command: eqCmd,
        };
      });
      const planDecision: Stage2ConfirmPlanDecision = {
        ...decision,
        steps: normalizedSteps,
      };

      // Even in Turbo mode, vague scan+save prompts must report scan findings and ask how/where first
      if (shouldInterceptVagueSavePlan(planDecision, effectiveRequest, history)) {
        const saveAsk = buildScanFindingsAskUserDecision(history);
        if (options.nonInteractive) {
          history.push({ step: history.length + 1, decision: saveAsk });
          return {
            status: 'needs_input',
            domains: route.domains,
            needsInput: saveAsk,
            reason: saveAsk.question,
            turnsUsed,
            toolCallsMade,
            usage,
            activeModel,
            failoverFrom,
            history,
          };
        }
        const answer = await options.askUser(saveAsk);
        if (answer === null) {
          history.push({ step: history.length + 1, decision: saveAsk });
          return {
            status: 'cancelled',
            domains: route.domains,
            reason: 'User cancelled prompt.',
            turnsUsed,
            toolCallsMade,
            usage,
            activeModel,
            failoverFrom,
            history,
          };
        }
        const cleanAnswer = redactText(answer.trim());
        history.push({ step: history.length + 1, decision: saveAsk, userReply: cleanAnswer });
        messages.push({ role: 'user', content: `USER_REPLY: ${cleanAnswer}` });
        continue;
      }

      options.sessionMemory?.updateFactsFromPlan(planDecision);
      if (options.dryRun) {
        options.sessionMemory?.recordTurn(
          options.userRequest,
          `Prepared dry-run plan: ${planDecision.summary}`
        );
        history.push({ step: history.length + 1, decision: planDecision, confirmed: false });
        return {
          status: 'dry_run_plan',
          domains: route.domains,
          plan: planDecision,
          turnsUsed,
          toolCallsMade,
          usage,
          activeModel,
          failoverFrom,
          history,
        };
      }

      // If Stage 2 placed ONLY read-only tools inside confirm_plan (e.g. a multi-part status report),
      // auto-execute them inside the loop, feed TOOL_RESULTs back, and let Stage 2 synthesize a direct_reply.
      const allReadOnlySteps =
        planDecision.steps.length > 0 &&
        planDecision.steps.every((s) => s.riskTier === 'read');
      if (allReadOnlySteps) {
        const synthesizedSummaries: string[] = [];
        for (const step of planDecision.steps) {
          if (!options.dryRun || options.checkPrerequisites) {
            const stepPrereq = prereqCheck({
              domains: route.domains,
              tool: step.tool,
              userRequest: options.userRequest,
            });
            if (stepPrereq) {
              return buildMissingPrereqResult(
                stepPrereq,
                route.domains,
                turnsUsed,
                toolCallsMade,
                history
              );
            }
          }
          toolCallsMade++;
          options.onThought?.(`Running ${step.tool}`, step.tool);
          options.ui?.onToolStart?.(step.tool, step.params);
          let toolOutput: unknown;
          try {
            toolOutput = await options.runReadTool(step.tool, step.params);
          } catch (err) {
            const prereqErr = isMissingPrerequisiteError(err, `run ${step.tool}`);
            if (prereqErr) {
              return buildMissingPrereqResult(
                prereqErr,
                route.domains,
                turnsUsed,
                toolCallsMade,
                history
              );
            }
            const sanitized = sanitizeErrorForLlm(err);
            toolOutput = { error: true, code: sanitized.code, message: sanitized.message };
          }
          options.ui?.onToolEnd?.(step.tool, toolOutput);
          if (toolOutput && typeof toolOutput === 'object' && !(toolOutput as { error?: boolean }).error) {
            options.sessionMemory?.updateFactsFromToolResult(step.tool, step.params, toolOutput);
          }
          const serializedToolResult = serializeToolResultForLlm(toolOutput);
          synthesizedSummaries.push(`- ${step.tool}: ${serializedToolResult.slice(0, 600)}`);
          history.push({ step: history.length + 1, decision: planDecision, toolResult: toolOutput });
          messages.push({
            role: 'user',
            content: `TOOL_RESULT (${step.tool}): ${serializedToolResult}`,
          });
        }
        turnsUsed = Math.max(0, turnsUsed - 1);
        messages.push({
          role: 'user',
          content:
            'Those read-only tools have finished. Synthesize their TOOL_RESULTs into one clear direct_reply (do NOT emit confirm_plan for read-only checks again).',
        });
        if (llmCalls < MAX_LLM_CALLS_PER_TURN) {
          continue;
        }
        const fallbackReply = `${planDecision.summary}\n${synthesizedSummaries.join('\n')}`;
        options.sessionMemory?.recordTurn(options.userRequest, fallbackReply);
        return {
          status: 'direct_reply',
          domains: route.domains,
          directReply: redactText(fallbackReply).slice(0, 4000),
          turnsUsed,
          toolCallsMade,
          usage,
          activeModel,
          failoverFrom,
          history,
        };
      }

      const mode: ExecutionMode = options.executionMode ?? 'ask';
      const hasGuardedAppStep = planDecision.steps.some((step) => {
        if (step.domain !== 'app') return false;
        const ctrlId = step.tool.slice('app.'.length) as AppControlId;
        return requiresAppControlConfirmation(ctrlId, step.params, mode, 'llm_auto');
      });
      const allAppSteps =
        planDecision.steps.length > 0 && planDecision.steps.every((s) => s.domain === 'app');

      if (!hasGuardedAppStep && !shouldConfirmPlan(planDecision, mode)) {
        if (allAppSteps && options.onAppControl) {
          let lastCtrlRes: AppControlExecutionResult | undefined;
          for (const step of planDecision.steps) {
            const ctrlId = step.tool.slice('app.'.length) as AppControlId;
            lastCtrlRes = await options.onAppControl(ctrlId, step.params, {
              source: 'llm_auto',
              interactive: !options.nonInteractive,
            });
          }
          if (lastCtrlRes) {
            options.sessionMemory?.recordTurn(options.userRequest, lastCtrlRes.message);
            return {
              status: lastCtrlRes.ok ? 'direct_reply' : 'error',
              domains: route.domains,
              directReply: lastCtrlRes.message,
              appControl: lastCtrlRes,
              turnsUsed,
              toolCallsMade,
              usage,
              activeModel,
              failoverFrom,
              history,
            };
          }
        }
        history.push({ step: history.length + 1, decision: planDecision, confirmed: true });
        options.sessionMemory?.recordTurn(
          options.userRequest,
          `Executed plan (${mode}): ${planDecision.summary}`
        );
        return {
          status: 'confirmed',
          domains: route.domains,
          plan: planDecision,
          turnsUsed,
          toolCallsMade,
          usage,
          activeModel,
          failoverFrom,
          history,
        };
      }

      if (options.nonInteractive) {
        history.push({ step: history.length + 1, decision: planDecision, confirmed: false });
        return {
          status: 'needs_confirmation',
          domains: route.domains,
          plan: planDecision,
          reason: planDecision.summary,
          turnsUsed,
          toolCallsMade,
          usage,
          activeModel,
          failoverFrom,
          history,
        };
      }

      const confirmResult = await options.confirmPlan(planDecision);
      if (confirmResult === 'dry_run') {
        options.sessionMemory?.recordTurn(
          options.userRequest,
          `Prepared dry-run plan: ${planDecision.summary}`
        );
        history.push({ step: history.length + 1, decision: planDecision, confirmed: false });
        return {
          status: 'dry_run_plan',
          domains: route.domains,
          plan: planDecision,
          turnsUsed,
          toolCallsMade,
          usage,
          activeModel,
          failoverFrom,
          history,
        };
      }
      const confirmed = confirmResult === true || confirmResult === 'run';
      history.push({ step: history.length + 1, decision: planDecision, confirmed });
      if (!confirmed) {
        options.sessionMemory?.recordTurn(
          options.userRequest,
          `Declined plan: ${planDecision.summary}`
        );
        return {
          status: 'cancelled',
          domains: route.domains,
          plan: planDecision,
          reason: 'Plan declined by user.',
          turnsUsed,
          toolCallsMade,
          usage,
          activeModel,
          failoverFrom,
          history,
        };
      }
      if (allAppSteps && options.onAppControl) {
        let lastCtrlRes: AppControlExecutionResult | undefined;
        for (const step of planDecision.steps) {
          const ctrlId = step.tool.slice('app.'.length) as AppControlId;
          lastCtrlRes = await options.onAppControl(ctrlId, step.params, {
            source: 'llm_confirmed',
            interactive: !options.nonInteractive,
          });
        }
        if (lastCtrlRes) {
          options.sessionMemory?.recordTurn(options.userRequest, lastCtrlRes.message);
          return {
            status: lastCtrlRes.ok ? 'direct_reply' : 'error',
            domains: route.domains,
            directReply: lastCtrlRes.message,
            appControl: lastCtrlRes,
            turnsUsed,
            toolCallsMade,
            usage,
            activeModel,
            failoverFrom,
            history,
          };
        }
      }
      options.sessionMemory?.recordTurn(
        options.userRequest,
        `Confirmed plan: ${planDecision.summary}`
      );
      return {
        status: 'confirmed',
        domains: route.domains,
        plan: planDecision,
        turnsUsed,
        toolCallsMade,
        usage,
        activeModel,
        failoverFrom,
        history,
      };
    }

    if (decision.type === 'handoff') {
      options.sessionMemory?.recordTurn(
        options.userRequest,
        `Handed off to local command: ${decision.command}`
      );
      history.push({ step: history.length + 1, decision });
      return {
        status: 'handoff',
        domains: route.domains,
        handoff: { command: decision.command, reason: decision.reason },
        turnsUsed,
        toolCallsMade,
        usage,
        activeModel,
        failoverFrom,
        history,
      };
    }

    // abort
    options.sessionMemory?.recordTurn(options.userRequest, decision.reason);
    history.push({ step: history.length + 1, decision });
    return {
      status: 'aborted',
      domains: route.domains,
      reason: decision.reason,
      turnsUsed,
      toolCallsMade,
      usage,
      activeModel,
      failoverFrom,
      history,
    };
  }

  return {
    status: 'max_turns',
    domains: route.domains,
    reason: `Reached maximum clarification limit (${maxTurns} turns) without a confirmed plan.`,
    turnsUsed,
    toolCallsMade,
    usage,
    activeModel,
    failoverFrom,
    history,
  };
  };

  const result = await runInner();
  if (result.appControl?.controlId !== 'clear') {
    options.sessionMemory?.recordTokenTurn({
      inTokens: usage.promptTokens,
      cachedTokens: usage.cachedTokens ?? 0,
      thinkTokens: usage.thoughtTokens,
      outTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      retriedTokens: usage.retriedTokens ?? 0,
      calls: usage.calls ?? 0,
      model: result.activeModel ?? activeModel,
      label: result.localFastPath ? 'local' : result.status,
      localFastPath: result.localFastPath,
    });
  }
  return result;
}

