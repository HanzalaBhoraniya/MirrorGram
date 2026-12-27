import type { ParamsJsonSchema, ValidationResult } from './action_registry.ts';
import {
  isValidExecutionModeArg,
  type ExecutionMode,
} from './execution_mode.ts';

export const APP_CONTROL_IDS = [
  'clear',
  'mode',
  'copy',
  'model',
  'auto',
  'status',
  'tokens',
  'memory',
  'theme',
  'compact',
  'clear-history',
  'manual',
  'help',
  'exit',
] as const;

export type AppControlId = (typeof APP_CONTROL_IDS)[number];

export type AppControlPermissionPolicy = 'auto_safe' | 'user_input_only';

export type AppControlSource =
  | 'slash'
  | 'direct_user'
  | 'llm_auto'
  | 'llm_confirmed';

export type ChatThemeOption = 'auto' | 'dark' | 'light' | 'high-contrast';

export const VALID_CHAT_THEMES: readonly ChatThemeOption[] = [
  'auto',
  'dark',
  'light',
  'high-contrast',
] as const;

export interface AppControlDef {
  id: AppControlId;
  slashCommand: `/${AppControlId}`;
  slashDescription: string;
  summary: string;
  aliases: readonly string[];
  paramsSchema: ParamsJsonSchema;
  permissionPolicy: AppControlPermissionPolicy;
  validate: (rawParams: unknown) => ValidationResult;
}

export interface AppControlMatch {
  id: AppControlId;
  params: Record<string, unknown>;
  summary: string;
  requiresConfirmation: boolean;
}

export interface AppControlExecutionResult {
  ok: boolean;
  controlId: AppControlId;
  message: string;
  exit?: boolean;
  manual?: boolean;
  clearScreen?: boolean;
  mode?: ExecutionMode;
  notice?: string;
}

export type AppControlDispatcher = (
  controlId: AppControlId,
  params: Record<string, unknown>,
  ctx: { source: AppControlSource; interactive?: boolean }
) => Promise<AppControlExecutionResult>;

function isPlainObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emptyObjValidator(raw: unknown): ValidationResult {
  if (raw === undefined || raw === null) return { ok: true, params: {} };
  if (!isPlainObj(raw)) return { ok: false, error: 'Parameters must be a JSON object.' };
  if (Object.keys(raw).length > 0) {
    return { ok: false, error: `Unexpected parameter(s): ${Object.keys(raw).join(', ')}.` };
  }
  return { ok: true, params: {} };
}

export function normalizeChatThemeOption(raw: string | null | undefined): ChatThemeOption | null {
  const v = String(raw || '').trim().toLowerCase().replace(/\s+/g, '-');
  if (v === 'auto' || v === 'dark' || v === 'light' || v === 'high-contrast') return v;
  if (v === 'highcontrast' || v === 'contrast' || v === 'hc') return 'high-contrast';
  if (v === 'default' || v === 'system') return 'auto';
  return null;
}

const MODE_RANK: Record<ExecutionMode, number> = {
  ask: 0,
  smart: 1,
  turbo: 2,
};

/**
 * Returns true if switching from `currentMode` to `targetMode` escalates permissions
 * (e.g. ask -> smart, ask -> turbo, smart -> turbo).
 */
export function isModeChangeEscalation(
  currentMode: ExecutionMode,
  targetMode: ExecutionMode
): boolean {
  return MODE_RANK[targetMode] > MODE_RANK[currentMode];
}

