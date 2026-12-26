import packageJson from '../../package.json' with { type: 'json' };
import { redactText } from '../../server/paths.ts';
import {
  DOMAIN_SUMMARIES,
  HANDOFF_TOPICS,
  buildCompactFeatureInventory,
  getActionByName,
  getScopedActionsForDomains,
  parseStepReference,
  type ActionDomain,
  type AgentActionDef,
  type RiskTier,
} from './action_registry.ts';
import type { SessionMemory } from './agent_session.ts';
import {
  callAiChat,
  type AiChatMessage,
  type AiChatResponse,
  type AiFailoverEvent,
  type ResolvedAiConfig,
} from './ai_client.ts';
import { CREATOR_NAME, REPO_URL } from './progress.ts';

export interface AssistantRuntimeMeta {
  version?: string;
  activeModel?: string;
  modelMode?: 'auto' | 'manual';
}

function getCliVersion(override?: string): string {
  if (override && override.trim()) return override.trim();
  return typeof packageJson?.version === 'string' && packageJson.version.trim()
    ? packageJson.version.trim()
    : '1.0.0';
}

function formatRuntimeLine(runtime?: AssistantRuntimeMeta): string {
  const model = runtime?.activeModel?.trim();
  if (!model) return '';
  const modeLabel = runtime?.modelMode === 'auto' ? 'Auto' : 'Manual';
  return `Runtime: model=${model}, mode=${modeLabel}`;
}

export function buildAssistantIdentityPrefix(versionOverride?: string): string {
  const version = getCliVersion(versionOverride);
  return `You are MirrorGram AI Assistant, built inside MirrorGram CLI v${version}, created by ${CREATOR_NAME} (${REPO_URL}). Operate Telegram strictly through registered MirrorGram tools—never invent IDs, never write ad-hoc code, and never claim an action ran without calling a tool.`;
}

export function buildAssistantIdentityInstruction(runtime?: AssistantRuntimeMeta): string {
  const prefix = buildAssistantIdentityPrefix(runtime?.version);
  const rtLine = formatRuntimeLine(runtime);
  return rtLine ? `${prefix}\n${rtLine}` : prefix;
}

export const MAX_STAGE1_DOMAINS = 3;
export const DEFAULT_MAX_AGENT_TURNS_V2 = 12;
export const DEFAULT_MAX_READ_TOOLS_PER_TURN = 8;

const VALID_DOMAIN_SET = new Set<string>(DOMAIN_SUMMARIES.map((d) => d.domain));

const ALLOWED_HANDOFF_COMMANDS = new Set<string>([
  'mirrorgram auth login',
  'mirrorgram auth logout',
  'mirrorgram auth vault',
  'mirrorgram auth vault --status',
  'mirrorgram auth status',
  'mirrorgram ai setup',
  'mirrorgram ai model',
]);

export interface Stage1RouteResult {
  domains: ActionDomain[];
  handoff: string | null;
  direct_reply: string | null;
}

export interface ValidatedPlanStep {
  tool: string;
  domain: ActionDomain;
  riskTier: RiskTier;
  status: 'core';
  params: Record<string, unknown>;
  equivalent_command: string;
  warnings: string[];
}

export interface Stage2CallToolDecision {
  type: 'call_tool';
  tool: string;
  args: Record<string, unknown>;
  thought_summary: string;
}

export interface Stage2AskUserDecision {
  type: 'ask_user';
  question: string;
  options: string[];
  allow_custom: boolean;
}

export interface Stage2ConfirmPlanDecision {
  type: 'confirm_plan';
  summary: string;
  steps: ValidatedPlanStep[];
  notes: string[];
}

export interface Stage2HandoffDecision {
  type: 'handoff';
  command: string;
  reason: string;
}

export interface Stage2DirectReplyDecision {
  type: 'direct_reply';
  message: string;
}

export interface Stage2AbortDecision {
  type: 'abort';
  reason: string;
}

