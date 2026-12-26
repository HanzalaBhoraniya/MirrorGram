import { redactText } from '../../server/paths.ts';
import { loadRebrandRules } from '../../server/rebrand.ts';
import {
  getActionByName,
  getScopedActionsForDomains,
  parseStepReference,
  type ActionDomain,
} from './action_registry.ts';
import {
  DEFAULT_MAX_AGENT_TURNS_V2,
  DEFAULT_MAX_READ_TOOLS_PER_TURN,
  Stage2ValidationError,
  buildDomainActionPicker,
  buildStage2SystemPrompt,
  detectCliSelfIntentMismatch,
  detectDeterministicHandoff,
  detectLocalGreetingOrHelp,
  detectLocalReadOnlyOneLiner,
  isExploratoryOrMetaQuestion,
  isImperativeActionRequest,
  isPassiveDeflectionReply,
  parseStage2DecisionText,
  resolveHandoffTarget,
  runStage1DomainRouter,
  type AssistantRuntimeMeta,
  type Stage1RouteResult,
  type Stage2AskUserDecision,
  type Stage2ConfirmPlanDecision,
  type Stage2Decision,
} from './agent_router.ts';
import { isAffirmativeFollowUp, type SessionMemory } from './agent_session.ts';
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
import { shouldConfirmPlan, type ExecutionMode } from './execution_mode.ts';
import {
  MissingPrerequisiteError,
  checkPrerequisitesForDomainOrAction,
  detectLocalMissingAccountIntent,
  isMissingPrerequisiteError,
  isQuestionAboutFeatureOrUsage,
  matchLocalActionIntent,
} from './prerequisites.ts';