export const APP_CONTROLS: readonly AppControlDef[] = [
  {
    id: 'clear',
    slashCommand: '/clear',
    slashDescription: 'Reset in-session memory (0 tok · local)',
    summary: 'Reset RAM SessionMemory / start a fresh chat context (pass clearScreen=true to clear terminal screen too).',
    aliases: ['clear screen', 'cls', 'clear chat', 'reset chat', 'new session', 'clear memory', 'start fresh'],
    paramsSchema: {
      type: 'object',
      properties: {
        clearScreen: { type: 'boolean', description: 'Also clear the terminal screen and redraw header' },
      },
      additionalProperties: false,
    },
    permissionPolicy: 'auto_safe',
    validate: (raw) => {
      if (raw === undefined || raw === null) return { ok: true, params: {} };
      if (!isPlainObj(raw)) return { ok: false, error: 'Parameters must be a JSON object.' };
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (k !== 'clearScreen') return { ok: false, error: `Unknown parameter "${k}".` };
        if (v !== undefined) out.clearScreen = Boolean(v);
      }
      return { ok: true, params: out };
    },
  },
  {
    id: 'mode',
    slashCommand: '/mode',
    slashDescription: 'Permission mode: ask, smart, or turbo (Shift+Tab)',
    summary: 'Inspect or switch permission mode (ask | smart | turbo). Downgrades run immediately; escalations to smart/turbo require user confirmation.',
    aliases: ['turbo mode', 'smart mode', 'ask mode', 'safe mode', 'switch to turbo', 'turn on turbo', 'enable turbo', 'turn off turbo', 'disable turbo', 'current mode', 'what mode am i in'],
    paramsSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['ask', 'smart', 'turbo'],
          description: 'Target permission mode (omit to inspect or open picker)',
        },
      },
      additionalProperties: false,
    },
    permissionPolicy: 'user_input_only',
    validate: (raw) => {
      if (raw === undefined || raw === null) return { ok: true, params: {} };
      if (!isPlainObj(raw)) return { ok: false, error: 'Parameters must be a JSON object.' };
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (k !== 'mode') return { ok: false, error: `Unknown parameter "${k}".` };
        if (v === undefined || v === null || v === '') continue;
        const norm = String(v).trim().toLowerCase();
        if (!isValidExecutionModeArg(norm)) {
          return { ok: false, error: `Invalid mode "${norm}". Expected ask, smart, or turbo.` };
        }
        out.mode = norm;
      }
      return { ok: true, params: out };
    },
  },
  {
    id: 'copy',
    slashCommand: '/copy',
    slashDescription: 'Copy last CLI command to clipboard',
    summary: 'Copy the last generated CLI command or assistant reply to clipboard.',
    aliases: ['copy last command', 'copy command', 'copy that', 'copy last reply', 'copy reply'],
    paramsSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          enum: ['command', 'reply', 'auto'],
          description: 'What to copy (defaults to last command, falling back to last reply)',
        },
      },
      additionalProperties: false,
    },
    permissionPolicy: 'auto_safe',
    validate: (raw) => {
      if (raw === undefined || raw === null) return { ok: true, params: {} };
      if (!isPlainObj(raw)) return { ok: false, error: 'Parameters must be a JSON object.' };
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (k !== 'target') return { ok: false, error: `Unknown parameter "${k}".` };
        if (v === undefined || v === null || v === '') continue;
        const norm = String(v).trim().toLowerCase();
        if (norm !== 'command' && norm !== 'reply' && norm !== 'auto') {
          return { ok: false, error: `Invalid copy target "${norm}". Expected command, reply, or auto.` };
        }
        out.target = norm;
      }
      return { ok: true, params: out };
    },
  },
  {
    id: 'model',
    slashCommand: '/model',
    slashDescription: 'Pick Gemini model or view health pool',
    summary: 'Switch active Gemini/Gemma model by exact or fuzzy name (e.g. "flash lite", "helium", "gemma"), or open model picker if omitted.',
    aliases: ['change model', 'switch model', 'pick model', 'use flash lite', 'use helium', 'use gemma', 'switch model to'],
    paramsSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Optional model ID or fuzzy alias (e.g. "flash lite", "helium", "gemma")' },
      },
      additionalProperties: false,
    },
    permissionPolicy: 'auto_safe',
    validate: (raw) => {
      if (raw === undefined || raw === null) return { ok: true, params: {} };
      if (!isPlainObj(raw)) return { ok: false, error: 'Parameters must be a JSON object.' };
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (k !== 'model') return { ok: false, error: `Unknown parameter "${k}".` };
        if (v === undefined || v === null) continue;
        const str = String(v).trim();
        if (str.length > 120) return { ok: false, error: 'Model name is too long.' };
        if (str) out.model = str;
      }
      return { ok: true, params: out };
    },
  },
  {
    id: 'auto',
    slashCommand: '/auto',
    slashDescription: 'Switch to Auto-Select & live failover',
    summary: 'Switch model selection back to Auto-Select with live failover.',
    aliases: ['switch to auto model', 'enable auto mode', 'use auto', 'auto model', 'auto mode', 'switch back to auto'],
    paramsSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    permissionPolicy: 'auto_safe',
    validate: emptyObjValidator,
  },
  {
    id: 'status',
    slashCommand: '/status',
    slashDescription: 'Show Gemini live status, health & usage',
    summary: 'Display live runtime status (version, mode, active model, health pool, token totals, account/channel counts).',
    aliases: ['show status', 'check status', 'runtime status', 'current status'],
    paramsSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    permissionPolicy: 'auto_safe',
    validate: emptyObjValidator,
  },
  {
    id: 'theme',
    slashCommand: '/theme',
    slashDescription: 'Theme: auto, dark, light, high-contrast',
    summary: 'Switch terminal color theme (auto | dark | light | high-contrast), or list/cycle themes if omitted.',
    aliases: ['change theme', 'switch theme', 'list themes', 'show themes', 'dark theme', 'light theme', 'high contrast theme'],
    paramsSchema: {
      type: 'object',
      properties: {
        theme: {
          type: 'string',
          enum: ['auto', 'dark', 'light', 'high-contrast'],
          description: 'Theme name (omit to cycle or list available themes)',
        },
        list: { type: 'boolean', description: 'List available themes instead of cycling' },
      },
      additionalProperties: false,
    },
    permissionPolicy: 'auto_safe',
    validate: (raw) => {
      if (raw === undefined || raw === null) return { ok: true, params: {} };
      if (!isPlainObj(raw)) return { ok: false, error: 'Parameters must be a JSON object.' };
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) {
        if (k === 'list') {
          if (v !== undefined) out.list = Boolean(v);
          continue;
        }
        if (k === 'theme') {
          if (v === undefined || v === null || v === '') continue;
          const norm = normalizeChatThemeOption(String(v));
          if (!norm) {
            return {
              ok: false,
              error: `Invalid theme "${String(v)}". Expected auto, dark, light, or high-contrast.`,
            };
          }
          out.theme = norm;
          continue;
        }
        return { ok: false, error: `Unknown parameter "${k}".` };
      }
      return { ok: true, params: out };
    },
  },
  {
    id: 'compact',
    slashCommand: '/compact',
    slashDescription: 'Toggle compact layout density',
    summary: 'Compact active session memory / toggle compact layout density to save tokens and screen space.',
    aliases: ['compact chat', 'compact memory', 'compact mode', 'toggle compact', 'trim context', 'compact density'],
    paramsSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    permissionPolicy: 'auto_safe',
    validate: emptyObjValidator,
  },
  {
    id: 'tokens',
    slashCommand: '/tokens',
    slashDescription: 'Show last-turn & session token breakdown (0 tok)',
    summary: 'Show RAM-only last-turn and session token telemetry (in / cached / think / out / calls).',
    aliases: ['show token usage', 'token usage', 'tokens used', 'token breakdown', 'how many tokens', 'tokens'],
    paramsSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    permissionPolicy: 'auto_safe',
    validate: emptyObjValidator,
  },
  {
    id: 'memory',
    slashCommand: '/memory',
    slashDescription: 'Inspect RAM-only archive & entity ledger (0 tok)',
    summary: 'Show RAM-only SessionMemory archived turn count, index engine, and tracked entities (wiped on /clear or exit).',
    aliases: ['show memory', 'session memory', 'memory status', 'tracked entities'],
    paramsSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    permissionPolicy: 'auto_safe',
    validate: emptyObjValidator,
  },
  {
    id: 'clear-history',
    slashCommand: '/clear-history',
    slashDescription: 'Wipe saved cross-session prompt history',
    summary: 'Wipe saved cross-session prompt history (always requires confirmation unless typed directly as /clear-history).',
    aliases: ['clear history', 'clear prompt history', 'wipe history', 'wipe prompt history', 'delete prompt history'],
    paramsSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    permissionPolicy: 'user_input_only',
    validate: emptyObjValidator,
  },
  {
    id: 'manual',
    slashCommand: '/manual',
    slashDescription: 'Open the manual command menu',
    summary: 'Hand off cleanly back to the Manual arrow-key command launcher.',
    aliases: ['open manual mode', 'switch to manual mode', 'manual mode', 'browse commands', 'open manual menu'],
    paramsSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    permissionPolicy: 'user_input_only',
    validate: emptyObjValidator,
  },
  {
    id: 'help',
    slashCommand: '/help',
    slashDescription: 'Show shortcuts & example prompts (0 tok)',
    summary: 'Show the Keyboard Shortcuts & Commands guide.',
    aliases: ['show shortcuts', 'keyboard shortcuts', 'shortcuts', 'list commands', 'show commands', 'slash commands'],
    paramsSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    permissionPolicy: 'auto_safe',
    validate: emptyObjValidator,
  },
  {
    id: 'exit',
    slashCommand: '/exit',
    slashDescription: 'Leave AI Assistant cleanly',
    summary: 'Close the AI Assistant session cleanly.',
    aliases: ['exit', 'quit', 'close session', 'leave chat'],
    paramsSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    permissionPolicy: 'user_input_only',
    validate: emptyObjValidator,
  },
] as const;