export type Stage2Decision =
  | Stage2CallToolDecision
  | Stage2AskUserDecision
  | Stage2ConfirmPlanDecision
  | Stage2DirectReplyDecision
  | Stage2HandoffDecision
  | Stage2AbortDecision;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stripJsonFence(text: string): string {
  return String(text || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

const EXPLORATORY_META_RE =
  /\b(?:what(?:'s|\s+is|\s+are)?\s+(?:missing|not\s+there|lacking|still\s+needed)|missing\s+features?|what(?:\s+\w+){0,2}\s+(?:should|can|could|else\s+can)\s+(?:we|i|you)\s+add|what\s+features?\s+(?:exist|are\s+(?:there|installed|available|built))|compare\s+(?:with|to|against)\s+(?:the\s+)?manual|explore\s+(?:the\s+)?mirrorgram|want\s+.+\s+not\s+there|features?\s+gap|roadmap|already\s+(?:have|built|installed|implemented))\b/i;

export function isExploratoryOrMetaQuestion(text: string): boolean {
  return EXPLORATORY_META_RE.test(String(text || '').trim());
}

export function buildStage1SystemPrompt(
  runtime?: AssistantRuntimeMeta,
  options: { includeInventory?: boolean } = {}
): string {
  const domainLines = DOMAIN_SUMMARIES.map((d) => `${d.domain}:${d.summary}`);
  const handoffKeys = Object.keys(HANDOFF_TOPICS).filter((k) => k !== 'credentials');
  const rtLine = formatRuntimeLine(runtime);

  const lines = [
    buildAssistantIdentityPrefix(runtime?.version),
    'MirrorGram Stage-1 Operator Router. Pick<=3 domains or handoff. JSON only, no fences.',
    'Schema:{"domains":["..."],"handoff":"topic|null","direct_reply":"text|null"}',
    `Handoff(empty domains):${handoffKeys.join(',')}`,
    'Rules: Pick a domain whenever a registered domain handles the task (add/import/create/list/repair channel=>channel; list/show connected or saved Telegram accounts=>channel (account.list), NEVER auth.vault; login/OTP/2FA/api_hash/encrypt/decrypt/vault-password/master-key/session-export/logout/Gemini key=>handoff; update/upgrade/newer version/release of mirrorgram CLI=>update). For imperative action requests or follow-ups, NEVER deflect with vague terminal advice ("you can run the X command in your terminal", "channel configuration command", "interactive CLI setup")—ALWAYS route to the real domain. Reserve empty domains+direct_reply strictly for informational/overview/"how does X work"/"what can you do"/creator/model/unsupported questions. If NO domain fits, return domains: []—NEVER force-map onto the closest-sounding unrelated domain. Never claim live runtime states without a tool. "read/show/check messages I got"/"who messaged me"/"DMs"=>inbox (read-only inbox.unread, NEVER mark-read unless asked to clear badges).',
    'Domains:',
    ...domainLines,
  ];
  if (options.includeInventory) {
    lines.push(`[INSTALLED FEATURES] ${buildCompactFeatureInventory()}`);
    lines.push(
      'Anti-hallucination: Never claim a feature listed in [INSTALLED FEATURES] is missing.'
    );
  }
  if (rtLine) lines.push(rtLine);
  return lines.join('\n');
}

export function parseStage1RouteOutput(rawText: string): Stage1RouteResult {
  const cleaned = stripJsonFence(rawText);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(
      `Stage 1 router returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error('Stage 1 router output must be a JSON object.');
  }

  const rawDomains = Array.isArray(parsed.domains) ? parsed.domains : [];
  const domains: ActionDomain[] = [];
  const seen = new Set<string>();
  for (const d of rawDomains) {
    if (typeof d !== 'string') continue;
    const norm = d.trim().toLowerCase();
    if (!VALID_DOMAIN_SET.has(norm) || seen.has(norm)) continue;
    seen.add(norm);
    domains.push(norm as ActionDomain);
    if (domains.length >= MAX_STAGE1_DOMAINS) break;
  }

  let handoff: string | null = null;
  if (typeof parsed.handoff === 'string' && parsed.handoff.trim()) {
    const h = parsed.handoff.trim().toLowerCase();
    if (h !== 'null' && Object.prototype.hasOwnProperty.call(HANDOFF_TOPICS, h)) {
      handoff = h;
    }
  }

  let directReply: string | null = null;
  if (typeof parsed.direct_reply === 'string' && parsed.direct_reply.trim()) {
    const r = parsed.direct_reply.trim();
    if (r.toLowerCase() !== 'null') {
      directReply = redactText(r).slice(0, 500);
    }
  }

  return { domains, handoff, direct_reply: directReply };
}

export function resolveHandoffTarget(handoffKey: string): { command: string; reason: string } | null {
  const normalized = handoffKey.trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(HANDOFF_TOPICS, normalized)) {
    return null;
  }
  const target = HANDOFF_TOPICS[normalized];
  if (!ALLOWED_HANDOFF_COMMANDS.has(target.command)) {
    return null;
  }
  return target;
}

/**
 * Deterministic zero-LLM fast path for credential, account-login, vault, logout,
 * and Gemini API key requests so secrets are never routed through Gemini.
 */
export function detectDeterministicHandoff(
  userRequest: string
): { command: string; reason: string } | null {
  const text = String(userRequest || '').trim();
  if (!text) return null;

  // Avoid false positives on ordinary search/export/download queries that merely mention a keyword
  if (/\b(download|export|backup|mirror|catalog|pdf|search|find|list\s+messages|rebrand)\b/i.test(text)) {
    const explicitSetupIntent =
      /\b(auth\s+login|auth\s+logout|auth\s+vault|ai\s+setup|export\s+(?:my\s+)?session|change\s+(?:my\s+)?api\s*key|set\s+(?:my\s+)?gemini\s*(?:api\s*)?key)\b/i.test(
        text
      );
    if (!explicitSetupIntent) return null;
  }

  // Gemini API key setup / rotation
  if (
    /\b(ai\s+setup|change\s+(?:my\s+)?(?:gemini\s+)?api\s*key|replace\s+(?:my\s+)?(?:gemini\s+)?api\s*key|set\s+(?:up\s+)?(?:my\s+)?(?:gemini\s+)?api\s*key|update\s+(?:my\s+)?(?:gemini\s+)?api\s*key|enter\s+(?:my\s+)?(?:gemini\s+)?api\s*key|paste\s+(?:my\s+)?(?:gemini\s+)?api\s*key|new\s+gemini\s+key|configure\s+gemini)\b/i.test(
      text
    )
  ) {
    return HANDOFF_TOPICS['ai.setup'];
  }

  // Vault lock / unlock / encrypt / decrypt / key / session-export management
  if (
    /\b(auth\s+vault|change\s+(?:my\s+)?vault\s+password|reset\s+(?:my\s+)?vault\s+password|lock\s+(?:the\s+)?vault|unlock\s+(?:the\s+)?vault|encrypt\s+(?:my\s+)?(?:session|accounts?|vault)|decrypt\s+(?:my\s+)?(?:session|accounts?|vault)|export\s+(?:my\s+)?session|master\s*key|vault\s+password)\b/i.test(
      text
    )
  ) {
    return HANDOFF_TOPICS['auth.vault'];
  }

  // Logout / sign out
  if (
    /\b(auth\s+logout|log\s*out|logout|sign\s*out|remove\s+(?:my\s+)?(?:telegram\s+)?account|delete\s+(?:my\s+)?(?:telegram\s+)?session)\b/i.test(
      text
    )
  ) {
    return HANDOFF_TOPICS['auth.logout'];
  }

  // Login / add Telegram account / OTP / 2FA / api_hash
  if (
    /\b(auth\s+login|log\s*in\b|login\b|sign\s+in(?:to)?\b|add\s+(?:(?:a|my)\s+)?(?:new\s+)?(?:telegram\s+)?account|connect\s+(?:(?:a|my)\s+)?(?:new\s+)?telegram\s+account|enter\s+(?:my\s+)?(?:otp|2fa|login\s*code|verification\s*code|api[_ ]?hash)|two[- ]factor|2fa\s+password|string\s*session)\b/i.test(
      text
    )
  ) {
    return HANDOFF_TOPICS['auth.login'];
  }

  return null;
}

export interface LocalReadOnlyOneLinerMatch {
  tool:
    | 'channel.list'
    | 'account.list'
    | 'inbox.unread'
    | 'ai.status'
    | 'audit.logs'
    | 'audit.db_verify'
    | 'update.check';
  args: Record<string, unknown>;
  summary: string;
}

export class Stage2ValidationError extends Error {
  readonly toolName?: string;
  readonly isMissingParam: boolean;

  constructor(message: string, options: { toolName?: string; isMissingParam?: boolean } = {}) {
    super(message);
    this.name = 'Stage2ValidationError';
    this.toolName = options.toolName;
    this.isMissingParam = Boolean(options.isMissingParam);
  }
}

const CLI_SELF_UPDATE_INTENT_RE =
  /\b(?:update|upgrade|newer\s+version|new\s+version|latest\s+(?:version|release)|up\s+to\s+date|check\s+(?:for\s+)?updates?|self[- ]?update)\b/i;

const CLI_SELF_SUBJECT_RE = /\b(?:mirrorgram|cli|app|binary|tool|yourself|self)\b/i;

/**
 * Lightweight code-level guard preventing a request about updating/checking MirrorGram CLI itself
 * from accidentally invoking channel.repair (or another target-requiring channel/backup tool).
 */
export function detectCliSelfIntentMismatch(
  userRequest: string,
  toolName: string,
  args: Record<string, unknown> = {}
): 'update.check' | null {
  if (toolName !== 'channel.repair') return null;
  const req = String(userRequest || '').trim();
  if (!req) return null;
  const looksLikeCliUpdate =
    CLI_SELF_UPDATE_INTENT_RE.test(req) && CLI_SELF_SUBJECT_RE.test(req);
  if (!looksLikeCliUpdate) return null;

  const targetVal = typeof args.channel === 'string' ? args.channel.trim().toLowerCase() : '';
  const hasRealChannelTarget =
    targetVal.length > 0 &&
    !['mirrorgram', 'cli', 'app', 'self', 'mirrorgram cli'].includes(targetVal) &&
    !/^<[^<>]+>$/.test(targetVal);

  return hasRealChannelTarget ? null : 'update.check';
}

const LOCAL_CREATOR_RE =
  /^(?:who(?:'s|\s+is)?\s+(?:the\s+)?(?:creator|developer|author|maker|owner)(?:\s+of\s+(?:you|this|mirrorgram(?:\s+cli)?))?|who\s+(?:has\s+|have\s+)?(?:made|built|created|developed|wrote|owns|authored)\s+(?:you|this|mirrorgram(?:\s+cli)?)|(?:your|mirrorgram(?:'s)?)\s+(?:creator|developer|author|maker|owner)|creator|developer|author|maker)$/i;

const LOCAL_VERSION_RE =
  /^(?:(?:what(?:'s|\s+is)?|which|tell\s+me|show(?:\s+me)?|check)\s+)?(?:the\s+)?(?:(?:exact|current|installed)\s+)?version(?:\s+(?:of\s+(?:mirrorgram(?:\s+cli)?|this(?:\s+(?:cli|app|tool))?|you)|number|am\s+i\s+(?:on|using|running)))?$|^v$/i;

const VERSION_UPDATE_GUARD_RE =
  /\b(?:new(?:er)?|latest|avail(?:able)?|update|upgrade|release|outdated|up\s+to\s+date|check\s+for)\b/i;

const LOCAL_MODEL_IDENTITY_RE =
  /\b(?:who\s+are\s+you|what\s+(?:ai\s+)?model|which\s+(?:ai\s+)?model|in\s+which\s+model|what\s+model\s+are\s+you(?:\s+running|\s+using|\s+working)?|running\s+on\s+which\s+model|your\s+model)\b/i;

const LOCAL_NAME_ORIGIN_RE =
  /\b(?:why\s+(?:the\s+name\s+|is\s+(?:it|your\s+name)\s+|your\s+name\s+is\s+)?mirrorgram|what\s+does\s+mirrorgram\s+mean|meaning\s+of\s+mirrorgram)\b/i;

const LOCAL_CASUAL_REACTION_RE =
  /^(?:ha+h*a*|he+h*e*|lol+|lmao+|rofl|nice+|cool+|awesome+|great+|good|sweet+|wow+|neat|op|lit|sick|fire|okay+|ok+|kk+|alright|hm+|hmm+|uh+|yep|yup|yeah|yes\s+cool|thanks?(?:\s+(?:a\s+lot|so\s+much|bro|man|buddy))?|thank\s+you(?:\s+(?:so\s+much|a\s+lot))?|thx|ty)[!.?\s]*$/i;

const LOCAL_GREETING_RE =
  /^(?:hi+|hello+|hey+|yo+|good\s+(?:morning|afternoon|evening)|bye+|exit|quit|help|examples?)[!.?\s]*$/i;

const REAL_ACTION_TARGET_GUARD_RE =
  /\b(?:list|show|get|fetch|find|search|read)\s+(?:my\s+|all\s+|recent\s+|last\s+)?(?:channels?|chats?|messages?|videos?|unread|logs?|accounts?|members?|folders?|files?|pdfs?|backups?|groups?)\b/i;

const REAL_MUTATION_GUARD_RE =
  /\b(?:download|backup|relay|forward|send|delete|export|pin|unpin|react|edit|leave|join|mute|unmute|clean|schedule|transcribe|digest|index|sync)\b/i;

const LOCAL_CAPABILITIES_PHRASE_RE =
  /\b(?:mind[\s-]?blowing\s+powers?|super\s*powers?|your\s+(?:powers?|features?|capabilities|tools|commands|skills)|list\s+(?:me\s+)?(?:some\s+|all\s+|your\s+)?(?:mind[\s-]?blowing\s+)?(?:powers?|features?|capabilities|tools)|all\s+(?:your\s+)?features?|what\s+(?:things\s+)?(?:can\s+you|you\s+can)\s+do|what\s+do\s+you\s+do|what\s+tools\s+(?:do\s+you|you)\s+have|what\s+are\s+your\s+(?:features|capabilities|powers|tools)|show\s+(?:me\s+)?(?:all\s+)?(?:your\s+)?(?:features|capabilities|powers)|how\s+can\s+you\s+help)\b/i;

function normalizeLocalQuery(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/[?.!,;:]+$/g, '')
    .replace(
      /^(?:(?:hey|hi|hello|yo|ok(?:ay)?|alright|so|well|now|and|please|pls|just|tell\s+me|can\s+you(?:\s+tell\s+me)?|could\s+you(?:\s+tell\s+me)?|do\s+you\s+know)[,\s]+)+/i,
      ''
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function buildCapabilitiesSummaryText(): string {
  return [
    'Here are my core capabilities in MirrorGram (no choice menu needed — just ask naturally):',
    '  • Core Pipelines: backup/relay (including noforwards), watch live mirroring, parallel video/media download, export (JSON/NDJSON/MD/HTML), catalog PDFs & list channels, HTML caption rebrand',
    '  • Atomic Tools: chat.resolve, msg.search/read/send/forward/edit/pin/react/delete, member.list, unread flag, archive/folders, join & leave',
    '  • Automation & AI: broadcast campaigns, inbox triage, clean hygiene, schedule/notes, away auto-responder, AI digest/ask/transcribe/index, update check/apply & doctor diagnostics',
    'Try: "resolve Rahul and search his PDFs", "list my channels", or "download videos #10-#30 into ./videos".',
  ].join('\n');
}

/**
 * Zero-token local fast-path for creator/version/model identity, name origin, casual reactions,
 * greetings, help, and flexible capability questions.
 */
export function detectLocalGreetingOrHelp(
  userRequest: string,
  runtime?: AssistantRuntimeMeta
): string | null {
  const text = String(userRequest || '').trim();
  if (!text || text.length > 180) return null;

  const version = getCliVersion(runtime?.version);
  const activeModel = runtime?.activeModel?.trim() || 'auto-selected Gemini model';
  const modeLabel = runtime?.modelMode === 'auto' ? 'Auto' : 'Manual';
  const normalized = normalizeLocalQuery(text);

  // 1. Creator / developer questions (handles "who has created you?", "who's the creator?", etc.)
  if (
    LOCAL_CREATOR_RE.test(normalized) ||
    /\bwho\s+(?:has\s+|have\s+)?(?:made|built|created|developed|wrote|authored)\s+(?:you|this|mirrorgram(?:\s+cli)?)\b/i.test(
      normalized
    ) ||
    /\bwho(?:'s|\s+is)\s+(?:the\s+)?(?:creator|developer|author|maker|owner)\b/i.test(normalized)
  ) {
    return `MirrorGram CLI was created by ${CREATOR_NAME} (${REPO_URL}).`;
  }

  // 2. Exact CLI version questions (guarded so "newer/latest version" routes to update.check)
  if (
    !VERSION_UPDATE_GUARD_RE.test(text) &&
    !REAL_MUTATION_GUARD_RE.test(text) &&
    (LOCAL_VERSION_RE.test(normalized) || /\b(?:exact|current|installed)\s+version\b/i.test(normalized))
  ) {
    return `MirrorGram CLI v${version}.`;
  }

  // 3. Identity & live active model questions
  if (LOCAL_MODEL_IDENTITY_RE.test(text) && !REAL_MUTATION_GUARD_RE.test(text)) {
    return `I'm MirrorGram AI Assistant (v${version}), created by ${CREATOR_NAME}. Currently running on ${activeModel} (${modeLabel} mode).`;
  }

  // 4. Name origin
  if (LOCAL_NAME_ORIGIN_RE.test(text)) {
    return 'It’s called MirrorGram because it specializes in mirroring, backing up, and syncing Telegram channels reliably.';
  }

  // 5. Flexible capability / powers questions (guarded against real action requests)
  const strippedFillers = normalized;
  const isBareCapability = /^(?:features?|capabilities?|powers?|superpowers?)[!.?\s]*$/i.test(strippedFillers);
  if (
    (isBareCapability || LOCAL_CAPABILITIES_PHRASE_RE.test(strippedFillers)) &&
    !REAL_ACTION_TARGET_GUARD_RE.test(text) &&
    !REAL_MUTATION_GUARD_RE.test(text)
  ) {
    return buildCapabilitiesSummaryText();
  }

  // 5. Casual reactions & thanks
  if (LOCAL_CASUAL_REACTION_RE.test(text)) {
    if (/^(?:thanks?|thank\s+you|thx|ty)\b/i.test(text)) {
      return 'Anytime! Just tell me what you want to do next in MirrorGram.';
    }
    if (/^(?:ok(?:ay)?|kk+|alright)\b/i.test(text)) {
      return 'Got it — ready whenever you are.';
    }
    return 'Glad you like it! Let me know what you want to run next.';
  }

  // 6. Greetings, goodbye & bare help
  if (!LOCAL_GREETING_RE.test(text)) return null;
  if (/^(?:bye+|exit|quit)[!.?\s]*$/i.test(text)) {
    return 'All set—see you next time!';
  }
  return [
    `Hi! I’m MirrorGram AI Assistant (v${version}). Try one of these:`,
    '  1. "list channels"',
    '  2. "download videos from Course Vault from #10 to #35 into ./lectures"',
    '  3. "check unread"',
  ].join('\n');
}

/**
 * Zero-token local fast-path for obvious, unambiguous read-only one-liners.
 */
export function detectLocalReadOnlyOneLiner(
  userRequest: string
): LocalReadOnlyOneLinerMatch | null {
  const text = String(userRequest || '')
    .trim()
    .toLowerCase()
    .replace(/[!.?]+$/g, '')
    .replace(/\s+/g, ' ');
  if (!text || text.length > 80) return null;

  if (/^(?:(?:list|show)(?:\s+my)?|my)\s+channels?$/.test(text)) {
    return { tool: 'channel.list', args: {}, summary: 'Listing saved channels' };
  }
  if (
    !/\b(?:vault|encrypt|decrypt|password|master\s*key|key|session|export|login|logout|remove|delete|add|connect\s+(?:a|new|another))\b/.test(
      text
    ) &&
    (
      /^(?:(?:can|could|would|will)\s+you\s+|please\s+)?(?:list|show|get|view|see|check)(?:\s+me)?\s+(?:all\s+|the\s+|my\s+)?(?:(?:connected|saved|active|linked|logged[\s-]?in)\s+)*(?:telegram\s+)?accounts?$/.test(
        text
      ) ||
      /^(?:my|connected|saved|active|linked)\s+(?:telegram\s+)?accounts?$/.test(text) ||
      /^which\s+(?:telegram\s+)?accounts?\s+(?:are\s+|do\s+i\s+have\s+)?(?:connected|saved|active|linked|logged[\s-]?in)$/.test(
        text
      )
    )
  ) {
    return { tool: 'account.list', args: {}, summary: 'Listing connected Telegram accounts' };
  }
  if (!/\b(?:mark|clear|dismiss|reset|mute|unmute|send|delete|reply|export|backup|forward|download|search)\b/.test(text)) {
    if (
      /^(?:(?:can|could|would|will)\s+you\s+|please\s+)?(?:read|show|check|list|get|view|see)\s+(?:all\s+|the\s+|my\s+)?(?:new\s+|unread\s+|incoming\s+|recent\s+)?(?:(?:dms?|private\s+messages?)|(?:messages?\s+(?:i\s+(?:have\s+)?(?:got|received)\s+)?from\s+(?:the\s+)?(?:people|friends|contacts|dms?|everyone)))$/.test(
        text
      ) ||
      /^(?:who\s+(?:has\s+)?(?:messaged|dmed|texted|pm'd|pmed)\s+me|any\s+(?:new\s+|unread\s+)?(?:dms?|messages?\s+from\s+(?:the\s+)?(?:people|friends|contacts)))$/.test(
        text
      )
    ) {
      return {
        tool: 'inbox.unread',
        args: { type: 'dm' },
        summary: 'Checking incoming DM messages',
      };
    }
    if (
      /^(?:unread|check\s+unread|show\s+unread)$/.test(text) ||
      /^(?:(?:can|could|would|will)\s+you\s+|please\s+)?(?:read|show|check|list|get|view|see)\s+(?:all\s+|the\s+|my\s+)?(?:unread|incoming|new)\s+(?:messages?|chats?|inbox)$/.test(
        text
      ) ||
      /^(?:(?:can|could|would|will)\s+you\s+|please\s+)?(?:read|show|check|list|get|view|see)\s+(?:the\s+|my\s+)?messages?\s+i\s+(?:have\s+)?(?:got|received)$/.test(
        text
      )
    ) {
      return { tool: 'inbox.unread', args: {}, summary: 'Checking unread chats' };
    }
  }
  if (/^(?:ai\s+status|gemini\s+status)$/.test(text)) {
    return { tool: 'ai.status', args: {}, summary: 'Checking Gemini AI status' };
  }
  if (/^(?:show\s+logs|logs|recent\s+logs)$/.test(text)) {
    return { tool: 'audit.logs', args: {}, summary: 'Showing recent logs' };
  }
  if (/^(?:verify\s+db|check\s+db|db\s+verify)$/.test(text)) {
    return { tool: 'audit.db_verify', args: {}, summary: 'Verifying SQLite database' };
  }
  if (
    /^(?:mirrorgram\s+-[uU]|mirrorgram\s+update(?:\s+--check)?|update\s+mirrorgram|upgrade\s+mirrorgram|update\s+cli|upgrade\s+cli|check\s+(?:for\s+)?updates?|check\s+mirrorgram\s+updates?|is\s+mirrorgram\s+up\s+to\s+date|is\s+there\s+a\s+newer\s+version\s+of\s+mirrorgram|any\s+(?:new\s+)?mirrorgram\s+update)$/.test(
      text
    )
  ) {
    return {
      tool: 'update.check',
      args: {},
      summary: 'Checking GitHub Releases for MirrorGram updates',
    };
  }
  return null;
}

export async function runStage1DomainRouter(options: {
  userRequest: string;
  config: ResolvedAiConfig;
  sessionMemory?: SessionMemory;
  callAi?: (messages: AiChatMessage[], config: ResolvedAiConfig) => Promise<AiChatResponse>;
  onFailover?: (event: AiFailoverEvent) => void;
  onAiResponse?: (resp: AiChatResponse) => void;
}): Promise<Stage1RouteResult> {
  const invokeAi =
    options.callAi ??
    ((messages: AiChatMessage[], config: ResolvedAiConfig) =>
      callAiChat({
        messages,
        config,
        taskType: 'routing',
        jsonMode: true,
        temperature: 0,
        maxTokens: 256,
        onFailover: options.onFailover,
      }));

  const safeRequest = redactText(String(options.userRequest || '').trim());
  const userContent = options.sessionMemory
    ? options.sessionMemory.buildUserPromptWithContext(safeRequest)
    : safeRequest;

  const runtimeMeta: AssistantRuntimeMeta = {
    activeModel: options.config.chat.model,
    modelMode: options.config.modelMode === 'auto' ? 'auto' : 'manual',
  };

  const messages: AiChatMessage[] = [
    {
      role: 'system',
      content: buildStage1SystemPrompt(runtimeMeta, {
        includeInventory: isExploratoryOrMetaQuestion(safeRequest),
      }),
    },
    { role: 'user', content: userContent },
  ];

  let lastErr = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const resp = await invokeAi(messages, options.config);
    options.onAiResponse?.(resp);
    try {
      return parseStage1RouteOutput(resp.text);
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      if (attempt === 0) {
        messages.push({ role: 'assistant', content: resp.text.slice(0, 400) });
        messages.push({
          role: 'user',
          content: `Invalid response (${lastErr}). Return ONLY valid JSON: {"domains":[...],"handoff":null,"direct_reply":null}.`,
        });
      }
    }
  }
  throw new Error(lastErr || 'Stage 1 router failed.');
}

function formatActionSchemaLine(action: AgentActionDef): string {
  const badge = action.riskTier === 'destructive' ? ' [destructive]' : '';
  const outKeys = action.outputsSchema ? Object.keys(action.outputsSchema) : [];
  const outPart = outKeys.length > 0 ? ` | outputs=${outKeys.join(',')}` : '';
  return `- ${action.name}${badge}: ${action.summary} | schema=${JSON.stringify(action.paramsSchema)}${outPart}`;
}

const PASSIVE_DEFLECTION_PATTERNS: readonly RegExp[] = [
  /\brun the .{1,48} command\b/i,
  /\bdirectly in your terminal\b/i,
  /\binteractive cli setup\b/i,
  /\bchannel configuration command\b/i,
  /\brun\s+`?mirrorgram\s+\S+`?\s+(?:yourself|manually|in your terminal|directly)\b/i,
  /\byou(?:'ll| will| can)?\s+(?:need to\s+)?run\s+(?:the\s+)?(?:command|setup|wizard|cli)\s+(?:yourself|manually|in\s+(?:a|your)\s+terminal)\b/i,
];

/**
 * Returns true when a Stage-2 direct_reply passively tells the user to run CLI commands manually
 * instead of operating MirrorGram via tools, ask_user, or confirm_plan.
 */
export function isPassiveDeflectionReply(text: string): boolean {
  const clean = String(text || '').trim();
  if (!clean) return false;
  return PASSIVE_DEFLECTION_PATTERNS.some((re) => re.test(clean));
}

const INFORMATIONAL_QUESTION_START_RE =
  /^(?:how\s+(?:do|does|can|is|are|to)|what(?:'s|\s+is|\s+are|\s+does|\s+can)|why\s+|when\s+|where\s+|who\s+|explain\b|describe\b|tell\s+me\s+(?:about|how|what|why)|compare\b|difference\s+between\b)/i;

const IMPERATIVE_ACTION_RE =
  /^(?:(?:ok(?:ay)?|alright|so|now|well|sure|please|pls|hey|hi)[,\s]+)*(?:let'?s\s+|help\s+me\s+|i\s+(?:want|need)\s+to\s+|can\s+you\s+(?:help\s+me\s+)?|could\s+you\s+(?:help\s+me\s+)?|would\s+you\s+)?(?:add|import|create|make|set\s*up|setup|configure|connect|link|register|list|show|check|read|send|forward|reply|delete|remove|clean|edit|pin|unpin|react|download|fetch|grab|backup|mirror|relay|watch|export|catalog|rebrand|broadcast|schedule|save|note|digest|index|transcribe|update|upgrade|repair|join|leave|mute|unmute|archive|run|start|do)\b/i;

/**
 * Returns true when the user prompt asks MirrorGram to perform/start an action
 * (vs asking an informational/how-to/overview question).
 */
export function isImperativeActionRequest(text: string): boolean {
  const clean = String(text || '').trim();
  if (!clean) return false;
  if (INFORMATIONAL_QUESTION_START_RE.test(clean) && !/\b(?:help\s+me\s+(?:add|import|create|run|start|set\s*up|backup|download|export))\b/i.test(clean)) {
    return false;
  }
  return IMPERATIVE_ACTION_RE.test(clean);
}

/**
 * Builds a concrete, tool-backed ask_user picker fallback if Stage 2 repeatedly deflects
 * an imperative request into passive chatbot prose.
 */
export function buildDomainActionPicker(domains: readonly ActionDomain[]): Stage2AskUserDecision | null {
  if (!domains || domains.length === 0) return null;
  const primary = domains[0];
  if (primary === 'channel') {
    return {
      type: 'ask_user',
      question: 'How would you like to add a channel?',
      options: [
        'Import existing channels from Telegram (channel.import)',
        'Create a new backup channel (channel.create)',
        'List saved channels (channel.list)',
      ],
      allow_custom: true,
    };
  }
  if (primary === 'backup') {
    return {
      type: 'ask_user',
      question: 'Which backup action would you like to run?',
      options: [
        'Run a channel backup (backup.run)',
        'Sync existing backup pairs (backup.sync)',
        'List saved channels (channel.list)',
      ],
      allow_custom: true,
    };
  }
  if (primary === 'download') {
    return {
      type: 'ask_user',
      question: 'What would you like to download?',
      options: [
        'List saved channels first (channel.list)',
        'Specify channel and message range',
      ],
      allow_custom: true,
    };
  }
  if (primary === 'inbox') {
    return {
      type: 'ask_user',
      question: 'What would you like to check in your inbox?',
      options: [
        'Show unread DMs (inbox.unread)',
        'Show all unread chats (inbox.unread)',
      ],
      allow_custom: true,
    };
  }
  const scoped = getScopedActionsForDomains([primary]);
  const sample = [...scoped.planActions.slice(0, 2), ...scoped.readTools.slice(0, 1)];
  if (sample.length === 0) return null;
  return {
    type: 'ask_user',
    question: `Which ${primary} action should I run for you?`,
    options: sample.map((a) => `${a.summary} (${a.name})`),
    allow_custom: true,
  };
}

const CLI_QUICK_REFERENCE = [
  'auth login|logout|vault --status|status (NEVER "account login")',
  'backup run -s <src> -d <dst> [--relay-only] [--rebrand] [--range <r>] (use --relay-only for protected/noforwards channels, NEVER "--protected")',
  'backup audit | backup sync | channel list|import|create|repair|permissions',
  'download -s <src> --dir <dir> [--from <id>] [--to <id>] [--accounts all]',
  'watch start -s <src> -d <dst> [--rebrand]',
  'ai setup|model|status|index|ask|digest|transcribe',
  'schedule add|list|remove | note add | group create|add|list|show|remove',
  'doctor | db verify | logs | msg delete -p <peer> --ids <ids> --yes',
].join(' | ');

export function buildStage2SystemPrompt(
  domains: readonly string[],
  options: {
    runtime?: AssistantRuntimeMeta;
    includeInventory?: boolean;
    connectedContext?: string;
    pinnedAccount?: string;
  } = {}
): string {
  const scoped = getScopedActionsForDomains(domains);

  const readLines = scoped.readTools.map(formatActionSchemaLine);
  const planLines = scoped.planActions.map(formatActionSchemaLine);
  const rtLine = formatRuntimeLine(options.runtime);

  const lines = [
    buildAssistantIdentityPrefix(options.runtime?.version),
    'MirrorGram AI Operator — you execute MirrorGram directly, NEVER act as a passive help-doc chatbot. Strict JSON only, no prose/fences.',
    'Rules: 1)Never invent IDs/counts/sizes/names. 2)Inspect state with call_tool before confirm_plan. 3)No arbitrary shell/code. 4)Secrets/login/vault/API key=>handoff. 5)For imperative tasks or follow-ups, you MUST call a tool, ask_user, confirm_plan, or handoff—NEVER reply "you can run the X command in your terminal", "channel configuration command", or "interactive CLI setup". 6)Reserve direct_reply for informational/overview/"how does X work"/unsupported questions OR summarizing completed read-only tool results. 7)Reserve ask_user for real missing params or safety choices (target, range, folder, import vs create). 8)Pipe prior-step outputs via "$step<N>.<outputKey>". 9)Read/show incoming or unread messages=>inbox.unread (type="dm" for people/DMs) or msg.read—NEVER inbox.mark_read unless asked to clear badges. 10)NEVER pass empty strings ("") or placeholders ("<channel>","TBD","null") for required args—call ask_user instead. 11)For multi-part read-only status reports/checks, ALWAYS call read tools via call_tool (NEVER put read-only tools inside confirm_plan), then synthesize all TOOL_RESULTs into one clear direct_reply. Never claim live runtime states without a tool.',
    'Shapes:',
    '{"type":"call_tool","tool":"<read>","args":{},"thought_summary":"short"}',
    '{"type":"direct_reply","message":"..."}',
    '{"type":"ask_user","question":"...","options":["..."],"allow_custom":true}',
    '{"type":"confirm_plan","summary":"...","steps":[{"tool":"<action>","args":{},"warnings":[]}],"notes":[]}',
    '{"type":"handoff","command":"mirrorgram auth login|auth vault --status|auth logout|ai setup|ai model","reason":"..."}',
    '{"type":"abort","reason":"..."}',
    `[CLI QUICK REFERENCE] ${CLI_QUICK_REFERENCE}`,
  ];

  if (options.connectedContext && options.connectedContext.trim()) {
    lines.push(`[CONNECTED CONTEXT]\n${options.connectedContext.trim()}`);
  }
  if (options.pinnedAccount && options.pinnedAccount.trim()) {
    lines.push(
      `[PINNED ACCOUNT] Always pass account="${options.pinnedAccount.trim()}" to account-scoped tools.`
    );
  }

  lines.push(
    `READ TOOLS(max ${DEFAULT_MAX_READ_TOOLS_PER_TURN}/turn; may lead confirm_plan):`,
    ...(readLines.length > 0 ? readLines : ['(none)']),
    'ACTION TOOLS(confirm_plan only):',
    ...(planLines.length > 0 ? planLines : ['(none)'])
  );

  if (options.includeInventory) {
    lines.push(`[INSTALLED FEATURES] ${buildCompactFeatureInventory()}`);
    lines.push(
      'Anti-hallucination: Never claim a feature listed in [INSTALLED FEATURES] is missing.'
    );
  }
  if (rtLine) lines.push(rtLine);

  return lines.join('\n');
}

function sanitizeHandoffCommand(rawCmd: string): string | null {
  const clean = rawCmd.trim().replace(/\s+/g, ' ');
  return ALLOWED_HANDOFF_COMMANDS.has(clean) ? clean : null;
}

export function validateStage2Decision(
  raw: unknown,
  options: { scopedNames?: Set<string> } = {}
): Stage2Decision {
  if (!isPlainObject(raw)) {
    throw new Error('Assistant decision must be a JSON object.');
  }
  const type = raw.type;
  if (typeof type !== 'string') {
    throw new Error('Assistant decision missing string field "type".');
  }

  if (type === 'call_tool') {
    const toolName = typeof raw.tool === 'string' ? raw.tool.trim() : '';
    const action = getActionByName(toolName);
    if (!action) {
      throw new Error(`Disallowed or unknown tool "${toolName}".`);
    }
    if (options.scopedNames && !options.scopedNames.has(action.name)) {
      throw new Error(`Tool "${action.name}" is outside the selected domain scope.`);
    }
    if (action.riskTier !== 'read') {
      throw new Error(
        `Tool "${action.name}" has riskTier="${action.riskTier}" and cannot auto-run via call_tool. Propose it inside confirm_plan instead.`
      );
    }
    const validated = action.validate(raw.args);
    if (!validated.ok) {
      throw new Stage2ValidationError(
        `Invalid arguments for "${action.name}": ${validated.error}`,
        { toolName: action.name, isMissingParam: /missing|empty|placeholder/i.test(validated.error) }
      );
    }
    const thoughtSummary =
      typeof raw.thought_summary === 'string' && raw.thought_summary.trim()
        ? redactText(raw.thought_summary.trim()).slice(0, 200)
        : `Inspecting via ${action.name}`;

    return {
      type: 'call_tool',
      tool: action.name,
      args: validated.params,
      thought_summary: thoughtSummary,
    };
  }

  if (type === 'ask_user') {
    const question = typeof raw.question === 'string' ? raw.question.trim() : '';
    if (!question) {
      throw new Error('ask_user requires a non-empty "question" string.');
    }
    const optionsList = Array.isArray(raw.options)
      ? raw.options
          .filter((o): o is string => typeof o === 'string' && o.trim().length > 0)
          .map((o) => redactText(o.trim()))
          .slice(0, 8)
      : [];
    if (optionsList.length === 0 && raw.allow_custom !== true) {
      throw new Error('ask_user must provide at least one option or allow_custom: true.');
    }
    return {
      type: 'ask_user',
      question: redactText(question),
      options: optionsList,
      allow_custom: raw.allow_custom !== false,
    };
  }

  if (type === 'direct_reply') {
    const msg =
      typeof raw.message === 'string' && raw.message.trim()
        ? raw.message.trim()
        : typeof raw.direct_reply === 'string' && raw.direct_reply.trim()
          ? raw.direct_reply.trim()
          : '';
    if (!msg) {
      throw new Error('direct_reply requires a non-empty "message" string.');
    }
    return {
      type: 'direct_reply',
      message: redactText(msg).slice(0, 4000),
    };
  }

  if (type === 'confirm_plan') {
    const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
    if (!summary) {
      throw new Error('confirm_plan requires a non-empty "summary" string.');
    }
    const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
    if (rawSteps.length === 0) {
      throw new Error('confirm_plan requires at least one step in "steps".');
    }
    if (rawSteps.length > 5) {
      throw new Error('confirm_plan cannot exceed 5 chained steps.');
    }

    const steps: ValidatedPlanStep[] = [];
    for (const rawStep of rawSteps) {
      if (!isPlainObject(rawStep)) {
        throw new Error('Each confirm_plan step must be a JSON object.');
      }
      const toolName = typeof rawStep.tool === 'string' ? rawStep.tool.trim() : '';
      const action = getActionByName(toolName);
      if (!action) {
        throw new Error(`Unknown action "${toolName}" in confirm_plan.`);
      }
      if (options.scopedNames && !options.scopedNames.has(action.name)) {
        throw new Error(`Action "${action.name}" is outside the selected domain scope.`);
      }
      const validated = action.validate(rawStep.args);
      if (!validated.ok) {
        throw new Stage2ValidationError(
          `Invalid arguments for "${action.name}": ${validated.error}`,
          { toolName: action.name, isMissingParam: /missing|empty|placeholder/i.test(validated.error) }
        );
      }
      const stepWarnings = Array.isArray(rawStep.warnings)
        ? rawStep.warnings
            .filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
            .map((w) => redactText(w.trim()))
        : [];
      const eqCmd = action.buildCommand(validated.params);
      if (/(?:^|\s)(?:""|'')(?=\s|$)/.test(eqCmd)) {
        throw new Stage2ValidationError(
          `Refused broken command preview with empty argument for "${action.name}".`,
          { toolName: action.name, isMissingParam: true }
        );
      }
      steps.push({
        tool: action.name,
        domain: action.domain,
        riskTier: action.riskTier,
        status: action.status,
        params: validated.params,
        equivalent_command: eqCmd,
        warnings: stepWarnings,
      });
    }

    const refCheck = validatePlanStepReferences(steps);
    if (!refCheck.ok) {
      throw new Error(refCheck.error);
    }

    const notes = Array.isArray(raw.notes)
      ? raw.notes
          .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
          .map((n) => redactText(n.trim()))
      : [];

    return {
      type: 'confirm_plan',
      summary: redactText(summary),
      steps,
      notes,
    };
  }

  if (type === 'handoff') {
    const rawCommand = typeof raw.command === 'string' ? raw.command.trim() : '';
    const allowedCommand = sanitizeHandoffCommand(rawCommand);
    if (!allowedCommand) {
      throw new Stage2ValidationError(
        `Disallowed handoff command "${rawCommand}". Allowed commands: ${[...ALLOWED_HANDOFF_COMMANDS].join(', ')}.`
      );
    }
    const reason =
      typeof raw.reason === 'string' && raw.reason.trim()
        ? redactText(raw.reason.trim())
        : 'This action requires local masked terminal input.';
    return {
      type: 'handoff',
      command: allowedCommand,
      reason,
    };
  }

  if (type === 'abort') {
    const reason =
      typeof raw.reason === 'string' && raw.reason.trim()
        ? redactText(raw.reason.trim())
        : 'Task cancelled.';
    return {
      type: 'abort',
      reason,
    };
  }

  throw new Error(`Unsupported assistant decision type "${type}".`);
}

export function validatePlanStepReferences(
  steps: Array<{ tool: string; params: Record<string, unknown> }>
): { ok: true } | { ok: false; error: string } {
  for (let i = 0; i < steps.length; i++) {
    const currentStepNumber = i + 1;
    const step = steps[i];
    for (const [paramKey, rawVal] of Object.entries(step.params)) {
      if (typeof rawVal === 'string' && rawVal.trim().startsWith('$step')) {
        const ref = parseStepReference(rawVal);
        if (!ref) {
          return {
            ok: false,
            error: `Invalid pipe reference "${rawVal}" in step ${currentStepNumber} (${step.tool}.${paramKey}). Expected $step<N>.<outputKey>.`,
          };
        }
        if (ref.stepIndex < 1 || ref.stepIndex >= currentStepNumber) {
          return {
            ok: false,
            error: `Pipe reference "${ref.raw}" in step ${currentStepNumber} (${step.tool}.${paramKey}) cannot reference step ${ref.stepIndex} (must reference an earlier step < ${currentStepNumber}).`,
          };
        }
        const priorStep = steps[ref.stepIndex - 1];
        const priorDef = getActionByName(priorStep.tool);
        if (!priorDef?.outputsSchema || !(ref.outputKey in priorDef.outputsSchema)) {
          const declared = priorDef?.outputsSchema
            ? Object.keys(priorDef.outputsSchema).join(', ')
            : '(none)';
          return {
            ok: false,
            error: `Pipe reference "${ref.raw}" in step ${currentStepNumber} references undeclared output "${ref.outputKey}" on "${priorStep.tool}". Declared outputs: ${declared}.`,
          };
        }
      }
    }
  }
  return { ok: true };
}

export function parseStage2DecisionText(
  text: string,
  options: { scopedNames?: Set<string> } = {}
): Stage2Decision {
  const cleaned = stripJsonFence(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(
      `AI returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return validateStage2Decision(parsed, options);
}
