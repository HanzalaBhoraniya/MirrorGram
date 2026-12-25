import { redactText } from '../../server/paths.ts';
import type { ActionDomain } from './action_registry.ts';
import { resolveAiConfig } from './ai_client.ts';
import { db } from './db.ts';
import { CliExitError } from './output.ts';

export type PrerequisiteKey =
  | 'telegram_account'
  | 'saved_channel'
  | 'dest_channel'
  | 'contact_group'
  | 'gemini_key'
  | 'backup_cursor'
  | 'ai_index';

export interface PrerequisiteRemediationSpec {
  key: PrerequisiteKey;
  shortLabel: string;
  remediationCommand: string;
  argv: string[];
  missingReason: string;
  promptQuestion: (actionLabel: string) => string;
  connectedLabel: string;
}

export const DEFAULT_REMEDIATION: Readonly<Record<PrerequisiteKey, PrerequisiteRemediationSpec>> = {
  telegram_account: {
    key: 'telegram_account',
    shortLabel: 'Add Telegram account',
    remediationCommand: 'mirrorgram auth login',
    argv: ['auth', 'login'],
    missingReason: 'No active Telegram accounts found. Run `mirrorgram auth login` first.',
    promptQuestion: (actionLabel) =>
      `It looks like you don't have any Telegram account logged in yet. Would you like to add an account before we ${actionLabel}?`,
    connectedLabel: 'Telegram account connected',
  },
  saved_channel: {
    key: 'saved_channel',
    shortLabel: 'Import saved channels',
    remediationCommand: 'mirrorgram channel import',
    argv: ['channel', 'import'],
    missingReason: 'No channels saved yet. Run `mirrorgram channel import` first.',
    promptQuestion: (actionLabel) =>
      `You don't have any saved channels yet. Would you like to import channels before we ${actionLabel}?`,
    connectedLabel: 'Channels imported',
  },
  dest_channel: {
    key: 'dest_channel',
    shortLabel: 'Create backup destination channel',
    remediationCommand: 'mirrorgram channel create',
    argv: ['channel', 'create'],
    missingReason: 'No destination channel saved yet. Run `mirrorgram channel create` first.',
    promptQuestion: (actionLabel) =>
      `You don't have a destination backup channel configured yet. Would you like to create one before we ${actionLabel}?`,
    connectedLabel: 'Destination channel ready',
  },
  contact_group: {
    key: 'contact_group',
    shortLabel: 'Create a contact group',
    remediationCommand: 'mirrorgram group create',
    argv: ['group', 'create'],
    missingReason: 'No contact groups saved yet. Run `mirrorgram group create <name>` first.',
    promptQuestion: (actionLabel) =>
      `You don't have any contact groups saved yet. Would you like to create one before we ${actionLabel}?`,
    connectedLabel: 'Contact group ready',
  },
  gemini_key: {
    key: 'gemini_key',
    shortLabel: 'Connect Gemini API key',
    remediationCommand: 'mirrorgram ai setup',
    argv: ['ai', 'setup'],
    missingReason: 'No Gemini API key is configured yet. Run `mirrorgram ai setup` first.',
    promptQuestion: (actionLabel) =>
      `No Gemini API key is configured yet. Would you like to connect Gemini before we ${actionLabel}?`,
    connectedLabel: 'Gemini API connected',
  },
  backup_cursor: {
    key: 'backup_cursor',
    shortLabel: 'Run initial backup',
    remediationCommand: 'mirrorgram backup run',
    argv: ['backup', 'run'],
    missingReason: 'No backup channel pairs found in tele_manager.db. Run `mirrorgram backup run` first.',
    promptQuestion: (actionLabel) =>
      `You don't have any backup channel pairs yet. Would you like to run an initial backup before we ${actionLabel}?`,
    connectedLabel: 'Backup pair ready',
  },
  ai_index: {
    key: 'ai_index',
    shortLabel: 'Index a channel archive',
    remediationCommand: 'mirrorgram ai index',
    argv: ['ai', 'index'],
    missingReason:
      'No indexed messages or transcripts found yet. Run `mirrorgram ai index -s <channel>` or `mirrorgram ai transcribe -s <channel>` first.',
    promptQuestion: (actionLabel) =>
      `Your local AI archive is empty. Would you like to index a channel before we ${actionLabel}?`,
    connectedLabel: 'Archive indexed',
  },
};