const APP_CONTROL_BY_ID = new Map<AppControlId, AppControlDef>(
  APP_CONTROLS.map((c) => [c.id, c])
);
const APP_CONTROL_BY_SLASH = new Map<string, AppControlDef>(
  APP_CONTROLS.map((c) => [c.slashCommand.toLowerCase(), c])
);

export function getAppControlById(id: string): AppControlDef | undefined {
  return APP_CONTROL_BY_ID.get(id as AppControlId);
}

export function getAppControlBySlash(slashCmd: string): AppControlDef | undefined {
  const norm = String(slashCmd || '').trim().toLowerCase();
  if (norm === '/quit') return APP_CONTROL_BY_ID.get('exit');
  if (norm === '/?') return APP_CONTROL_BY_ID.get('help');
  return APP_CONTROL_BY_SLASH.get(norm);
}

/**
 * Compact single-line summary injected into Stage 1 & Stage 2 system prompts
 * straight from APP_CONTROLS (~35-50 tokens).
 */
export function buildCompactAppControlsSummary(): string {
  return APP_CONTROLS.map((c) =>
    c.id === 'mode' ? 'mode(ask|smart|turbo)' : c.id
  ).join(', ');
}

/**
 * Returns the slash equivalent for confirmation cards and session logs.
 */
