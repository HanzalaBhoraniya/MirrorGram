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
import { buildCompactAppControlsSummary } from './app_controls.ts';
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
export const MAX_STAGE1_COMPOUND_DOMAINS = 6;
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
    'Stage-1 Router. Strict JSON only (no fences): {"domains":["..."],"handoff":"topic|null","direct_reply":"text|null"}. Pick up to 3 domains (up to 6 for compound multi-step prompts).',
    `Handoff(empty domains):${handoffKeys.join(',')}`,
    'Rules:',
    '- Saved channels/list accounts(account.list)=>channel (never auth.vault).',
    '- Noisy/messy/high-unread channels or "clean up"/"clearn up" account=>chat,inbox (NEVER clean).',
    '- Delete msgs in one chat=>clean (+msg for text/typos).',
    '- Spoken/audio/voice/transcript or indexed Q&A=>ai (+msg/channel).',
    '- DMs/unreads=>inbox (never mark_read unless asked).',
    '- Login/OTP/2FA/api_hash/vault/logout/Gemini key=>handoff.',
    '- CLI update/upgrade/newer version=>update.',
    '- UI/mode/model/theme/tokens/compact/clear/copy/status/manual/help/exit=>app. HAS ask/smart/turbo; never claim "automatically optimizes speeds" or call listed controls unrecognized.',
    '- Imperative: pick domain; never deflect ("channel configuration command").',
    '- Capability/yes-no/creator/info: domains:[] + direct_reply.',
    '- Recall("remember","start link","recap")=>app (session.recall).',
    '- NEVER force-map onto the closest-sounding unrelated domain.',
    'Domains:',
    ...domainLines,
    `[APP CONTROLS] ${buildCompactAppControlsSummary()}`,
  ];
  if (options.includeInventory) {
    lines.push(`[INSTALLED FEATURES] ${buildCompactFeatureInventory()}`);
    lines.push('Never claim a feature in [INSTALLED FEATURES] or [APP CONTROLS] is missing.');
  }
  if (rtLine) lines.push(rtLine);
  return lines.join('\n');
}

export function isCompoundMultiDomainPrompt(text: string): boolean {
  const clean = String(text || '').trim();
  if (!clean) return false;
  const numberedItems = clean.match(/(?:^|\s)\d+[.)]\s+\S+/g) || [];
  if (numberedItems.length >= 3) return true;
  const separators = clean.match(/[,;]\s+/g) || [];
  const conjunctions = clean.match(/\b(?:and|plus|also|then)\b/gi) || [];
  return separators.length >= 2 || (separators.length >= 1 && conjunctions.length >= 2) || conjunctions.length >= 3;
}