/**
 * Typed error raised whenever a command or AI action requires local setup first
 * (Telegram account, saved channel, contact group, Gemini key, backup pair, or AI index).
 * Extends CliExitError so non-interactive CLI mode still exits cleanly with code 1.
 */
export class MissingPrerequisiteError extends CliExitError {
  public readonly key: PrerequisiteKey;
  public readonly remediationCommand: string;
  public readonly actionLabel: string;
  public readonly argv: string[];

  constructor(
    key: PrerequisiteKey,
    options: {
      message?: string;
      remediationCommand?: string;
      actionLabel?: string;
      argv?: string[];
      exitCode?: number;
    } = {}
  ) {
    const spec = DEFAULT_REMEDIATION[key];
    super(options.message ?? spec.missingReason, options.exitCode ?? 1);
    this.name = 'MissingPrerequisiteError';
    this.key = key;
    this.remediationCommand = options.remediationCommand ?? spec.remediationCommand;
    this.actionLabel = options.actionLabel ?? 'continue';
    this.argv = options.argv ? [...options.argv] : [...spec.argv];
  }
}

export interface LocalPrerequisiteState {
  activeAccounts: number;
  savedChannels: number;
  sourceChannels: number;
  destChannels: number;
  contactGroups: number;
  backupPairs: number;
  geminiConfigured: boolean;
  aiArchiveItems: number;
}

/**
 * Reads local SQLite prerequisite counts synchronously (0 network calls, 0 AI tokens).
 */
export function readLocalPrerequisiteState(): LocalPrerequisiteState {
  let activeAccounts = 0;
  let savedChannels = 0;
  let sourceChannels = 0;
  let destChannels = 0;
  let contactGroups = 0;
  let backupPairs = 0;
  let geminiConfigured = false;
  let aiArchiveItems = 0;

  try {
    activeAccounts = db
      .listAccountsRaw()
      .filter(
        (a) =>
          !a.decryption_error &&
          a.account_status !== 'logged_out' &&
          Boolean(a.session_string && a.session_string.trim())
      ).length;
  } catch {
    activeAccounts = 0;
  }

  try {
    const channels = db.listChannelsRaw();
    savedChannels = channels.length;
    sourceChannels = channels.filter((c) => c.channel_type === 'source').length;
    destChannels = channels.filter((c) => c.channel_type === 'destination').length;
  } catch {
    savedChannels = 0;
  }

  try {
    contactGroups = db.listContactGroups().length;
  } catch {
    contactGroups = 0;
  }

  try {
    backupPairs = db.listBackupPairsDTO().length;
  } catch {
    backupPairs = 0;
  }

  try {
    geminiConfigured = resolveAiConfig().configured;
  } catch {
    geminiConfigured = false;
  }

  try {
    const stats = db.getAiArchiveStats();
    aiArchiveItems = (stats.indexed_messages || 0) + (stats.transcripts || 0);
  } catch {
    aiArchiveItems = 0;
  }

  return {
    activeAccounts,
    savedChannels,
    sourceChannels,
    destChannels,
    contactGroups,
    backupPairs,
    geminiConfigured,
    aiArchiveItems,
  };
}

export interface PrerequisitePromptPayload {
  title: string;
  options: [string, string, string];
  remediationCommand: string;
  argv: string[];
  actionLabel: string;
  key: PrerequisiteKey;
}