export function formatAppControlSlashCommand(
  id: AppControlId,
  params: Record<string, unknown> = {}
): string {
  if (id === 'mode' && typeof params.mode === 'string' && params.mode) {
    return `/mode ${params.mode}`;
  }
  if (id === 'theme' && typeof params.theme === 'string' && params.theme) {
    return `/theme ${params.theme}`;
  }
  if (id === 'model' && typeof params.model === 'string' && params.model) {
    return `/model ${params.model}`;
  }
  return `/${id}`;
}

/**
 * Dynamic permission check used by the agent loop to decide whether a control call
 * must show a 1-click user confirmation card.
 *
 * Security rule:
 * - An untrusted LLM tool call (`llm_auto`) can NEVER silently escalate permission mode
 *   (e.g. `ask -> turbo`, `ask -> smart`, `smart -> turbo`), wipe prompt history, exit, or
 *   redirect to manual mode.
 * - Downgrading mode (`turbo -> smart`, `turbo -> ask`, `smart -> ask`) and inspecting mode
 *   are always `auto_safe`.
 * - Direct typed `/clear-history` runs immediately; natural-language `"clear history"`
 *   always asks for confirmation first.
 */
export function requiresAppControlConfirmation(
  controlId: AppControlId,
  params: Record<string, unknown>,
  currentMode: ExecutionMode,
  source: AppControlSource
): boolean {
  if (source === 'slash' || source === 'llm_confirmed') return false;

  if (controlId === 'clear-history') {
    return true;
  }

  if (controlId === 'mode') {
    const rawTarget = typeof params.mode === 'string' ? params.mode.trim().toLowerCase() : '';
    if (!rawTarget || !isValidExecutionModeArg(rawTarget)) {
      return false; // inspect or open picker is safe
    }
    if (!isModeChangeEscalation(currentMode, rawTarget)) {
      return false; // same mode or downgrade is auto_safe
    }
    // Direct user keyboard input can switch straight to smart/turbo (0 tok · local);
    // LLM tool calls MUST show a 1-click confirmation card.
    return source === 'llm_auto';
  }

  const def = getAppControlById(controlId);
  if (!def) return true;
  if (def.permissionPolicy === 'auto_safe') return false;
  return source === 'llm_auto';
}