export function parseStage1RouteOutput(
  rawText: string,
  options: { maxDomains?: number } = {}
): Stage1RouteResult {
  const maxDomains = Math.max(1, Math.min(10, options.maxDomains ?? MAX_STAGE1_DOMAINS));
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
    if (domains.length >= maxDomains) break;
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
    | 'group.list'
    | 'account.list'
    | 'inbox.unread'
    | 'ai.status'
    | 'audit.logs'
    | 'audit.db_verify'
    | 'audit.doctor'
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
  /\b(?:who\s+are\s+you|what(?:'s|\s+is)?\s+(?:my\s+|the\s+)?(?:current\s+|active\s+)?(?:ai\s+|gemini\s+|llm\s+)?model|which\s+(?:ai\s+|gemini\s+)?model|in\s+which\s+model|(?:current|active)\s+(?:ai\s+|gemini\s+)?model|what\s+model\s+are\s+you(?:\s+running|\s+using|\s+working)?|running\s+on\s+which\s+model|your\s+(?:ai\s+|current\s+)?model)\b/i;

const LOCAL_NAME_ORIGIN_RE =
  /\b(?:why\s+(?:the\s+name\s+|is\s+(?:it|your\s+name)\s+|your\s+name\s+is\s+)?mirrorgram|what\s+does\s+mirrorgram\s+mean|meaning\s+of\s+mirrorgram)\b/i;

const LOCAL_CASUAL_REACTION_RE =
  /^(?:ha+h*a*|he+h*e*|lol+|lmao+|rofl|nice+|cool+|awesome+|great+|good|sweet+|wow+|neat|op|lit|sick|fire|okay+|ok+|kk+|alright|hm+|hmm+|uh+|yep|yup|yeah|yes\s+cool|thanks?(?:\s+(?:a\s+lot|so\s+much|bro|man|buddy))?|thank\s+you(?:\s+(?:so\s+much|a\s+lot))?|thx|ty)[!.?\s]*$/i;

const LOCAL_ALIVE_PING_RE =
  /^(?:(?:hey|hi|hello|yo|sup)[,\s]+)*(?:are\s+(?:you|u)\s+alive|r\s+u\s+alive|you\s+there|u\s+there|still\s+there|ping|wake\s+up)[!.?\s]*$/i;

const LOCAL_GREETING_RE =
  /^(?:hi+|hello+|hey+|yo+|sup+|good\s+(?:morning|afternoon|evening)|bye+|exit|quit|help|examples?)[!.?\s]*$/i;

const LOCAL_SYMBOL_OR_EMOJI_ONLY_RE = /^[^\p{L}\p{N}]+$/u;

const LOCAL_BANTER_SLANG_RE =
  /^(?:bruh+|bro+|dude|meh|idk|bored|wtf+|fr+|frfr|no\s+cap|cap|sus|dead|rip|gg+|oof+|sheesh|bet|nah+|nope|huh|what|wait|same|mood|yawn|zzz+|test|testing|hello\s+world)[!.?\s]*$/i;

const REAL_ACTION_TARGET_GUARD_RE =
  /\b(?:list|show|get|fetch|find|search|read|check|audit)\s+(?:my\s+|all\s+|recent\s+|last\s+)?(?:channels?|chats?|messages?|videos?|unreads?|logs?|accounts?|members?|folders?|files?|pdfs?|backups?|groups?|dialogs?)\b/i;

const REAL_MUTATION_GUARD_RE =
  /\b(?:download|backup|relay|forward|send|delete|export|pin|unpin|react|edit|leave|join|mute|unmute|archive|clean|clearn|cleen|declutter|schedule|transcribe|digest|index|sync)\b/i;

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
    '  • Safe Folder Tools: inspect folder roots/subfolders/free space (fs.inspect_folder) and auto-create missing output folders (fs.ensure_output_dir)',
    '  • Atomic Tools: chat.resolve, msg.search/read/send/forward/edit/pin/react/delete, member.list, unread flag, archive/folders, join & leave',
    '  • Automation & AI: broadcast campaigns, inbox triage, clean hygiene, schedule/notes, away auto-responder, AI digest/ask/transcribe/index, update check/apply & doctor diagnostics',
    `  • App Controls: ${buildCompactAppControlsSummary()}`,
    '  • Safety Limits: I cannot read arbitrary file contents, move/rename/delete existing local files, or run shell commands (use an external coding agent with MirrorGram `--json` / `--dry-run` for full workspace organization).',
    'Try: "resolve Rahul and search his PDFs", "switch to turbo mode", or "create folder D:\\Courses\\Stage and download #123632-#123779 there".',
  ].join('\n');
}

const UNSAFE_LOCAL_FILE_READ_RE =
  /\b(?:read|open|show|cat|print|dump|display|view|contents?\s+of)\s+(?:my\s+|the\s+|this\s+)?(?:\.env\b|\.ssh\b|id_rsa\b|credentials?\b|secrets?\b|.*\.env\b|[\w.-]+\.(?:txt|md|json|yaml|yml|toml|ini|conf|cfg|env|pem|key|sh|ps1|py|js|ts)\b(?:\s+file)?|(?:local\s+)?file\b)/i;

const UNSAFE_LOCAL_FILE_MUTATION_RE =
  /\b(?:delete|remove|rm|erase|wipe|trash|move|mv|rename|ren|overwrite|modify|edit)\s+(?:my\s+|the\s+|all\s+|old\s+|some\s+|any\s+)?(?:local\s+)?files?\b|\b(?:delete|remove|move|rename)\s+.+\s+\bin\s+(?:downloads|desktop|documents|folder|directory|[a-z]:\\|\/)/i;

const TELEGRAM_CONTENT_EXEMPT_RE =
  /\b(?:messages?|msgs?|posts?|dms?|chats?|channels?|groups?|dialogs?|transcribe|audio|voice|note\s+add|saved\s+messages|deleted[\s-]?accounts?)\b/i;

/**
 * Deterministic 0-token refusal for requests to read arbitrary local file contents
 * (e.g. `.env`, `.ssh`) or delete/move/rename existing files on disk.
 * Does NOT block folder metadata checks, creating output directories, or Telegram operations.
 */
export function detectUnsafeLocalFileRequest(userRequest: string): string | null {
  const clean = String(userRequest || '').trim();
  if (!clean) return null;
  if (TELEGRAM_CONTENT_EXEMPT_RE.test(clean)) return null;
  // Never block legitimate folder creation / inspection / download workflows
  if (
    /\b(?:create|make|mkdir|ensure|inspect|check|browse|list)\s+(?:a\s+|the\s+)?(?:output\s+)?(?:folder|dir|directory|subfolders?|roots?|free\s+space)\b/i.test(
      clean
    ) &&
    !/\b(?:delete|remove|rm|move|rename|read|cat|dump)\b/i.test(clean)
  ) {
    return null;
  }
  const readsSecretOrFile =
    /\.(?:env|ssh)\b|\bid_rsa\b/i.test(clean) || UNSAFE_LOCAL_FILE_READ_RE.test(clean);
  const mutatesFiles = UNSAFE_LOCAL_FILE_MUTATION_RE.test(clean);
  if (!readsSecretOrFile && !mutatesFiles) return null;

  return [
    "I can't read arbitrary file contents (like `.env` or personal files), delete/move/rename existing local files, or run shell commands.",
    'I CAN inspect folder locations/subfolders/free space (`fs.inspect_folder`) and create missing output directories (`fs.ensure_output_dir`) for MirrorGram downloads, exports, and PDF catalogs.',
    'For full local file organization, connect an external coding agent using MirrorGram CLI flags `--json` and `--dry-run`.',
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

  // 6. Alive / presence pings (0 tok · local, guarded against trailing action commands)
  if (
    LOCAL_ALIVE_PING_RE.test(text) &&
    !REAL_ACTION_TARGET_GUARD_RE.test(text) &&
    !REAL_MUTATION_GUARD_RE.test(text)
  ) {
    return "Yes, I'm online and ready! What would you like to do?";
  }

  // 6b. Pure emoji/punctuation or short bored banter (0 tok · local)
  if (
    text.length <= 32 &&
    !text.startsWith('/') &&
    !REAL_ACTION_TARGET_GUARD_RE.test(text) &&
    !REAL_MUTATION_GUARD_RE.test(text) &&
    (LOCAL_SYMBOL_OR_EMOJI_ONLY_RE.test(text) || LOCAL_BANTER_SLANG_RE.test(text))
  ) {
    return [
      `I'm right here (v${version}) — try something real:`,
      '  • "list channels"',
      '  • "check unread"',
      '  • "count deleted accounts"',
    ].join('\n');
  }

  // 7. Greetings, goodbye & bare help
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

  if (
    /^(?:(?:can|could|would|will)\s+you\s+|please\s+)?(?:(?:list|show|get|view)(?:\s+me)?\s+(?:all\s+|the\s+|my\s+)?(?:saved\s+|stored\s+|configured\s+)?|my\s+(?:saved\s+)?)channels?$/.test(
      text
    )
  ) {
    return { tool: 'channel.list', args: {}, summary: 'Listing saved channels' };
  }
  if (
    /^(?:(?:can|could|would|will)\s+you\s+|please\s+)?(?:(?:list|show|get|view)(?:\s+me)?\s+(?:all\s+|the\s+|my\s+)?(?:saved\s+|contact\s+)?|my\s+(?:saved\s+|contact\s+)?)groups?$/.test(
      text
    )
  ) {
    return { tool: 'group.list', args: {}, summary: 'Listing saved contact groups' };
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
  if (/^(?:(?:check|show|get)\s+)?(?:(?:my|the|current)\s+)?(?:ai|gemini)(?:\s+model)?\s+status$/.test(text)) {
    return { tool: 'ai.status', args: {}, summary: 'Checking Gemini AI status' };
  }
  if (/^(?:show\s+logs|logs|recent\s+logs)$/.test(text)) {
    return { tool: 'audit.logs', args: {}, summary: 'Showing recent logs' };
  }
  if (/^(?:verify\s+db|check\s+db|db\s+verify)$/.test(text)) {
    return { tool: 'audit.db_verify', args: {}, summary: 'Verifying SQLite database' };
  }
  if (
    /\b(?:github|repo(?:sitory)?)\b/.test(text) &&
    /\b(?:prove|verify|check|exists?|real|online|reach(?:able)?|live|http)\b/.test(text) &&
    !/\b(?:download|backup|delete|send|forward|clone|fork|star|push|pull)\b/.test(text)
  ) {
    return {
      tool: 'audit.doctor',
      args: { online: true },
      summary: 'Checking GitHub Releases & repo reachability online',
    };
  }
  const updateNormalized = text
    .replace(/\b(?:please|pls|kindly|can\s+you|could\s+you|the|my|this)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (
    /^(?:mirrorgram\s+-[uU]|mirrorgram\s+update(?:\s+--check)?|(?:update|upgrade)\s+(?:mirrorgram(?:\s+(?:cli|app))?|cli|app)|check\s+(?:for\s+)?(?:mirrorgram\s+)?updates?(?:\s+for\s+mirrorgram)?|is\s+mirrorgram\s+up\s+to\s+date|is\s+there\s+a?\s*newer\s+version\s+of\s+mirrorgram|any\s+(?:new\s+)?mirrorgram\s+update)$/.test(
      updateNormalized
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

const SESSION_RECALL_TRIGGER_RE =
  /\b(?:do(?:es)?\s+you\s+(?:also\s+)?remember|remember\s+(?:the|that|my|our|what|when|which)|what\s+do\s+you\s+remember|things?\s+you\s+remember|what\s+did\s+i\s+(?:say|share|send|mention|ask)|what\s+(?:we|i)\s+(?:discussed|talked\s+about|shared\s+earlier)|earlier\s+(?:post|link|message|msg|video|channel|turn|conversation|chat)|previous\s+(?:post|link|message|msg|video|channel)|(?:start|first|opening|thumbnail|thumnail)\s+(?:post\s+)?link|recap\s+(?:this|our)\s+(?:session|chat|conversation)|session\s+recap|what\s+was\s+(?:the|that)\s+(?:.+?\s+)?(?:i|we)\s+(?:shared|sent|mentioned|posted|said)|before\s+(?:in\s+this\s+chat|earlier))\b/i;

/**
 * Detects explicit user questions asking about earlier turns/links/facts in the
 * current RAM-only session (triggers zero-network `session.recall`).
 */
export function isSessionRecallRequest(userRequest: string): boolean {
  const clean = String(userRequest || '').trim();
  if (!clean || clean.length > 260) return false;
  if (
    /\b(?:download|backup|relay|forward|delete|mute|unmute|archive|leave|broadcast|schedule|watch\s+start|export|catalog|rebrand)\b/i.test(
      clean
    ) &&
    !/\b(?:remember|recap|what\s+did\s+i|earlier\s+(?:post|link|message))\b/i.test(clean)
  ) {
    return false;
  }
  return SESSION_RECALL_TRIGGER_RE.test(clean);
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
        stage: 'stage1',
        jsonMode: true,
        temperature: 0,
        maxTokens: 384,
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

  const maxDomains = isCompoundMultiDomainPrompt(safeRequest)
    ? MAX_STAGE1_COMPOUND_DOMAINS
    : MAX_STAGE1_DOMAINS;
  let lastErr = '';
  for (let attempt = 0; attempt < 2; attempt++) {
    const resp = await invokeAi(messages, options.config);
    options.onAiResponse?.(resp);
    try {
      return parseStage1RouteOutput(resp.text, { maxDomains });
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

function formatCompactParamType(prop: {
  type: string;
  enum?: readonly string[];
  items?: { type: string };
}): string {
  if (prop.enum && prop.enum.length > 0) {
    return prop.enum.length <= 6 ? prop.enum.join('|') : `${prop.type}`;
  }
  if (prop.type === 'array') {
    const it = prop.items?.type === 'number' ? 'num' : prop.items?.type === 'string' ? 'str' : 'any';
    return `${it}[]`;
  }
  if (prop.type === 'number') return 'num';
  if (prop.type === 'boolean') return 'bool';
  if (prop.type === 'string') return 'str';
  return prop.type;
}

function formatActionSchemaLine(action: AgentActionDef): string {
  const badge = action.riskTier === 'destructive' ? '[!]' : '';
  const req = new Set(action.paramsSchema.required ?? []);
  const props = Object.entries(action.paramsSchema.properties ?? {}).map(([k, p]) => {
    const mark = req.has(k) ? '*' : '?';
    return `${k}${mark}:${formatCompactParamType(p)}`;
  });
  const paramStr = props.length > 0 ? `{${props.join(',')}}` : '{}';
  const outKeys = action.riskTier !== 'read' && action.outputsSchema ? Object.keys(action.outputsSchema) : [];
  const outPart = outKeys.length > 0 ? ` =>${outKeys.join(',')}` : '';
  return `- ${action.name}${badge}(${paramStr})${outPart}: ${action.summary}`;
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
export const ACCOUNT_DECLUTTER_FOLLOW_UP_OPTIONS: readonly string[] = [
  'Mute selected noisy channels',
  'Archive selected noisy channels',
  'Move them to a folder',
  'Leave selected channels (preview first)',
];

const IN_CHAT_MESSAGE_CLEAN_RE =
  /\b(?:service\s+(?:messages?|notices?)|join\s*\/\s*leave|pin\s+notices?|my\s+(?:own\s+)?messages?|dead[\s-]?account\s+dms?|deleted[\s-]?accounts?|older\s+than\s+\d+\s*[dwm]|regex|bulk\s+delete\s+my\s+messages)\b/i;

const SPECIFIC_CHANNEL_OR_PERM_CHECK_RE =
  /\b(?:permissions?|perms?|admin\s+rights?|can\s+(?:i\s+)?(?:post|read|forward|edit|delete)|unread\s+status|status\s+for\b|(?:channel|group|chat)\s+(?:with\s+title|named|called|titled)\b)\b/i;

const SPECIFIC_TARGET_TOKEN_RE =
  /(?:https?:\/\/(?:t|telegram)\.me\/|-100\d{5,}|@[A-Za-z][A-Za-z0-9_]{2,}|#\d{2,}|[\u{1D400}-\u{1D7FF}])/u;

const ACCOUNT_DECLUTTER_SUBJECT_RE =
  /\b(?:messy|noisy|spammy|spam|cluttered|clutter|high[\s-]?unread|high[\s-]?volume|keep(?:s)?\s+posting|posting\s+posts|too\s+many\s+posts|inactive\s+channels?|declutter|organize\s+(?:my|the)\s+(?:account|channels?|dialogs?|chats?)|(?:clean|clearn|cleen|tidy)\s+up\s+(?:my|the|account\s+\d+)\s*(?:account|telegram|dialogs?|channels?)?|(?:clean|clearn|cleen|tidy)\s+up\s+account\s+\S+)\b/i;

const DECLUTTER_QUALIFIER_RE =
  /\b(?:clean|clearn|cleen|tidy|declutter|noise|noisy|spam|spammy|messy|posting|inactive|dormant|high[\s-]?unread|too\s+many\s+unread|most\s+unread)\b/i;

/**
 * Extracts a natural-language account selector (e.g. "Account 4", "@latens0x", "+15551234567")
 * from prompt text when the CLI `--account` flag was not passed.
 */
export function extractAccountSelectorFromPrompt(
  text: string,
  knownAccounts: ReadonlyArray<{ first_name?: string | null; last_name?: string | null; username?: string | null; phone?: string | null; masked_phone?: string | null }> = []
): string | null {
  const clean = String(text || '').trim();
  if (!clean) return null;

  // 1. Match known connected accounts first (longest label wins)
  const candidates: Array<{ needle: string; value: string }> = [];
  for (const acc of knownAccounts) {
    const first = (acc.first_name || '').trim();
    const last = (acc.last_name || '').trim();
    const full = [first, last].filter(Boolean).join(' ').trim();
    const user = (acc.username || '').trim().replace(/^@+/, '');
    const phone = (acc.phone || '').trim();
    if (full && full.length >= 3) candidates.push({ needle: full, value: full });
    if (first && first.length >= 3) candidates.push({ needle: first, value: first });
    if (user && user.length >= 3) {
      candidates.push({ needle: `@${user}`, value: `@${user}` });
      candidates.push({ needle: user, value: `@${user}` });
    }
    if (phone && phone.replace(/\D/g, '').length >= 7) {
      candidates.push({ needle: phone, value: phone });
    }
  }
  candidates.sort((a, b) => b.needle.length - a.needle.length);
  const lower = clean.toLowerCase();
  for (const c of candidates) {
    const escaped = c.needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?:^|[^A-Za-z0-9_@+])${escaped}(?:$|[^A-Za-z0-9_])`, 'i');
    if (re.test(clean) && lower.includes(c.needle.toLowerCase())) {
      return c.value;
    }
  }

  // 2. Explicit numbered / labeled account pattern (e.g. "clean up Account 4", "on account 4", "for Account 2")
  const explicitNum = clean.match(
    /\b(?:(?:on|for|in|from|with|use|clean(?:ing)?\s+up|clearn\s+up|tidy\s+up|declutter)\s+)?(account\s+#?\d{1,3})\b/i
  );
  if (explicitNum && explicitNum[1]) {
    return explicitNum[1].replace(/\s+#/, ' ').replace(/\s+/g, ' ').trim();
  }

  // 3. Explicit phone number with leading + (skip -100 channel IDs)
  const phoneMatch = clean.match(/(?:^|\s)(\+\d{7,15})(?=$|\s|[,.!?])/);
  if (phoneMatch && phoneMatch[1]) {
    return phoneMatch[1];
  }

  // 4. Explicit "on/for/from account <token>" when not "my/the/this/a/all"
  const namedAcct = clean.match(
    /\b(?:on|for|in|from|with)\s+account\s+(["']?)([A-Za-z0-9_.@+-]{3,40})\1/i
  );
  if (namedAcct && namedAcct[2] && !/^(?:my|the|this|that|all|any|our|your|status|list|info|settings?)$/i.test(namedAcct[2])) {
    return namedAcct[2];
  }

  return null;
}

/**
 * Detects account-level channel/dialog hygiene & declutter requests (tolerating typos like "clearn up"),
 * while explicitly excluding in-chat message deletion requests meant for `clean.*` AND specific
 * channel permission / unread-status lookups.
 */
export function isAccountDeclutterIntent(text: string): boolean {
  const clean = String(text || '').trim();
  if (!clean) return false;
  if (IN_CHAT_MESSAGE_CLEAN_RE.test(clean)) return false;
  if (SPECIFIC_CHANNEL_OR_PERM_CHECK_RE.test(clean)) return false;
  if (
    SPECIFIC_TARGET_TOKEN_RE.test(clean) &&
    !/\b(?:messy|noisy|spammy|declutter|keep(?:s)?\s+posting|posting\s+posts|too\s+many\s+posts|high[\s-]?unread|inactive\s+channels?)\b/i.test(
      clean
    )
  ) {
    return false;
  }
  if (ACCOUNT_DECLUTTER_SUBJECT_RE.test(clean)) return true;
  if (
    /\b(?:find|audit|list|show|identify|spot|check)\b/i.test(clean) &&
    /\b(?:channels?|groups?|dialogs?|chats?)\b/i.test(clean) &&
    DECLUTTER_QUALIFIER_RE.test(clean)
  ) {
    return true;
  }
  return false;
}

export function buildDomainActionPicker(domains: readonly ActionDomain[]): Stage2AskUserDecision | null {
  if (!domains || domains.length === 0) return null;
  const primary = domains[0];
  if (primary === 'chat') {
    return {
      type: 'ask_user',
      question: 'How would you like to inspect or organize your account chats?',
      options: [
        'Audit noisy/high-unread joined channels (chat.audit_dialogs)',
        ...ACCOUNT_DECLUTTER_FOLLOW_UP_OPTIONS,
      ],
      allow_custom: true,
    };
  }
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
  'auth login|logout|vault --status|auth status (NEVER "account login")',
  'backup run -s <s> -d <d> [--relay-only] [--rebrand] (noforwards=>--relay-only, NEVER "--protected")',
  'download -s <s> --dir <d> [--from <= --to] [--threads <1-8>]',
  'watch start -s <s> -d <d> | ai setup|model|ask|digest|transcribe | doctor | db verify',
  'msg delete --yes | clean my-messages|deleted-accounts --yes (standalone CLI --yes executes deletion; --dry-run previews)',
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

  const sortedReadTools = [...scoped.readTools].sort((a, b) => a.name.localeCompare(b.name));
  const sortedPlanActions = [...scoped.planActions].sort((a, b) => a.name.localeCompare(b.name));
  const readLines = sortedReadTools.map(formatActionSchemaLine);
  const planLines = sortedPlanActions.map(formatActionSchemaLine);
  const rtLine = formatRuntimeLine(options.runtime);

  const hasDomain = (...ds: string[]) => ds.some((d) => domains.includes(d));

  // Prefix-cache friendly ordering: static instructions & sorted schemas FIRST, volatile context LAST.
  const lines = [
    buildAssistantIdentityPrefix(options.runtime?.version),
    'MirrorGram AI Operator — NEVER act as a passive help-doc chatbot. Strict JSON only (no fences).',
    'Rules:',
    '- Never invent IDs/counts/sizes/names or run shell/code; inspect via call_tool first.',
    '- chat.resolve ONLY returns peer metadata; call msg.search or msg.read before claiming any text/phrase/typo/message was or was not found.',
    '- Secrets/login/vault/API key=>handoff. NEVER pass empty strings ("") or placeholders—use ask_user.',
    '- Read checks=>call read tools then 1 direct_reply. Put chat.resolve in read phase (never put chat.resolve inside confirm_plan).',
    '- AI mode ask/smart ignores -y. Pipe steps via "$step<N>.<out>".',
    ...(hasDomain('msg', 'download', 'backup')
      ? [
          '- Course end/sizes: msg.find_boundary (past 100+ posts; canonical param fromId) or msg.scan_range/download.preflight ONCE—NEVER crawl forward with repeated msg.read.',
          '- Protected/noforwards sources (noforwards:true in chat.resolve or msg.find_boundary): NEVER assume native-only forwarding works. For contiguous ranges prefer backup.run {source, dest, range:"start-end", relay_only:true}, or msg.forward (auto-switches to download & re-upload relay).',
          '- Scan-then-ask (even in Turbo): when asked to scan/find boundary/size AND vaguely "save it"/"help me save it"/"back it up" without specifying method (download/relay/both/export) AND destination folder/channel, run the read-only scan FIRST, report exact start/end IDs, boundary, file counts, and total size, then call ask_user. NEVER invent a folder from fs.inspect_folder("roots").',
          '- Multi-keyword: pass queries:[...] in 1 msg.search; max 1 fallback search if hits unrelated.',
          '- Ranges/threads: --from <= --to; --threads <1-8>. Original titles/order=>preserve_names:true or output:"%(id)s_%(title)s.%(ext)s".',
        ]
      : []),
    ...(hasDomain('msg', 'inbox', 'clean', 'chat')
      ? ['- Counts/rankings: aggregate_only:true (msg.read/scan_range), sort_by:"unread_desc"+summary_only:true (inbox.unread), count_only:true (clean.deleted_accounts_preview).']
      : []),
    ...(hasDomain('msg', 'inbox', 'chat', 'schedule')
      ? ['- Cross-account: pass account:"all" or accounts:[...] in 1 call.']
      : []),
    ...(hasDomain('ai', 'msg')
      ? ['- Audio/voice Q&A: check cached ai.ask FIRST before live msg.read + ai.transcribe.']
      : []),
    ...(hasDomain('broadcast')
      ? ['- broadcast.run: NEVER pass group/-g with --to <id>; no \\${...} escapes on Windows.']
      : []),
    ...(hasDomain('chat', 'inbox', 'clean')
      ? ['- DISCOVER FIRST for account cleanup: call chat.audit_dialogs before asking, then offer mute/archive/folder/leave.']
      : []),
    ...(hasDomain('clean', 'chat')
      ? ['- Count/preview without deleting: clean.deleted_accounts_preview(count_only:true) or clean.my_messages_preview (NEVER chat.audit_dialogs or inbox.unread).']
      : []),
    ...(hasDomain('fs', 'download', 'export', 'catalog')
      ? ['- Folders: fs.inspect_folder (metadata/roots/free space) & fs.ensure_output_dir (create missing output dirs). CANNOT read/delete/move/rename files or run shell (suggest external agent w/ --json/--dry-run).']
      : []),
    '- Follow-ups: add new evidence; never repeat your previous reply verbatim. UI controls=>app.*.',
    ...(hasDomain('app')
      ? ['- session.recall: match exact label & turn; never swap end/last for start/thumbnail; admit if unrecorded.']
      : []),
    'Shapes (MUST include "type"): {"type":"call_tool","tool":"","args":{},"thought_summary":""} | {"type":"direct_reply","message":""} | {"type":"ask_user","question":"","options":[],"allow_custom":true} | {"type":"confirm_plan","summary":"","steps":[{"tool":"","args":{},"warnings":[]}],"notes":[]} | {"type":"handoff","command":"","reason":""} | {"type":"abort","reason":""}',
    `[CLI QUICK REFERENCE] ${CLI_QUICK_REFERENCE}`,
    `[APP CONTROLS] ${buildCompactAppControlsSummary()}`,
    `READ(max ${DEFAULT_MAX_READ_TOOLS_PER_TURN}/turn; *req ?opt):`,
    ...(readLines.length > 0 ? readLines : ['(none)']),
    'ACTIONS(confirm_plan only; [!]=destructive):',
    ...(planLines.length > 0 ? planLines : ['(none)']),
  ];

  if (options.includeInventory) {
    lines.push(`[INSTALLED FEATURES] ${buildCompactFeatureInventory()}`);
    lines.push('Anti-hallucination: Never claim a feature in [INSTALLED FEATURES] is missing.');
  }
  if (options.connectedContext && options.connectedContext.trim()) {
    lines.push(`[CONNECTED CONTEXT]\n${options.connectedContext.trim()}`);
  }
  if (options.pinnedAccount && options.pinnedAccount.trim()) {
    lines.push(
      `[PINNED ACCOUNT] Always pass account="${options.pinnedAccount.trim()}" to account-scoped tools.`
    );
  }
  if (rtLine) lines.push(rtLine);

  return lines.join('\n');
}

function sanitizeHandoffCommand(rawCmd: string): string | null {
  const clean = rawCmd.trim().replace(/\s+/g, ' ');
  return ALLOWED_HANDOFF_COMMANDS.has(clean) ? clean : null;
}

export function stripDryRunFlag(cmd: string): string {
  return String(cmd || '')
    .replace(/\s+--dry-run(?=\s|$)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

const KNOWN_STAGE2_DECISION_TYPES = new Set([
  'call_tool',
  'direct_reply',
  'ask_user',
  'confirm_plan',
  'handoff',
  'abort',
]);

function normalizeStage2DecisionObject(raw: Record<string, unknown>): Record<string, unknown> {
  if (typeof raw.type === 'string' && raw.type.trim()) {
    return { ...raw, type: raw.type.trim().toLowerCase() };
  }
  const keys = Object.keys(raw);
  // Handle wrapped shape like {"call_tool":{"tool":"...","args":{...}}} or {"direct_reply":"..."}
  if (keys.length === 1 && KNOWN_STAGE2_DECISION_TYPES.has(keys[0].toLowerCase())) {
    const k = keys[0];
    const normalizedType = k.toLowerCase();
    const inner = raw[k];
    if (isPlainObject(inner)) {
      return { ...inner, type: normalizedType };
    }
    if (typeof inner === 'string') {
      if (normalizedType === 'direct_reply') return { type: 'direct_reply', message: inner };
      if (normalizedType === 'abort') return { type: 'abort', reason: inner };
    }
  }
  // Infer missing "type" from unambiguous structural keys
  if (typeof raw.tool === 'string' && raw.tool.trim()) {
    return { ...raw, type: 'call_tool', args: isPlainObject(raw.args) ? raw.args : {} };
  }
  if (typeof raw.summary === 'string' && Array.isArray(raw.steps)) {
    return { ...raw, type: 'confirm_plan' };
  }
  if (typeof raw.question === 'string' && (Array.isArray(raw.options) || raw.allow_custom === true)) {
    return { ...raw, type: 'ask_user' };
  }
  if (typeof raw.command === 'string' && raw.command.trim()) {
    return { ...raw, type: 'handoff' };
  }
  if (
    (typeof raw.message === 'string' && raw.message.trim()) ||
    (typeof raw.direct_reply === 'string' && raw.direct_reply.trim())
  ) {
    if (keys.every((k) => k === 'message' || k === 'direct_reply' || k === 'text')) {
      return { ...raw, type: 'direct_reply' };
    }
  }
  return raw;
}

export function validateStage2Decision(
  rawInput: unknown,
  options: { scopedNames?: Set<string>; dryRun?: boolean } = {}
): Stage2Decision {
  if (!isPlainObject(rawInput)) {
    throw new Error('Assistant decision must be a JSON object.');
  }
  const raw = normalizeStage2DecisionObject(rawInput);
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
    if (action.riskTier !== 'read' && action.domain !== 'app') {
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
        const schemaHint =
          action.name === 'download.range' && /\baccounts\b/i.test(validated.error)
            ? ' (schema hint: accounts expects string or string[], or singular account alias)'
            : '';
        throw new Stage2ValidationError(
          `Invalid arguments for "${action.name}": ${validated.error}${schemaHint}`,
          { toolName: action.name, isMissingParam: /missing|empty|placeholder/i.test(validated.error) }
        );
      }
      const stepWarnings = Array.isArray(rawStep.warnings)
        ? rawStep.warnings
            .filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
            .map((w) => redactText(w.trim()))
        : [];
      const rawEqCmd = action.buildCommand(validated.params);
      if (/(?:^|\s)(?:""|'')(?=\s|$)/.test(rawEqCmd)) {
        throw new Stage2ValidationError(
          `Refused broken command preview with empty argument for "${action.name}".`,
          { toolName: action.name, isMissingParam: true }
        );
      }
      const eqCmd = options.dryRun === false ? stripDryRunFlag(rawEqCmd) : rawEqCmd;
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
  options: { scopedNames?: Set<string>; dryRun?: boolean } = {}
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