export function buildPrerequisitePrompt(err: MissingPrerequisiteError): PrerequisitePromptPayload {
  const spec = DEFAULT_REMEDIATION[err.key];
  const actionLabel = err.actionLabel && err.actionLabel.trim() ? err.actionLabel.trim() : 'continue';
  return {
    title: spec.promptQuestion(actionLabel),
    options: [
      `Yes, ${spec.shortLabel} (${err.remediationCommand})`,
      'Copy CLI command',
      'No, cancel',
    ],
    remediationCommand: err.remediationCommand,
    argv: [...err.argv],
    actionLabel,
    key: err.key,
  };
}

const LEGACY_PREREQ_PATTERNS: Array<{ key: PrerequisiteKey; re: RegExp }> = [
  {
    key: 'telegram_account',
    re: /no active telegram accounts? (?:found|available)|no telegram accounts? connected/i,
  },
  {
    key: 'gemini_key',
    re: /no gemini api key (?:is configured|configured|provided)/i,
  },
  {
    key: 'backup_cursor',
    re: /no backup channel pairs found/i,
  },
  {
    key: 'ai_index',
    re: /no indexed messages or transcripts found/i,
  },
  {
    key: 'contact_group',
    re: /no contact groups? (?:saved|exist)/i,
  },
  {
    key: 'saved_channel',
    re: /no channels? saved yet/i,
  },
  {
    key: 'dest_channel',
    re: /no destination channels? saved/i,
  },
];

/**
 * Recognizes a typed MissingPrerequisiteError OR maps legacy raw prerequisite error
 * messages into a typed MissingPrerequisiteError so nothing slips past the chat boundary.
 */
export function isMissingPrerequisiteError(
  err: unknown,
  fallbackActionLabel = 'continue'
): MissingPrerequisiteError | null {
  if (err instanceof MissingPrerequisiteError) return err;
  const rawMessage =
    err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const clean = redactText(rawMessage).trim();
  if (!clean) return null;

  for (const entry of LEGACY_PREREQ_PATTERNS) {
    if (entry.re.test(clean)) {
      return new MissingPrerequisiteError(entry.key, {
        message: clean,
        actionLabel: fallbackActionLabel,
      });
    }
  }
  return null;
}

const LOCAL_ONLY_TOOLS = new Set<string>([
  'channel.list',
  'account.list',
  'fs.inspect_folder',
  'audit.logs',
  'audit.db_verify',
  'update.check',
  'update.apply',
  'rebrand.preview',
  'ai.status',
  'group.list',
]);

const TELEGRAM_ACCOUNT_DOMAINS = new Set<ActionDomain>([
  'channel',
  'chat',
  'msg',
  'backup',
  'download',
  'catalog',
  'export',
  'watch',
  'inbox',
  'launch',
  'clean',
  'broadcast',
  'away',
  'schedule',
  'note',
]);

const ACTION_LABELS_BY_DOMAIN: Partial<Record<ActionDomain, string>> = {
  channel: 'manage or add a channel',
  chat: 'access Telegram chats',
  msg: 'read or send Telegram messages',
  backup: 'run a Telegram backup',
  download: 'download from Telegram',
  catalog: 'build a channel catalog',
  export: 'export a Telegram chat',
  watch: 'watch a channel live',
  inbox: 'check your Telegram inbox',
  launch: 'check Telegram group rules',
  clean: 'clean Telegram messages',
  broadcast: 'run a broadcast campaign',
  away: 'start the away auto-responder',
  schedule: 'manage scheduled messages',
  note: 'save a note to Saved Messages',
  group: 'manage contact groups',
  ai: 'run Gemini AI tools',
};