/**
 * Matches a fuzzy or short model alias (e.g. "flash lite", "helium", "gemma", "2.5 flash")
 * against discovered Gemini/Gemma text model IDs/displayNames.
 */
export function resolveFuzzyModelAlias(
  query: string,
  models: ReadonlyArray<{ id: string; displayName?: string }>
): string | null {
  const clean = String(query || '').trim().toLowerCase();
  if (!clean || models.length === 0) return null;

  // 1. Exact ID or displayName match
  const exact = models.find(
    (m) =>
      m.id.toLowerCase() === clean ||
      (m.displayName && m.displayName.toLowerCase() === clean)
  );
  if (exact) return exact.id;

  // 2. Substring match on normalized ID/displayName (hyphens/spaces normalized)
  const normQuery = clean.replace(/[-_\s]+/g, ' ').trim();
  const tokens = normQuery.split(' ').filter(Boolean);
  const scored = models
    .map((m) => {
      const hay = `${m.id} ${m.displayName || ''}`.toLowerCase().replace(/[-_\s]+/g, ' ');
      if (!tokens.every((tok) => hay.includes(tok))) return null;
      let score = 0;
      if (m.id.toLowerCase().includes(normQuery.replace(/\s+/g, '-'))) score += 50;
      if (hay.includes(normQuery)) score += 30;
      if (m.id.toLowerCase().startsWith(normQuery.replace(/\s+/g, '-'))) score += 20;
      // Prefer stable non-preview flash-lite/flash when ambiguous
      if (!/preview|exp/i.test(m.id)) score += 10;
      const verMatch = m.id.match(/(\d+(?:\.\d+)?)/);
      if (verMatch) score += Number(verMatch[1]);
      return { id: m.id, score };
    })
    .filter((item): item is { id: string; score: number } => item !== null)
    .sort((a, b) => b.score - a.score);

  return scored.length > 0 ? scored[0].id : null;
}

const ANTI_HIJACK_DOMAIN_RE =
  /\b(?:download|backup|mirror|relay|forward|send|reply|broadcast|export|catalog|pdf|rebrand|watch|schedule|note|join|leave|mute|unmute|archive|upload|videos?|files?|photos?|media|channels?|groups?|dms?|messages?|msgs?|inbox|rahul|john|alice|bob|friend|contact|course|lectures?|saying|tell\s+\w+)\b/i;