export const MAX_LLM_CALLS_PER_TURN = 12;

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
export function validateAgentDecision(raw: unknown): AgentDecision {
  if (!isPlainObject(raw)) {
    throw new Error('Agent decision must be a JSON object.');
  }
  const type = raw.type;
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
  /\b(CHANNEL_PRIVATE|FILE_REFERENCE_INVALID|FILE_REFERENCE_EXPIRED|FloodWaitError|FLOOD_WAIT_\d+|PEER_ID_INVALID|AUTH_KEY_UNREGISTERED|CHAT_ADMIN_REQUIRED|CHAT_WRITE_FORBIDDEN|USER_BANNED_IN_CHANNEL|EACCES|ENOSPC|EPERM|ENOENT|EROFS)\b/i;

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
  'peer',
  'inputEntity',
  'fileReference',
  'file_reference',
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
      if (CAPTION_KEYS.has(k) && typeof v === 'string') {
        const clean = redactText(v).replace(/\s+/g, ' ').trim();
        out[k] = clean.length > COMPACT_CAPTION_LEN ? `${clean.slice(0, COMPACT_CAPTION_LEN - 3)}...` : clean;
      } else {
        out[k] = compactToolResultForLlm(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

function summarizeOldToolResult(content: string): string {
  const m = content.match(/^TOOL_RESULT \(([^)]+)\):\s*(.*)$/s);
  if (!m) return content.slice(0, 160);
  const toolName = m[1];
  const body = m[2];
  const ids = Array.from(body.matchAll(/"(?:id|channel_id|msg_id|msgId|account_id)"\s*:\s*"?(-?\d+)"?/g))
    .slice(0, 6)
    .map((x) => x[1]);
  const totalMatch = body.match(/"total"\s*:\s*(\d+)/);
  const countPart = totalMatch ? ` total=${totalMatch[1]}` : '';
  const idPart = ids.length > 0 ? ` ids=[${ids.join(',')}]` : '';
  return `TOOL_RESULT (${toolName}): [summary${countPart}${idPart}]`;
}

/**
 * Keeps system prompt + original user request + last `maxTurns` turn pairs.
 * Older bulky TOOL_RESULT JSON payloads are collapsed to compact 1-line summaries
 * retaining resolved IDs/counts to stay well inside free-tier token budgets.
 */
export function pruneAgentHistory(
  messages: AiChatMessage[],
  maxTurns = 4
): AiChatMessage[] {
  const keepRecentCount = Math.max(2, maxTurns * 2);
  if (messages.length <= 2 + keepRecentCount) {
    return messages;
  }
  const head = messages.slice(0, 2);
  const middle = messages.slice(2, messages.length - keepRecentCount).map((msg) => {
    if (msg.role === 'user' && msg.content.startsWith('TOOL_RESULT (')) {
      return { role: 'user' as const, content: summarizeOldToolResult(msg.content) };
    }
    if (msg.content.length > 260) {
      return { role: msg.role, content: `${msg.content.slice(0, 250)}...` };
    }
    return msg;
  });
  const tail = messages.slice(messages.length - keepRecentCount);
  // Keep only the compact recent window plus summarized older actions
  const compactMiddle = middle.slice(-4);
  return [...head, ...compactMiddle, ...tail];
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

function applyPinnedAccountToArgs(
  toolName: string,
  args: Record<string, unknown>,
  pinnedAccount?: string
): { args: Record<string, unknown>; changed: boolean } {
  const cleanPin = pinnedAccount?.trim();
  if (!cleanPin) return { args, changed: false };
  const def = getActionByName(toolName);
  if (!def) return { args, changed: false };
  const props = (def.paramsSchema as { properties?: Record<string, unknown> } | undefined)?.properties;
  if (!props || !Object.prototype.hasOwnProperty.call(props, 'account')) {
    return { args, changed: false };
  }
  const existing = args.account;
  if (typeof existing === 'string' && existing.trim().length > 0) {
    return { args, changed: false };
  }
  if (existing !== undefined && existing !== null && typeof existing !== 'string') {
    return { args, changed: false };
  }
  return { args: { ...args, account: cleanPin }, changed: true };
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
  outputTokens: number;
  thoughtTokens: number;
  totalTokens: number;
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
  missingPrerequisite?: MissingPrerequisiteError;
  reason?: string;
  turnsUsed: number;
  toolCallsMade: number;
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
  nonInteractive?: boolean;
  connectedContext?: string;
  pinnedAccount?: string;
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
    outputTokens: 0,
    thoughtTokens: 0,
    totalTokens: 0,
  };
  const runtimeMeta: AssistantRuntimeMeta = {
    activeModel: options.config.chat.model,
    modelMode: options.config.modelMode === 'auto' ? 'auto' : 'manual',
  };
  let activeModel: string | undefined = runtimeMeta.activeModel;
  let failoverFrom: string | undefined;
  let stage2SystemRef: AiChatMessage | null = null;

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
    if (resp.usage) {
      usage.promptTokens += resp.usage.inputTokens ?? 0;
      usage.outputTokens += resp.usage.outputTokens ?? 0;
      usage.thoughtTokens += resp.usage.thoughtTokens ?? 0;
      usage.totalTokens += resp.usage.totalTokens ?? 0;
    }
  };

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

  let llmCalls = 0;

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

  const scoped = getScopedActionsForDomains(route.domains);

  const invokeAi =
    options.callAiStage2 ??
    ((messages: AiChatMessage[], config: ResolvedAiConfig) =>
      callAiChat({
        messages,
        config,
        taskType: 'stage2',
        jsonMode: true,
        temperature: 0.1,
        maxTokens: 2048,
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
  let toolCallsMade = 0;
  let consecutiveReadTools = 0;
  let schemaRetryUsed = false;
  let deflectionRetryUsed = false;
  let deflectionFallbackUsed = false;
  const seenReadToolCalls = new Map<string, string>();

  while (turnsUsed < maxTurns) {
    if (llmCalls >= MAX_LLM_CALLS_PER_TURN) {
      return {
        status: 'max_turns',
        domains: route.domains,
        reason: `Reached per-turn model call limit (${MAX_LLM_CALLS_PER_TURN}).`,
        turnsUsed,
        toolCallsMade,
        usage,
        activeModel,
        failoverFrom,
        history,
      };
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
      options.onError?.(msg);
      return {
        status: 'error',
        domains: route.domains,
        reason: msg,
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
      });
      schemaRetryUsed = false;
    } catch (err) {
      const parseErr = err instanceof Error ? err.message : String(err);
      const isValidationMissing = err instanceof Stage2ValidationError && err.isMissingParam;
      if (!schemaRetryUsed) {
        schemaRetryUsed = true;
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
        options.pinnedAccount
      );
      const effectiveArgs = pinnedRead.args;
      const canonicalArgs = JSON.stringify(
        Object.keys(effectiveArgs || {})
          .sort()
          .reduce<Record<string, unknown>>((acc, key) => {
            acc[key] = effectiveArgs[key];
            return acc;
          }, {})
      );
      const readCallKey = `${decision.tool}:${canonicalArgs}`;
      const priorSummary = seenReadToolCalls.get(readCallKey);
      if (priorSummary !== undefined) {
        messages.push({
          role: 'user',
          content: `TOOL_RESULT (${decision.tool}, ALREADY_RAN): You already executed this exact call in this turn. Previous result: ${priorSummary}. Do NOT call it again — respond now with direct_reply, confirm_plan, ask_user, or abort.`,
        });
        continue;
      }

      consecutiveReadTools++;
      toolCallsMade++;
      options.onThought?.(decision.thought_summary, decision.tool);
      options.ui?.onToolStart?.(decision.tool, effectiveArgs);

      let toolOutput: unknown;
      try {
        toolOutput = await options.runReadTool(decision.tool, effectiveArgs);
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
        toolOutput = { error: true, code: sanitized.code, message: sanitized.message };
      }
      options.ui?.onToolEnd?.(decision.tool, toolOutput);

      if (toolOutput && typeof toolOutput === 'object' && !(toolOutput as { error?: boolean }).error) {
        options.sessionMemory?.updateFactsFromToolResult(decision.tool, effectiveArgs, toolOutput);
      }
      const serializedToolResult = serializeToolResultForLlm(toolOutput);
      seenReadToolCalls.set(readCallKey, serializedToolResult.slice(0, 600));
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
        const pinned = applyPinnedAccountToArgs(step.tool, step.params, options.pinnedAccount);
        if (!pinned.changed) return step;
        const actionDef = getActionByName(step.tool);
        const eqCmd = actionDef ? actionDef.buildCommand(pinned.args) : step.equivalent_command;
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
      if (!shouldConfirmPlan(planDecision, mode)) {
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
}