function deriveActionLabel(target: {
  domains?: readonly ActionDomain[];
  tool?: string;
  userRequest?: string;
}): string {
  const req = String(target.userRequest || '').trim();
  if (req && /\b(add|import|create)\b.*\bchannel\b/i.test(req)) {
    return 'add a channel';
  }
  if (target.tool === 'channel.repair') return 'repair that channel';
  if (target.tool === 'backup.sync') return 'sync backup pairs';
  if (target.tool === 'broadcast.run') return 'run a broadcast campaign';
  if (target.tool === 'ai.ask') return 'search your AI archive';
  if (target.tool === 'ai.digest') return 'generate an AI digest';
  if (target.tool === 'ai.index') return 'index a channel archive';
  if (target.tool === 'ai.transcribe') return 'transcribe voice messages';
  if (target.domains && target.domains.length > 0) {
    const label = ACTION_LABELS_BY_DOMAIN[target.domains[0]];
    if (label) return label;
  }
  if (target.tool) {
    return `run ${target.tool}`;
  }
  return 'continue';
}

function isOfflineReadRequest(userRequest: string | undefined, tool?: string): boolean {
  if (tool && LOCAL_ONLY_TOOLS.has(tool)) return true;
  if (!userRequest) return false;
  const clean = userRequest.trim().toLowerCase();
  if (
    /^(?:list|show|view|display)\s+(?:my\s+|saved\s+|all\s+)?channels?\b/i.test(clean) &&
    !/\b(add|import|create|join|repair|permission)/i.test(clean)
  ) {
    return true;
  }
  if (/\b(?:list|show)\s+(?:my\s+|saved\s+)?(?:accounts?|groups?)\b/i.test(clean)) {
    return true;
  }
  return false;
}

function isCliSelfUpdatePrompt(userRequest: string | undefined): boolean {
  if (!userRequest) return false;
  return (
    /\b(?:update|upgrade|newer\s+version|latest\s+version)\b/i.test(userRequest) &&
    /\b(?:mirrorgram|cli|app|binary)\b/i.test(userRequest)
  );
}

/**
 * Checks local prerequisites for a selected Stage-1 domain set, Stage-2 tool name,
 * or raw user request BEFORE asking parameter questions or calling Telegram APIs.
 * Returns null when all prerequisites are satisfied (or none are required).
 */
export function checkPrerequisitesForDomainOrAction(
  target: {
    domains?: readonly ActionDomain[];
    tool?: string;
    userRequest?: string;
  },
  stateOverride?: LocalPrerequisiteState
): MissingPrerequisiteError | null {
  const tool = target.tool?.trim();
  const domains = target.domains ?? [];
  const actionLabel = deriveActionLabel(target);

  if (tool && LOCAL_ONLY_TOOLS.has(tool)) {
    return null;
  }
  if (!tool && isOfflineReadRequest(target.userRequest, tool)) {
    return null;
  }
  if (isCliSelfUpdatePrompt(target.userRequest)) {
    return null;
  }

  const state = stateOverride ?? readLocalPrerequisiteState();

  const needsTelegramAccount =
    (tool ? !LOCAL_ONLY_TOOLS.has(tool) && !tool.startsWith('ai.') : false) ||
    domains.some((d) => TELEGRAM_ACCOUNT_DOMAINS.has(d));

  if (needsTelegramAccount && state.activeAccounts === 0) {
    return new MissingPrerequisiteError('telegram_account', { actionLabel });
  }

  if (tool === 'backup.sync' && state.backupPairs === 0) {
    return new MissingPrerequisiteError('backup_cursor', { actionLabel });
  }

  if ((tool === 'broadcast.run' || domains.includes('broadcast')) && state.contactGroups === 0) {
    return new MissingPrerequisiteError('contact_group', { actionLabel });
  }

  if (tool === 'ai.ask') {
    if (state.aiArchiveItems === 0) {
      return new MissingPrerequisiteError('ai_index', { actionLabel });
    }
    if (!state.geminiConfigured) {
      return new MissingPrerequisiteError('gemini_key', { actionLabel });
    }
  }

  if (tool === 'ai.digest' || tool === 'ai.transcribe') {
    if (!state.geminiConfigured) {
      return new MissingPrerequisiteError('gemini_key', { actionLabel });
    }
  }

  if (
    (tool === 'channel.permissions' || tool === 'channel.repair') &&
    state.savedChannels === 0
  ) {
    return new MissingPrerequisiteError('saved_channel', { actionLabel });
  }

  return null;
}