const POLITE_PREFIX_RE = /^(?:(?:please|pls|hey|ok(?:ay)?|can\s+you|could\s+you|would\s+you|i\s+want\s+to|let'?s)\s+)+/i;
const ACTION_VERB_OPT = '(?:(?:switch|change|set|go|turn|enable|activate|use|put\\s+me)\\s+(?:to\\s+|on\\s+|into\\s+)?)?';

/**
 * Strict, zero-token intent matcher over RAW user keyboard input ONLY.
 * Never feed Telegram messages, captions, or tool outputs into this function.
 */
export function matchDirectAppControlIntent(rawUserText: string): AppControlMatch | null {
  const original = String(rawUserText || '').trim();
  if (!original || original.length > 72) return null;
  if (original.startsWith('/')) return null;

  const stripped = original
    .toLowerCase()
    .replace(/[!.?]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped) return null;

  const text = stripped.replace(POLITE_PREFIX_RE, '').trim();
  if (!text) return null;

  // Hard anti-hijack guard: if message mentions external Telegram tasks/entities/people,
  // do NOT treat it as a local app control (allow normal AI routing).
  if (ANTI_HIJACK_DOMAIN_RE.test(text)) {
    // Allow explicit "compact chat" / "clear chat" / "leave chat" / "clear prompt history" / "copy last command"
    const explicitSafePhrase =
      /^(?:compact\s+chat|clear\s+chat|reset\s+chat|leave\s+chat|clear\s+(?:saved\s+)?prompt\s+history|wipe\s+(?:saved\s+)?prompt\s+history|delete\s+(?:saved\s+)?prompt\s+history|copy\s+(?:the\s+)?last\s+command|copy\s+command|copy\s+(?:the\s+)?last\s+reply|show\s+commands|list\s+commands|slash\s+commands|browse\s+commands)$/i.test(
        text
      );
    if (!explicitSafePhrase) return null;
  }

  // 1. Permission mode inspection ("what mode am i in?", "current mode", "check mode")
  if (
    /^(?:what(?:'s|\s+is)?\s+(?:my\s+|the\s+)?(?:current\s+|active\s+)?(?:permission\s+)?mode|what\s+mode\s+am\s+i\s+(?:in|on|using)|(?:show|check|get)\s+(?:my\s+|the\s+)?(?:current\s+|active\s+)?(?:permission\s+)?mode|(?:current|active)\s+(?:permission\s+)?mode)$/.test(
      text
    )
  ) {
    return {
      id: 'mode',
      params: {},
      summary: 'Checking current permission mode',
      requiresConfirmation: false,
    };
  }

  // 2. Permission mode switches — revert/disable turbo first so "turn off turbo" -> ask
  if (
    /^(?:turn\s+off|disable|exit|stop|leave|quit)\s+(?:the\s+)?turbo(?:\s+mode)?$/.test(text) ||
    new RegExp(`^${ACTION_VERB_OPT}(?:the\\s+)?ask(?:\\s+mode)?$`).test(text) ||
    new RegExp(`^${ACTION_VERB_OPT}(?:the\\s+)?safe\\s+mode$`).test(text) ||
    /^ask\s+before\s+running$/.test(text)
  ) {
    return {
      id: 'mode',
      params: { mode: 'ask' },
      summary: 'Switching permission mode to Ask',
      requiresConfirmation: false,
    };
  }

  if (
    /^(?:switch|change|set|go|turn|enable|activate|use|put\s+me)\s+(?:to\s+|on\s+|into\s+)?(?:the\s+)?turbo(?:\s+mode)?$/.test(
      text
    ) ||
    /^turbo\s+mode(?:\s+on)?$/.test(text)
  ) {
    return {
      id: 'mode',
      params: { mode: 'turbo' },
      summary: 'Switching permission mode to Turbo',
      requiresConfirmation: false,
    };
  }

  if (
    /^(?:switch|change|set|go|turn|enable|activate|use|put\s+me)\s+(?:to\s+|on\s+|into\s+)?(?:the\s+)?smart(?:\s+mode)?$/.test(
      text
    ) ||
    /^smart\s+mode(?:\s+on)?$/.test(text)
  ) {
    return {
      id: 'mode',
      params: { mode: 'smart' },
      summary: 'Switching permission mode to Smart',
      requiresConfirmation: false,
    };
  }

  // 3. Auto model selection ("switch to auto model", "enable auto mode", "use auto")
  if (
    /^(?:(?:switch|change|set|go|turn|enable|activate|use)\s+(?:back\s+)?(?:to\s+|on\s+|into\s+)?(?:the\s+)?auto(?:\s+(?:mode|model|select))?|auto\s+(?:mode|model|select)(?:\s+on)?)$/.test(
      text
    )
  ) {
    return {
      id: 'auto',
      params: {},
      summary: 'Switching model selection to Auto',
      requiresConfirmation: false,
    };
  }

  // 4. Model switching ("switch model to <name>", "change model", "use flash lite")
  const explicitModelMatch = text.match(
    /^(?:switch|change|set)\s+(?:the\s+|my\s+)?model\s+(?:to\s+)?(.+)$/
  );
  if (explicitModelMatch) {
    const query = explicitModelMatch[1].trim();
    if (query && !/\bauto\b/.test(query)) {
      return {
        id: 'model',
        params: { model: query },
        summary: `Switching model to "${query}"`,
        requiresConfirmation: false,
      };
    }
    if (query === 'auto') {
      return {
        id: 'auto',
        params: {},
        summary: 'Switching model selection to Auto',
        requiresConfirmation: false,
      };
    }
  }

  const useModelMatch = text.match(
    /^(?:use|switch\s+to|change\s+to)\s+(?:the\s+)?(?:model\s+)?((?:gemini|gemma)[a-z0-9.\-\s]*|flash[\s-]?lite(?:\s+\d+(?:\.\d+)?)?|helium|hydrogen|argon|carbon|neon)$/
  );
  if (useModelMatch) {
    const query = useModelMatch[1].trim();
    return {
      id: 'model',
      params: { model: query },
      summary: `Switching model to "${query}"`,
      requiresConfirmation: false,
    };
  }

  if (/^(?:change|switch|pick|select|choose)\s+(?:the\s+|my\s+)?model$/.test(text)) {
    return {
      id: 'model',
      params: {},
      summary: 'Opening model picker',
      requiresConfirmation: false,
    };
  }

  // 5. Theme switching / listing
  const themeSetMatch = text.match(
    /^(?:switch|change|set|use)\s+(?:the\s+|my\s+)?theme\s+(?:to\s+)?(auto|dark|light|high[\s-]?contrast|default|system)$/
  );
  if (themeSetMatch) {
    const norm = normalizeChatThemeOption(themeSetMatch[1]);
    if (norm) {
      return {
        id: 'theme',
        params: { theme: norm },
        summary: `Switching theme to ${norm}`,
        requiresConfirmation: false,
      };
    }
  }
  const directThemeMatch = text.match(
    /^(?:use\s+|switch\s+to\s+|set\s+)?(dark|light|high[\s-]?contrast)\s+(?:theme|mode)$/
  );
  if (directThemeMatch) {
    const norm = normalizeChatThemeOption(directThemeMatch[1]);
    if (norm) {
      return {
        id: 'theme',
        params: { theme: norm },
        summary: `Switching theme to ${norm}`,
        requiresConfirmation: false,
      };
    }
  }
  if (/^(?:list|show|view|see)\s+(?:the\s+)?themes?$/.test(text)) {
    return {
      id: 'theme',
      params: { list: true },
      summary: 'Listing available themes',
      requiresConfirmation: false,
    };
  }
  if (/^(?:change|switch|cycle|toggle)\s+(?:the\s+)?theme$/.test(text)) {
    return {
      id: 'theme',
      params: {},
      summary: 'Switching terminal color theme',
      requiresConfirmation: false,
    };
  }

  // 6. Status
  if (/^(?:(?:show|check|view|get|display)\s+)?(?:(?:runtime|current|live|system|session)\s+)?status$/.test(text)) {
    return {
      id: 'status',
      params: {},
      summary: 'Showing live runtime status',
      requiresConfirmation: false,
    };
  }

  // 6b. Tokens telemetry breakdown
  if (
    /^(?:(?:what(?:'s|\s+is)\s+|show\s+|check\s+|view\s+|get\s+|display\s+)?(?:(?:my|the|last|turn|session|today'?s?|total|current|gemini|api|llm)\s+)*tokens?(?:\s+(?:usage|used|burned|spent|breakdown|stats?|count|report|today|so\s+far))*$|^how\s+many\s+(?:(?:gemini|api|llm|total)\s+)*tokens?(?:\s+(?:(?:did|have)\s+(?:i|we|that)\s+(?:use|used|burn|burned|spend|spent)|used|burned|left|today|so\s+far|talking\s+to\s+you|lol|bro|bruh|please))*$)/.test(
      text
    )
  ) {
    return {
      id: 'tokens',
      params: {},
      summary: 'Showing token usage breakdown',
      requiresConfirmation: false,
    };
  }

  // 6c. RAM-only SessionMemory inspection
  if (
    /^(?:(?:show|check|view|get|display|inspect)\s+)?(?:(?:my|the|current|this)\s+)?(?:session\s+)?memory(?:\s+(?:status|stats?|ledger|summary|report))?$|^what(?:'s|\s+is)\s+in\s+(?:my\s+|the\s+|your\s+)?(?:session\s+)?memory$/.test(
      text
    )
  ) {
    return {
      id: 'memory',
      params: {},
      summary: 'Inspecting RAM-only SessionMemory',
      requiresConfirmation: false,
    };
  }

  // 7. Shortcuts / Help
  if (
    /^(?:(?:show|view|open|list)\s+(?:me\s+)?(?:the\s+)?)?(?:keyboard\s+)?shortcuts?(?:\s+guide)?$|^(?:show|list)\s+(?:the\s+)?(?:slash\s+)?commands$/.test(
      text
    )
  ) {
    return {
      id: 'help',
      params: {},
      summary: 'Showing keyboard shortcuts & commands',
      requiresConfirmation: false,
    };
  }

  // 8. Copy
  if (/^copy\s+(?:the\s+)?last\s+reply$|^copy\s+reply$/.test(text)) {
    return {
      id: 'copy',
      params: { target: 'reply' },
      summary: 'Copying last assistant reply',
      requiresConfirmation: false,
    };
  }
  if (/^copy\s+(?:the\s+)?(?:last\s+)?command$|^copy\s+that$/.test(text)) {
    return {
      id: 'copy',
      params: { target: 'auto' },
      summary: 'Copying last output/command to clipboard',
      requiresConfirmation: false,
    };
  }

  // 9. Compact
  if (
    /^(?:compact\s+(?:chat|memory|context|mode|density|layout)|toggle\s+compact(?:\s+mode|\s+density)?|trim\s+(?:the\s+)?context)$/.test(
      text
    )
  ) {
    return {
      id: 'compact',
      params: {},
      summary: 'Toggling compact mode / compacting context',
      requiresConfirmation: false,
    };
  }

  // 10. Clear screen / Clear chat / Reset session
  if (/^(?:clear\s+(?:the\s+)?screen|cls)$/.test(text)) {
    return {
      id: 'clear',
      params: { clearScreen: true },
      summary: 'Clearing screen and redrawing header',
      requiresConfirmation: false,
    };
  }
  if (/^(?:clear\s+(?:the\s+)?(?:chat|memory|context|session)|reset\s+(?:the\s+)?chat|new\s+session|start\s+fresh)$/.test(text)) {
    return {
      id: 'clear',
      params: {},
      summary: 'Resetting session memory',
      requiresConfirmation: false,
    };
  }

  // 11. Clear prompt history (ALWAYS requires confirmation unless invoked via /clear-history)
  if (/^(?:clear|wipe|delete|reset)\s+(?:all\s+|my\s+|the\s+|saved\s+)?(?:prompt\s+)?history$/.test(text)) {
    return {
      id: 'clear-history',
      params: {},
      summary: 'Wiping saved prompt history',
      requiresConfirmation: true,
    };
  }

  // 12. Manual command menu
  if (
    /^(?:open|switch\s+to|go\s+to|launch|show)\s+(?:the\s+)?manual(?:\s+(?:mode|menu|launcher))?$|^manual\s+(?:mode|menu)$|^browse\s+commands$/.test(
      text
    )
  ) {
    return {
      id: 'manual',
      params: {},
      summary: 'Opening Manual command menu',
      requiresConfirmation: false,
    };
  }

  // 13. Exit / Quit
  if (/^(?:exit|quit|close\s+(?:the\s+)?session|leave\s+(?:the\s+)?chat)$/.test(text)) {
    return {
      id: 'exit',
      params: {},
      summary: 'Closing AI Assistant session',
      requiresConfirmation: false,
    };
  }

  return null;
}
