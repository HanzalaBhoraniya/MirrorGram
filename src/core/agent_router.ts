import { redactText } from '../../server/paths.ts';
import {
  DOMAIN_SUMMARIES,
  HANDOFF_TOPICS,
  getActionByName,
  getScopedActionsForDomains,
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

export const MAX_STAGE1_DOMAINS = 3;
export const DEFAULT_MAX_AGENT_TURNS_V2 = 8;
export const DEFAULT_MAX_READ_TOOLS_PER_TURN = 4;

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
  status: 'core' | 'beta';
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

export interface Stage2AbortDecision {
  type: 'abort';
  reason: string;
}

export type Stage2Decision =
  | Stage2CallToolDecision
  | Stage2AskUserDecision
  | Stage2ConfirmPlanDecision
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

export function buildStage1SystemPrompt(): string {
  const domainLines = DOMAIN_SUMMARIES.map((d) => `${d.domain}:${d.summary}`);
  const handoffKeys = Object.keys(HANDOFF_TOPICS).filter((k) => k !== 'credentials');

  return [
    'MirrorGram Stage-1 Router. Pick<=3 domains or handoff. JSON only, no fences.',
    'Schema:{"domains":["..."],"handoff":"topic|null","direct_reply":"text|null"}',
    `Handoff topics(empty domains):${handoffKeys.join(',')}`,
    'Rules: login/OTP/2FA/api_hash/vault/logout/Gemini key=>handoff. Recall/meta about session=>empty domains+direct_reply from [SESSION CONTEXT]. Unrelated=>empty domains+short direct_reply.',
    'Domains:',
    ...domainLines,
  ].join('\n');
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
    const h = parsed.handoff.trim();
    if (h.toLowerCase() !== 'null') {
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

export function resolveHandoffTarget(handoffKey: string): { command: string; reason: string } {
  const normalized = handoffKey.trim().toLowerCase();
  if (HANDOFF_TOPICS[normalized]) {
    return HANDOFF_TOPICS[normalized];
  }
  if (/ai\.setup|gemini|api[_ ]?key/i.test(normalized)) {
    return HANDOFF_TOPICS['ai.setup'];
  }
  if (/vault|master[_ ]?key|encrypt/i.test(normalized)) {
    return HANDOFF_TOPICS['auth.vault'];
  }
  if (/logout|sign.?out/i.test(normalized)) {
    return HANDOFF_TOPICS['auth.logout'];
  }
  return HANDOFF_TOPICS['auth.login'];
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
      /\b(auth\s+login|auth\s+logout|auth\s+vault|ai\s+setup|change\s+(?:my\s+)?api\s*key|set\s+(?:my\s+)?gemini\s*(?:api\s*)?key)\b/i.test(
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

  // Vault lock / unlock / password management
  if (
    /\b(auth\s+vault|change\s+(?:my\s+)?vault\s+password|reset\s+(?:my\s+)?vault\s+password|lock\s+(?:the\s+)?vault|unlock\s+(?:the\s+)?vault|encrypt\s+(?:my\s+)?(?:session|accounts|vault)|master\s*key|vault\s+password)\b/i.test(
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
  tool: 'channel.list' | 'inbox.unread' | 'ai.status' | 'audit.logs' | 'audit.db_verify';
  args: Record<string, unknown>;
  summary: string;
}

const LOCAL_GREETING_HELP_RE =
  /^(?:hi+|hello+|hey+|yo+|good\s+(?:morning|afternoon|evening)|thanks?|thank\s+you|thx|ok(?:ay)?|bye+|exit|quit|help|examples?|features?|capabilities?|what\s+(?:things\s+)?(?:can\s+you|you\s+can)\s+do(?:\s+for\s+me)?|what\s+do\s+you\s+do(?:\s+for\s+me)?|what\s+are\s+your\s+(?:features|capabilities)|how\s+can\s+you\s+help(?:\s+me)?)[!.?\s]*$/i;

const LOCAL_CAPABILITIES_RE =
  /^(?:features?|capabilities?|what\s+(?:things\s+)?(?:can\s+you|you\s+can)\s+do(?:\s+for\s+me)?|what\s+do\s+you\s+do(?:\s+for\s+me)?|what\s+are\s+your\s+(?:features|capabilities)|how\s+can\s+you\s+help(?:\s+me)?)[!.?\s]*$/i;

/**
 * Zero-token local fast-path for greetings, small talk, help, and capability questions.
 */
export function detectLocalGreetingOrHelp(userRequest: string): string | null {
  const text = String(userRequest || '').trim();
  if (!text || text.length > 64) return null;
  if (!LOCAL_GREETING_HELP_RE.test(text)) return null;

  if (LOCAL_CAPABILITIES_RE.test(text)) {
    return [
      'Here’s what I can do for you in MirrorGram:',
      '  • Channels & inbox: list channels, check unread chats, inspect permissions',
      '  • Downloads: grab video ranges/media into any folder with resume support',
      '  • Backups & catalogs: run channel backups, build PDF catalogs, export chats',
      '  • Maintenance & AI: check logs/DB health, transcribe audio, summarize digests',
      'Type /clear anytime to reset session memory.',
    ].join('\n');
  }
  if (/^(?:thanks?|thank\s+you|thx)[!.?\s]*$/i.test(text)) {
    return 'You’re welcome! Try asking:\n  • "list channels"\n  • "download videos from #10 to #30 into ./videos"\n  • "check unread"';
  }
  if (/^(?:bye+|exit|quit)[!.?\s]*$/i.test(text)) {
    return 'All set—see you next time!';
  }
  if (/^(?:ok(?:ay)?)[!.?\s]*$/i.test(text)) {
    return 'Got it. Tell me what you’d like to do, e.g.:\n  • "list channels"\n  • "download videos from Course Vault into ./videos"\n  • "check unread"';
  }
  return [
    'Hi! I’m MirrorGram AI Assistant. Try one of these:',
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
  if (!text || text.length > 40) return null;

  if (/^(?:list|show|my)\s+channels?$/.test(text)) {
    return { tool: 'channel.list', args: {}, summary: 'Listing saved channels' };
  }
  if (/^(?:unread|check\s+unread|show\s+unread)$/.test(text)) {
    return { tool: 'inbox.unread', args: {}, summary: 'Checking unread chats' };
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

  const messages: AiChatMessage[] = [
    { role: 'system', content: buildStage1SystemPrompt() },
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
  const badge = action.status === 'beta' ? ` [beta/${action.riskTier}]` : '';
  return `- ${action.name}${badge}: ${action.summary} | schema=${JSON.stringify(action.paramsSchema)}`;
}

export function buildStage2SystemPrompt(
  domains: readonly string[],
  options: { allowBeta?: boolean } = {}
): string {
  const scoped = getScopedActionsForDomains(domains, { allowBeta: options.allowBeta });

  const readLines = scoped.readTools.map(formatActionSchemaLine);
  const planLines = scoped.planActions.map(formatActionSchemaLine);
  const disabledBetaLines = scoped.disabledBetaActions.map(
    (a) => `- ${a.name}(beta off): ${a.summary} | dry-run: ${a.buildCommand({})}`
  );

  const lines = [
    'MirrorGram AI Operator. Strict JSON only, no prose/fences.',
    'Rules: 1)Never invent IDs/counts/sizes/names. 2)Inspect state with call_tool before confirm_plan. 3)No shell commands. 4)Secrets/login/vault/API key=>handoff. 5)Missing/ambiguous/risky=>one ask_user question.',
    'Shapes:',
    '{"type":"call_tool","tool":"<read>","args":{},"thought_summary":"short"}',
    '{"type":"ask_user","question":"...","options":["..."],"allow_custom":true}',
    '{"type":"confirm_plan","summary":"...","steps":[{"tool":"<action>","args":{},"warnings":[]}],"notes":[]}',
    '{"type":"handoff","command":"mirrorgram auth login|auth vault --status|auth logout|ai setup|ai model","reason":"..."}',
    '{"type":"abort","reason":"..."}',
    'READ TOOLS(max 4/turn):',
    ...(readLines.length > 0 ? readLines : ['(none)']),
    'ACTION TOOLS(confirm_plan only):',
    ...(planLines.length > 0 ? planLines : ['(none)']),
  ];

  if (disabledBetaLines.length > 0) {
    lines.push(
      'DISABLED BETA(abort+show --dry-run cmd+mention --allow-beta):',
      ...disabledBetaLines
    );
  }

  return lines.join('\n');
}

function sanitizeHandoffCommand(rawCmd: string): string {
  const clean = rawCmd.trim().replace(/\s+/g, ' ');
  if (ALLOWED_HANDOFF_COMMANDS.has(clean)) {
    return clean;
  }
  if (/ai\s+setup/i.test(clean)) return 'mirrorgram ai setup';
  if (/ai\s+model/i.test(clean)) return 'mirrorgram ai model';
  if (/vault/i.test(clean)) return 'mirrorgram auth vault --status';
  if (/logout/i.test(clean)) return 'mirrorgram auth logout';
  return 'mirrorgram auth login';
}

export function validateStage2Decision(
  raw: unknown,
  options: { allowBeta?: boolean; scopedNames?: Set<string> } = {}
): Stage2Decision {
  if (!isPlainObject(raw)) {
    throw new Error('Assistant decision must be a JSON object.');
  }
  const type = raw.type;
  if (typeof type !== 'string') {
    throw new Error('Assistant decision missing string field "type".');
  }

  const allowBeta = Boolean(options.allowBeta);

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
      throw new Error(`Invalid arguments for "${action.name}": ${validated.error}`);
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
      if (action.status === 'beta' && !allowBeta) {
        throw new Error(
          `Action "${action.name}" is marked experimental (beta) and disabled by default. Run "${action.buildCommand({})}" directly or re-run with --allow-beta.`
        );
      }
      if (options.scopedNames && !options.scopedNames.has(action.name)) {
        throw new Error(`Action "${action.name}" is outside the selected domain scope.`);
      }
      const validated = action.validate(rawStep.args);
      if (!validated.ok) {
        throw new Error(`Invalid arguments for "${action.name}": ${validated.error}`);
      }
      const stepWarnings = Array.isArray(rawStep.warnings)
        ? rawStep.warnings
            .filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
            .map((w) => redactText(w.trim()))
        : [];
      steps.push({
        tool: action.name,
        domain: action.domain,
        riskTier: action.riskTier,
        status: action.status,
        params: validated.params,
        equivalent_command: action.buildCommand(validated.params),
        warnings: stepWarnings,
      });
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
    const reason =
      typeof raw.reason === 'string' && raw.reason.trim()
        ? redactText(raw.reason.trim())
        : 'This action requires local masked terminal input.';
    return {
      type: 'handoff',
      command: sanitizeHandoffCommand(rawCommand),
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

export function parseStage2DecisionText(
  text: string,
  options: { allowBeta?: boolean; scopedNames?: Set<string> } = {}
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