/**
 * Checks whether an informational/meta question should NOT be blocked by missing prerequisites.
 */
export function isQuestionAboutFeatureOrUsage(userRequest: string): boolean {
  const clean = String(userRequest || '').trim();
  return /^(?:how\s+(?:do\s+i|to|does)|what\s+(?:is|are|can|does)|explain|why\s+|when\s+should|compare\b)/i.test(
    clean
  );
}

const LOCAL_MISSING_ACCOUNT_PATTERNS: Array<{
  domain: ActionDomain;
  actionLabel: string;
  re: RegExp;
}> = [
  {
    domain: 'channel',
    actionLabel: 'add a channel',
    re: /\b(?:add|import|create|register|connect|link|setup|set\s+up)\b.*\bchannels?\b/i,
  },
  {
    domain: 'inbox',
    actionLabel: 'check your Telegram inbox',
    re: /\b(?:check|read|show|list|view|get)\b.*\b(?:unread|incoming\s+messages?|dms?|messages?\s+i\s+(?:got|received))\b/i,
  },
  {
    domain: 'backup',
    actionLabel: 'run a Telegram backup',
    re: /\b(?:run|start|do|make|create|perform)\b.*\bbackup\b|^backup(?:\s+now|\s+channels?)?$/i,
  },
  {
    domain: 'download',
    actionLabel: 'download from Telegram',
    re: /\b(?:download|fetch|grab|save)\b.*\b(?:videos?|media|pdfs?|files?|messages?|from\s+@|#\d+)\b/i,
  },
  {
    domain: 'export',
    actionLabel: 'export a Telegram chat',
    re: /\b(?:export|dump)\b.*\b(?:channel|chat|history|messages?|members?)\b/i,
  },
  {
    domain: 'broadcast',
    actionLabel: 'run a broadcast campaign',
    re: /\b(?:send|run|start)\b.*\bbroadcast\b/i,
  },
  {
    domain: 'schedule',
    actionLabel: 'manage scheduled messages',
    re: /\bschedule\b.*\b(?:message|post|send)\b/i,
  },
];

/**
 * Matches obvious action intents locally without hitting the DB or Gemini.
 */
export function matchLocalActionIntent(
  userRequest: string
): { domain: ActionDomain; actionLabel: string } | null {
  const clean = String(userRequest || '').trim();
  if (!clean || isQuestionAboutFeatureOrUsage(clean) || isCliSelfUpdatePrompt(clean)) {
    return null;
  }
  if (/^(?:what|who|why|when|where|can\s+you\s+explain|tell\s+me\s+about)\b/i.test(clean)) {
    return null;
  }
  for (const entry of LOCAL_MISSING_ACCOUNT_PATTERNS) {
    if (entry.re.test(clean)) {
      return { domain: entry.domain, actionLabel: entry.actionLabel };
    }
  }
  return null;
}

/**
 * 0-token local fast-path for obvious action requests when 0 Telegram accounts are logged in.
 * Immediately returns a typed MissingPrerequisiteError without burning Gemini tokens.
 */
export function detectLocalMissingAccountIntent(
  userRequest: string,
  stateOverride?: LocalPrerequisiteState
): { domain: ActionDomain; error: MissingPrerequisiteError } | null {
  const matched = matchLocalActionIntent(userRequest);
  if (!matched) return null;

  const state = stateOverride ?? readLocalPrerequisiteState();
  if (state.activeAccounts > 0) return null;

  return {
    domain: matched.domain,
    error: new MissingPrerequisiteError('telegram_account', {
      actionLabel: matched.actionLabel,
    }),
  };
}
