import * as p from '@clack/prompts';
import type { Command } from 'commander';
import readline from 'readline';
import type { TelegramClient } from 'telegram';
import { getActionByName } from '../../core/action_registry.ts';
import {
  classifyExecutionError,
  resolveStepReferences,
  runAgentErrorRecovery,
  runTwoStageAgentLoop,
  type CachedReadToolResult,
} from '../../core/agent_loop.ts';
import {
  DEFAULT_MAX_AGENT_TURNS_V2,
  type Stage2AskUserDecision,
  type Stage2ConfirmPlanDecision,
  type ValidatedPlanStep,
} from '../../core/agent_router.ts';
import {
  createSessionMemory,
  isSessionResetCommand,
  type SessionMemory,
} from '../../core/agent_session.ts';
import packageJson from '../../../package.json' with { type: 'json' };
import {
  callAiChat,
  classifyGeminiFailure,
  getCachedOrFetchTextModels,
  rankModelsForAuto,
  readCachedTextModels,
  recordModelFailure,
  resolveAiConfig,
  setActiveAutoModel,
  setAiModelMode,
  type AiFailoverEvent,
  type ResolvedAiConfig,
} from '../../core/ai_client.ts';
import { ChatUI, type ChatThemeMode } from '../../core/chat_ui.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
import {
  TURBO_MODE_NOTICE,
  UI_EXECUTION_MODE_SETTING_KEY,
  UI_TURBO_NOTICE_SETTING_KEY,
  cycleExecutionMode,
  formatExecutionModeLabel,
  isValidExecutionModeArg,
  normalizeExecutionMode,
  planNeedsDestructivePreview,
  shouldConfirmHandoff,
  type ExecutionMode,
} from '../../core/execution_mode.ts';
import {
  VALID_CHAT_THEMES,
  getAppControlBySlash,
  normalizeChatThemeOption,
  resolveFuzzyModelAlias,
  type AppControlDispatcher,
  type AppControlExecutionResult,
  type AppControlId,
} from '../../core/app_controls.ts';
import {
  formatPreflightCard,
  type DownloadPreflightResult,
} from '../../core/download_preflight.ts';
import {
  CliCancelledError,
  CliExitError,
  canPromptInteractively,
  createColorizer,
  emitJson,
  resolveGlobalOptions,
  writeLog,
  type Colorizer,
  type GlobalCliOptions,
} from '../../core/output.ts';
import {
  DEFAULT_REMEDIATION,
  MissingPrerequisiteError,
  buildPrerequisitePrompt,
  checkPrerequisitesForDomainOrAction,
  isMissingPrerequisiteError,
} from '../../core/prerequisites.ts';
import { clearActiveProgress, withSpinner } from '../../core/progress.ts';
import { redactText } from '../../../server/paths.ts';
import { forceDisconnectTelegramClient } from '../../../server/telegramClient.ts';
import { runChangeGeminiModel } from '../ai/model.ts';
import { runGeminiStatusCheck } from '../ai/status.ts';
import { runDownloadWithOptions } from '../download/run.ts';

let pendingManualRedirect = false;

export function consumeAgentManualRedirect(): boolean {
  const val = pendingManualRedirect;
  pendingManualRedirect = false;
  return val;
}

export type AiFailureRecoveryChoice =
  | 'retry'
  | 'switch_auto'
  | 'refresh_models'
  | 'switch_model'
  | 'manual'
  | 'exit';

export function buildAiFailureRecoveryOptions(
  options: { modelMode?: 'auto' | 'manual'; reason?: string } = {}
): Array<{
  value: AiFailureRecoveryChoice;
  label: string;
  hint: string;
}> {
  if (options.reason) {
    const classified = classifyExecutionError(options.reason);
    if (classified.kind !== 'ai_or_network') {
      return [
        { value: 'manual', label: 'Browse Commands (Manual)', hint: 'Open the manual command menu' },
        { value: 'exit', label: 'Cancel', hint: classified.nextStep },
      ];
    }
  }
  const opts: Array<{
    value: AiFailureRecoveryChoice;
    label: string;
    hint: string;
  }> = [
    { value: 'retry', label: 'Retry request', hint: 'Try sending the same request again' },
  ];
  if (options.modelMode !== 'auto') {
    opts.push({
      value: 'switch_auto',
      label: 'Switch to Auto mode',
      hint: 'Auto-select fastest healthy model + failover',
    });
  }
  opts.push(
    { value: 'refresh_models', label: 'Refresh model list', hint: 'Re-fetch available text models & reset cooldowns' },
    { value: 'switch_model', label: 'Manual mode (pick model)', hint: 'Pin a specific Gemini model' },
    { value: 'manual', label: 'Browse Commands (Manual)', hint: 'Open the manual command menu' },
    { value: 'exit', label: 'Exit Assistant', hint: 'Leave AI Assistant mode' }
  );
  return opts;
}

export interface AgentRequestOutcome {
  status:
    | 'ok'
    | 'error'
    | 'handoff'
    | 'cancelled'
    | 'aborted'
    | 'direct_reply'
    | 'local_tool'
    | 'needs_input'
    | 'needs_confirmation'
    | 'dry_run_plan'
    | 'missing_prerequisite'
    | 'max_turns';
  reason?: string;
  partialSummary?: string;
  toolCallsMade?: number;
  llmCallsMade?: number;
  tokensUsed?: number;
  retriedTokens?: number;
  missingPrerequisite?: MissingPrerequisiteError;
  exit?: boolean;
  manual?: boolean;
}

export function isCallLimitError(outcome: Pick<AgentRequestOutcome, 'status' | 'reason'>): boolean {
  if (outcome.status === 'max_turns') return true;
  const msg = String(outcome.reason || '');
  return /per-turn model call limit|per-turn token budget|stopped repeating .* identical arguments/i.test(msg);
}

export type ErrorRecoveryActionId =
  | 'partial'
  | 'scan_range'
  | 'relay_retry'
  | 'download_local'
  | 'cancel'
  | 'retry'
  | 'switch_auto'
  | 'change_model'
  | 'manual';

export function buildErrorRecoveryOptions(
  outcome: Pick<AgentRequestOutcome, 'status' | 'reason'>,
  options: { modelMode?: 'auto' | 'manual' } = {}
): {
  options: string[];
  ids: ErrorRecoveryActionId[];
} {
  if (isCallLimitError(outcome)) {
    return {
      options: [
        'Answer with what I found so far',
        'Run a broader scan (msg.scan_range)',
        'Cancel turn',
      ],
      ids: ['partial', 'scan_range', 'cancel'],
    };
  }

  const classified = classifyExecutionError(outcome.reason || '');
  if (classified.kind === 'telegram_restricted_forward') {
    return {
      options: [
        'Retry using download & re-upload relay',
        'Download locally instead',
        'Cancel',
      ],
      ids: ['relay_retry', 'download_local', 'cancel'],
    };
  }
  if (classified.kind === 'telegram_deterministic') {
    return {
      options: [
        'Open Manual menu',
        'Cancel',
      ],
      ids: ['manual', 'cancel'],
    };
  }

  const labels = ['Retry'];
  const ids: ErrorRecoveryActionId[] = ['retry'];
  if (options.modelMode !== 'auto') {
    labels.push('Switch to Auto mode');
    ids.push('switch_auto');
  }
  labels.push('Change model', 'Open Manual menu', 'Cancel turn');
  ids.push('change_model', 'manual', 'cancel');
  return { options: labels, ids };
}

/**
 * Interactive inline prerequisite remediation inside `chat_ui.ts`.
 * Stays inside the chat session, lets the user run `auth login` / `ai setup` / `channel import`,
 * re-checks prerequisites (chaining cleanly if another prerequisite is still missing), and offers
 * to resume the saved `pendingIntent` once satisfied.
 */
export async function handleChatPrerequisiteRemediation(params: {
  err: MissingPrerequisiteError;
  sessionMemory: SessionMemory;
  chatUi: Pick<ChatUI, 'askChoice' | 'copyText' | 'onStatus' | 'onError' | 'withSuspendedRawMode'>;
  runSubcommand: (argv: string[]) => Promise<void>;
  recheckPrerequisite?: (actionLabel: string, currentErr: MissingPrerequisiteError) => MissingPrerequisiteError | null;
  onConfigChanged?: () => void;
  executionMode?: ExecutionMode;
  dryRun?: boolean;
}): Promise<string | null> {
  const { sessionMemory, chatUi, runSubcommand, onConfigChanged } = params;
  const executionMode: ExecutionMode = params.executionMode ?? 'ask';
  const recheck =
    params.recheckPrerequisite ??
    ((actionLabel: string, currentErr: MissingPrerequisiteError) => {
      if (currentErr.key === 'telegram_account') {
        const res = checkPrerequisitesForDomainOrAction({
          domains: ['chat'],
          userRequest: actionLabel,
        });
        return res;
      }
      if (currentErr.key === 'gemini_key') {
        return checkPrerequisitesForDomainOrAction({
          tool: 'ai.digest',
          userRequest: actionLabel,
        });
      }
      if (currentErr.key === 'backup_cursor') {
        return checkPrerequisitesForDomainOrAction({
          tool: 'backup.sync',
          userRequest: actionLabel,
        });
      }
      if (currentErr.key === 'contact_group') {
        return checkPrerequisitesForDomainOrAction({
          tool: 'broadcast.run',
          userRequest: actionLabel,
        });
      }
      if (currentErr.key === 'saved_channel') {
        return checkPrerequisitesForDomainOrAction({
          tool: 'channel.repair',
          userRequest: actionLabel,
        });
      }
      if (currentErr.key === 'ai_index') {
        return checkPrerequisitesForDomainOrAction({
          tool: 'ai.ask',
          userRequest: actionLabel,
        });
      }
      return null;
    });

  let currentErr: MissingPrerequisiteError | null = params.err;
  const seenKeys = new Set<string>();

  while (currentErr) {
    if (seenKeys.has(currentErr.key)) {
      chatUi.onStatus(`Still missing prerequisite: ${currentErr.remediationCommand}`);
      sessionMemory.clearPendingIntent();
      return null;
    }
    seenKeys.add(currentErr.key);

    const prompt = buildPrerequisitePrompt(currentErr);
    const pending = sessionMemory.getPendingIntent();
    const actionLabel = pending?.actionLabel || prompt.actionLabel;

    const autoLaunchPrereq =
      !params.dryRun &&
      !shouldConfirmHandoff(executionMode, Boolean(params.dryRun)) &&
      (currentErr.key === 'telegram_account' || currentErr.key === 'gemini_key');

    if (autoLaunchPrereq) {
      chatUi.onStatus(
        executionMode === 'turbo'
          ? `⚡ Running: $ ${prompt.remediationCommand}`
          : `$ ${prompt.remediationCommand}`
      );
    } else {
      const picked = await chatUi.askChoice({
        title: prompt.title,
        options: [...prompt.options],
        allowCustom: false,
        defaultIndex: 0,
      });

      if (picked.type !== 'selected' || picked.index === 2) {
        sessionMemory.clearPendingIntent();
        return null;
      }

      if (picked.index === 1) {
        const cp = chatUi.copyText(prompt.remediationCommand);
        chatUi.onStatus(
          cp.ok
            ? `Copied command: ${prompt.remediationCommand}`
            : `Run locally: ${prompt.remediationCommand}`
        );
        return null;
      }
    }

    try {
      await chatUi.withSuspendedRawMode(() => runSubcommand(prompt.argv));
      if (currentErr.key === 'gemini_key') {
        onConfigChanged?.();
      }
    } catch (subErr) {
      if (subErr instanceof CliCancelledError) {
        chatUi.onStatus('Setup cancelled. Back to chat.');
        sessionMemory.clearPendingIntent();
        return null;
      }
      const nestedPrereq = isMissingPrerequisiteError(subErr, actionLabel);
      if (nestedPrereq && !seenKeys.has(nestedPrereq.key)) {
        currentErr = nestedPrereq;
        continue;
      }
      chatUi.onError(redactText(subErr instanceof Error ? subErr.message : String(subErr)));
      sessionMemory.clearPendingIntent();
      return null;
    }

    const nextPrereq = recheck(actionLabel, currentErr);
    if (nextPrereq) {
      currentErr = nextPrereq;
      continue;
    }

    const spec = DEFAULT_REMEDIATION[currentErr.key];
    const saved = sessionMemory.getPendingIntent();
    sessionMemory.clearPendingIntent();
    if (!saved?.request) {
      chatUi.onStatus(`${spec.connectedLabel}!`);
      return null;
    }

    const resumeChoice = await chatUi.askChoice({
      title: `${spec.connectedLabel}! Ready to continue to ${actionLabel}?`,
      options: ['Yes, continue', 'No, cancel'],
      allowCustom: false,
      defaultIndex: 0,
    });
    if (resumeChoice.type === 'selected' && resumeChoice.index === 0) {
      return saved.request;
    }
    return null;
  }

  return null;
}

export async function runAgentSessionWithRecovery(params: {
  initialRequest: string;
  continuousMode: boolean;
  interactive: boolean;
  runTurn: (request: string) => Promise<AgentRequestOutcome>;
  pickRecovery?: (reason: string) => Promise<AiFailureRecoveryChoice>;
  switchAuto?: (reason?: string) => Promise<void>;
  refreshModels?: () => Promise<void>;
  switchModel?: () => Promise<void>;
  onManualRedirect?: () => void;
  promptNextRequest?: () => Promise<string | null>;
  onErrorDisplay?: (reason: string) => void;
}): Promise<'done' | 'manual'> {
  let currentRequest = params.initialRequest;

  while (currentRequest) {
    const outcome = await params.runTurn(currentRequest);

    if (outcome.status === 'error' && params.interactive && params.pickRecovery) {
      const reason = outcome.reason || 'Gemini could not complete this request.';
      params.onErrorDisplay?.(reason);
      const choice = await params.pickRecovery(reason);
      if (choice === 'retry') {
        continue;
      }
      if (choice === 'switch_auto') {
        try {
          await params.switchAuto?.(reason);
        } catch (err) {
          if (!(err instanceof CliCancelledError)) {
            params.onErrorDisplay?.(err instanceof Error ? err.message : String(err));
          }
        }
        continue;
      }
      if (choice === 'refresh_models') {
        try {
          await params.refreshModels?.();
        } catch (err) {
          if (!(err instanceof CliCancelledError)) {
            params.onErrorDisplay?.(err instanceof Error ? err.message : String(err));
          }
        }
        continue;
      }
      if (choice === 'switch_model') {
        try {
          await params.switchModel?.();
        } catch (err) {
          if (!(err instanceof CliCancelledError)) {
            params.onErrorDisplay?.(err instanceof Error ? err.message : String(err));
          }
        }
        continue;
      }
      if (choice === 'manual') {
        params.onManualRedirect?.();
        return 'manual';
      }
      return 'done';
    }

    if (!params.continuousMode || !params.promptNextRequest) break;
    const next = await params.promptNextRequest();
    if (!next) break;
    currentRequest = next.trim();
  }

  return 'done';
}

export interface AgentCmdOptions {
  mode?: string;
  turbo?: boolean;
  maxTurns?: string;
  model?: string;
  account?: string;
  history?: boolean;
}

const CUSTOM_OPTION_VALUE = '__mg_custom__';
const PRIVACY_SETTING_KEY = 'ai.privacy_note_shown';
const UI_THEME_SETTING_KEY = 'ui.theme';
const UI_COMPACT_SETTING_KEY = 'ui.compact';

function normalizeThemeMode(raw: string | null | undefined): ChatThemeMode {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'dark' || v === 'light' || v === 'high-contrast' || v === 'auto') {
    return v;
  }
  return 'auto';
}

export function buildGhostSuggestionFromFacts(
  facts: SessionMemory['facts'],
  sessionMemory?: SessionMemory
): string | null {
  const chId = facts?.lastChannel?.id?.trim() || '';
  const chTitleRaw = facts?.lastChannel?.title?.trim() || '';
  if (!chId && !chTitleRaw) return null;

  const isRawId = (v: string) => /^-?\d{6,}$/.test(v.trim());
  let title = chTitleRaw && !isRawId(chTitleRaw) ? chTitleRaw : '';
  if (!title && chId && sessionMemory) {
    const resolved = sessionMemory.resolveChannelTitle(chId);
    if (resolved && !isRawId(resolved)) title = resolved;
  }
  if (!title && chId) {
    try {
      const saved = db.listChannelsDTO();
      const match = saved.find((ch) => String(ch.channel_id) === chId);
      if (match?.title && !isRawId(match.title)) title = match.title.trim();
    } catch {
      // DB unavailable in isolated unit tests
    }
  }
  if (!title) {
    // Never leak a raw -100... ID in a ghost suggestion when title is unknown
    if (isRawId(chId || chTitleRaw)) return null;
    title = chId || chTitleRaw;
  }

  if (facts.lastAction === 'download.range' || facts.lastAction === 'download.filtered') {
    return `relay "${title}" to backup`;
  }
  if (facts.lastAction === 'msg.find_boundary') {
    return `export "${title}" as HTML`;
  }
  if (facts.lastAction === 'catalog.pdf') {
    return `backup "${title}"`;
  }
  return `check unread or sync "${title}"`;
}

function parseMaxTurns(raw: string | undefined): number {
  if (!raw || !raw.trim()) return DEFAULT_MAX_AGENT_TURNS_V2;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1 || n > 20) {
    throw new CliExitError('--max-turns must be an integer between 1 and 20.', 2);
  }
  return n;
}

export function resolveInitialExecutionMode(cmdOpts: AgentCmdOptions): {
  mode: ExecutionMode;
  overridden: boolean;
} {
  if (cmdOpts.turbo) {
    return { mode: 'turbo', overridden: true };
  }
  if (typeof cmdOpts.mode === 'string' && cmdOpts.mode.trim()) {
    const raw = cmdOpts.mode.trim().toLowerCase();
    if (!isValidExecutionModeArg(raw)) {
      throw new CliExitError('--mode must be one of: ask, smart, turbo.', 2);
    }
    return { mode: raw, overridden: true };
  }
  try {
    return {
      mode: normalizeExecutionMode(db.getAiSetting(UI_EXECUTION_MODE_SETTING_KEY)),
      overridden: false,
    };
  } catch {
    return { mode: 'ask', overridden: false };
  }
}

function showOneTimeTurboNotice(
  globalOpts: GlobalCliOptions,
  c: Colorizer,
  chatUi?: ChatUI
): void {
  if (globalOpts.json) return;
  try {
    if (db.getAiSetting(UI_TURBO_NOTICE_SETTING_KEY) === '1') return;
    if (chatUi) {
      chatUi.onStatus(TURBO_MODE_NOTICE);
    } else {
      writeLog(globalOpts, 'warn', c.yellow(TURBO_MODE_NOTICE));
    }
    if (!globalOpts.dryRun) {
      db.setAiSetting(UI_TURBO_NOTICE_SETTING_KEY, '1');
    }
  } catch {
    // Non-fatal if DB is read-only
  }
}

function isLikelyDownloadRequest(text: string): boolean {
  return /\b(download|save|fetch|grab|video|videos|range|folder|dir|mp4|mkv)\b/i.test(text);
}

function buildMissingKeyMessage(): string {
  return 'No Gemini API key is configured yet. Run `mirrorgram ai setup` to connect Gemini and enable AI Assistant mode.';
}

function readAssistantVersion(): string {
  return typeof packageJson?.version === 'string' && packageJson.version.trim()
    ? packageJson.version.trim()
    : '1.0.0';
}

function showOneTimePrivacyNote(
  globalOpts: GlobalCliOptions,
  c: Colorizer,
  chatUi?: ChatUI
): void {
  if (globalOpts.json) return;
  try {
    if (db.getAiSetting(PRIVACY_SETTING_KEY) === '1') return;
    const msg =
      'Privacy note: Google AI Studio free-tier prompts outside the EU/UK/EEA may be used by Google to improve its products. Secrets (api_hash, StringSession, OTP, 2FA, AIza keys) are never sent.';
    if (chatUi) {
      chatUi.onStatus(msg);
    } else {
      writeLog(globalOpts, 'info', c.dim(msg));
    }
    if (!globalOpts.dryRun) {
      db.setAiSetting(PRIVACY_SETTING_KEY, '1');
    }
  } catch {
    // Non-fatal if DB is read-only or unavailable
  }
}

async function promptStdinLine(question: string): Promise<string | null> {
  if (!process.stdin.readable) return null;
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  return await new Promise<string | null>((resolve) => {
    let settled = false;
    const finish = (val: string | null) => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve(val);
    };
    rl.on('close', () => finish(null));
    rl.question(question, (answer) => finish(answer));
  });
}

async function askUserInteractive(
  decision: Stage2AskUserDecision,
  globalOpts: GlobalCliOptions
): Promise<string | null> {
  if (globalOpts.json) return null;
  clearActiveProgress();

  if (canPromptInteractively(globalOpts)) {
    if (decision.options.length > 0) {
      const options = decision.options.map((opt) => ({ value: opt, label: opt }));
      if (decision.allow_custom) {
        options.push({ value: CUSTOM_OPTION_VALUE, label: 'Type something else...' });
      }
      const chosen = await p.select({
        message: decision.question,
        options,
      });
      if (p.isCancel(chosen)) return null;
      if (chosen === CUSTOM_OPTION_VALUE) {
        const custom = await p.text({
          message: 'Your answer:',
          placeholder: 'Type your response...',
        });
        if (p.isCancel(custom)) return null;
        return String(custom || '').trim() || null;
      }
      return String(chosen);
    }

    const free = await p.text({
      message: decision.question,
      placeholder: 'Type your response...',
    });
    if (p.isCancel(free)) return null;
    return String(free || '').trim() || null;
  }

  if (globalOpts.yes) return null;

  process.stderr.write(`\n${decision.question}\n`);
  decision.options.forEach((opt, i) => {
    process.stderr.write(`  ${i + 1}) ${opt}\n`);
  });
  if (decision.allow_custom) {
    process.stderr.write('  (or type a custom reply)\n');
  }
  const raw = await promptStdinLine('> ');
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const num = Number(trimmed);
  if (Number.isInteger(num) && num >= 1 && num <= decision.options.length) {
    return decision.options[num - 1];
  }
  return trimmed;
}

function formatStepDetailLine(step: ValidatedPlanStep): string | null {
  const p = step.params || {};
  if (step.tool === 'msg.send') {
    const to = p.to !== undefined ? String(p.to) : '(unknown)';
    const text = typeof p.text === 'string' ? p.text.replace(/\s+/g, ' ').trim() : '';
    const preview = text ? `"${text.length > 60 ? `${text.slice(0, 57)}...` : text}"` : p.file ? `[file: ${String(p.file)}]` : '(empty)';
    return `Target: ${to} · Message: ${preview}`;
  }
  if (step.tool === 'msg.forward') {
    const from = p.from !== undefined ? String(p.from) : '?';
    const to = p.to !== undefined ? String(p.to) : '?';
    const ids = Array.isArray(p.ids) ? p.ids.join(',') : String(p.ids ?? '?');
    let sourceRestricted = false;
    if (from.startsWith('-100')) {
      try {
        const ch = db.getChannel(Number(from));
        sourceRestricted = Boolean(ch?.noforwards);
      } catch {
        sourceRestricted = false;
      }
    }
    const mode =
      sourceRestricted && p.relay_fallback !== false
        ? ' · Method: download & re-upload relay (source has forwarding restricted)'
        : p.drop_author
          ? ' (copy without author)'
          : '';
    return `From: ${from} → To: ${to} · IDs: ${ids}${mode}`;
  }
  if (step.tool === 'msg.delete') {
    const peer = p.peer !== undefined ? String(p.peer) : '?';
    const ids = Array.isArray(p.ids) ? p.ids.join(',') : String(p.ids ?? '?');
    return `Target: ${peer} · Delete IDs: ${ids} (mandatory dry-run preview; ignores --yes)`;
  }
  if (step.tool === 'chat.leave') {
    const peer = p.peer !== undefined ? String(p.peer) : '?';
    return `Leave peer: ${peer} (mandatory dry-run preview; ignores --yes)`;
  }
  return null;
}

function renderPlanCard(
  plan: Stage2ConfirmPlanDecision,
  preflight: DownloadPreflightResult | null,
  c: Colorizer,
  heading = 'Proposed Plan'
): string {
  const lines: string[] = [];
  if (preflight && plan.steps.length === 1 && plan.steps[0].tool === 'download.range') {
    return formatPreflightCard(preflight, c, {
      summary: plan.summary,
      equivalentCommand: plan.steps[0].equivalent_command,
    });
  }

  lines.push(c.bold(heading));
  lines.push(`  Summary : ${plan.summary}`);
  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i];
    const badge =
      step.riskTier === 'destructive'
        ? c.red(`[${step.riskTier}]`)
        : c.dim(`[${step.riskTier}]`);
    lines.push(`  Step ${i + 1}  : ${c.cyan(step.tool)} ${badge}`);
    const detail = formatStepDetailLine(step);
    if (detail) {
      lines.push(`            ${detail}`);
    }
    lines.push(`            ${c.dim(step.equivalent_command)}`);
    for (const w of step.warnings) {
      lines.push(`            ${c.yellow(`! ${w}`)}`);
    }
  }
  if (plan.notes.length > 0) {
    lines.push(`  ${c.dim('Notes:')}`);
    for (const note of plan.notes) {
      lines.push(`    - ${c.dim(note)}`);
    }
  }
  return lines.join('\n');
}

function parseHandoffArgv(command: string): string[] | null {
  const clean = command.trim();
  if (!clean.startsWith('mirrorgram ')) return null;
  const parts = clean.slice('mirrorgram '.length).split(/\s+/).filter(Boolean);
  const allowedHeads = new Set(['auth', 'ai']);
  if (parts.length === 0 || !allowedHeads.has(parts[0])) return null;
  return parts;
}

export interface ExecutePlanOptions {
  plan: Stage2ConfirmPlanDecision;
  globalOpts: GlobalCliOptions;
  interactive: boolean;
  aiConfig: ResolvedAiConfig;
  pool: Map<string, TelegramClient>;
  onPreflightCaptured: (pf: DownloadPreflightResult) => void;
  c: Colorizer;
  sessionMemory?: SessionMemory;
  executionMode?: ExecutionMode;
  confirmStep?: (message: string, defaultValue: boolean) => Promise<boolean>;
  onStepLog?: (msg: string) => void;
}

/**
 * Executes a validated Stage-2 confirm_plan enforcing risk-tier guardrails:
 * - Resolves typed `$step<N>.<outputKey>` pipe references deterministically before each step.
 * - Tier 2 (`confirm`): runs after confirmation (or immediately when `-y` was set).
 * - Tier 3 (`destructive`): runs a mandatory `dryRun: true` preview first, IGNORES `-y/--yes`
 *   in AI mode, and requires explicit interactive confirmation after previewing.
 */
export async function executeValidatedPlanSteps(
  opts: ExecutePlanOptions
): Promise<{
  ok: boolean;
  executed: string[];
  skipped: string[];
  blocked?: string;
  stepOutputs?: Record<number, Record<string, unknown>>;
}> {
  const { plan, globalOpts, interactive, pool, aiConfig, c } = opts;
  const executionMode: ExecutionMode = opts.executionMode ?? 'ask';
  const emitStepLog = (msg: string) => {
    if (globalOpts.json) return;
    if (opts.onStepLog) {
      opts.onStepLog(msg);
    } else {
      writeLog(globalOpts, 'info', msg);
    }
  };
  const executed: string[] = [];
  const skipped: string[] = [];
  const stepOutputs = new Map<number, Record<string, unknown>>();
  const stepOutputsRecord: Record<number, Record<string, unknown>> = {};

  const askConfirm =
    opts.confirmStep ??
    (async (message: string, initialValue: boolean) => {
      if (!interactive) return false;
      const ok = await p.confirm({ message, initialValue });
      return !p.isCancel(ok) && Boolean(ok);
    });

  const recordStepOutput = (
    stepNum: number,
    actionName: string,
    resolvedParams: Record<string, unknown>,
    result: unknown
  ) => {
    if (result && typeof result === 'object' && !Array.isArray(result)) {
      const obj = result as Record<string, unknown>;
      stepOutputs.set(stepNum, obj);
      stepOutputsRecord[stepNum] = obj;
      if (!(obj as { error?: boolean }).error) {
        opts.sessionMemory?.updateFactsFromToolResult(actionName, resolvedParams, obj);
      }
    }
  };

  for (let i = 0; i < plan.steps.length; i++) {
    const step = plan.steps[i];
    const stepNum = i + 1;
    const action = getActionByName(step.tool);
    if (!action) {
      throw new CliExitError(`Refusing unknown action "${step.tool}".`, 2);
    }

    let resolvedParams: Record<string, unknown>;
    try {
      resolvedParams = resolveStepReferences(step.params, stepOutputs);
    } catch (err) {
      return {
        ok: false,
        executed,
        skipped,
        blocked: err instanceof Error ? err.message : String(err),
        stepOutputs: stepOutputsRecord,
      };
    }

    // Mandatory dry-run preview for ALL destructive actions in ask/smart modes.
    // Explicit turbo mode skips preview and confirmation (still blocked globally on --dry-run).
    if (action.riskTier === 'destructive' && executionMode !== 'turbo') {
      if (!globalOpts.json) {
        writeLog(globalOpts, 'info', `${c.yellow('[destructive preview]')} Running dry-run preview for ${action.name}...`);
      }
      await action.run(resolvedParams, {
        globalOpts,
        dryRun: true,
        pool,
        onPreflightCaptured: opts.onPreflightCaptured,
      });

      if (!interactive) {
        skipped.push(action.name);
        return {
          ok: false,
          executed,
          skipped,
          blocked: `Destructive action "${action.name}" ignores --yes inside AI mode and requires interactive confirmation after dry-run preview.`,
          stepOutputs: stepOutputsRecord,
        };
      }
      const proceed = await askConfirm(
        `Dry-run preview complete for destructive action "${action.name}". Execute for real now?`,
        false
      );
      if (!proceed) {
        skipped.push(action.name);
        return { ok: false, executed, skipped, stepOutputs: stepOutputsRecord };
      }
    } else if (action.name === 'fs.ensure_output_dir' && executionMode !== 'ask') {
      emitStepLog(c.dim(`Ensuring output folder: ${String(resolvedParams.path || '')}`));
    } else if (executionMode === 'turbo' && action.riskTier !== 'read') {
      emitStepLog(`${c.yellow('⚡ Running:')} $ ${step.equivalent_command}`);
    } else if (executionMode === 'smart' && action.riskTier === 'confirm') {
      emitStepLog(c.dim(`$ ${step.equivalent_command}`));
    }

    // Run download actions with sanitized error recovery support
    if (action.name === 'download.range' || action.name === 'download.filtered') {
      const mutableParams: Record<string, unknown> = { ...resolvedParams };
      let stepDone = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const dlRes = await action.run(mutableParams, {
            globalOpts,
            dryRun: false,
            pool,
            onPreflightCaptured: opts.onPreflightCaptured,
          });
          recordStepOutput(stepNum, action.name, mutableParams, dlRes);
          executed.push(action.name);
          stepDone = true;
          break;
        } catch (err) {
          if (err instanceof CliCancelledError) throw err;
          if (!interactive || globalOpts.json || attempt >= 1) throw err;

          const recovery = await withSpinner(
            'Analyzing error & suggesting safe recovery...',
            () =>
              runAgentErrorRecovery({
                err,
                stateSummary: {
                  action: action.name,
                  channel: mutableParams.channel,
                  from: mutableParams.from,
                  to: mutableParams.to,
                  dir: mutableParams.dir,
                },
                config: aiConfig,
              }),
            { json: globalOpts.json, color: globalOpts.color }
          );
          if (recovery.decision.type === 'abort') {
            writeLog(globalOpts, 'warn', recovery.decision.reason);
            return { ok: false, executed, skipped, stepOutputs: stepOutputsRecord };
          }
          const choice = await askUserInteractive(recovery.decision, globalOpts);
          if (!choice || /\b(stop|cancel|exit|abort|quit)\b/i.test(choice)) {
            writeLog(globalOpts, 'warn', 'Stopped safely. Any completed .part blocks are preserved.');
            return { ok: false, executed, skipped, stepOutputs: stepOutputsRecord };
          }
          if (/\bfolder|dir\b/i.test(choice) && !/^(retry|wait)/i.test(choice)) {
            const newDir = await p.text({
              message: 'Enter new destination folder:',
              initialValue: String(mutableParams.dir || './Downloads'),
            });
            if (p.isCancel(newDir) || !String(newDir || '').trim()) {
              writeLog(globalOpts, 'warn', 'Stopped safely.');
              return { ok: false, executed, skipped, stepOutputs: stepOutputsRecord };
            }
            mutableParams.dir = String(newDir).trim();
          }
          writeLog(globalOpts, 'info', 'Retrying with updated recovery settings...');
        }
      }
      if (!stepDone) return { ok: false, executed, skipped, stepOutputs: stepOutputsRecord };
      continue;
    }

    const res = await action.run(resolvedParams, {
      globalOpts,
      dryRun: false,
      pool,
      onPreflightCaptured: opts.onPreflightCaptured,
    });
    recordStepOutput(stepNum, action.name, resolvedParams, res);
    executed.push(action.name);
  }

  return { ok: true, executed, skipped, stepOutputs: stepOutputsRecord };
}

function planContainsDestructive(plan: Stage2ConfirmPlanDecision): boolean {
  return plan.steps.some((s: ValidatedPlanStep) => s.riskTier === 'destructive');
}

async function runSingleAgentRequest(params: {
  userRequest: string;
  aiConfig: ResolvedAiConfig;
  sessionMemory?: SessionMemory;
  executionMode?: ExecutionMode;
  globalOpts: GlobalCliOptions;
  interactive: boolean;
  maxTurns: number;
  pool: Map<string, TelegramClient>;
  c: Colorizer;
  chatUi?: ChatUI;
  pinnedAccount?: string;
  initialToolCalls?: number;
  initialLlmCalls?: number;
  initialTokens?: number;
  initialRetriedTokens?: number;
  readCache?: Map<string, CachedReadToolResult>;
  peerAliasMap?: Map<string, string>;
  excludedModels?: readonly string[];
  onAppControl?: AppControlDispatcher;
  onTurnUsage?: (info: { tokens: number; retriedTokens?: number; localFastPath: boolean }) => void;
  onEquivalentCommand?: (cmd: string) => void;
  onAssistantReply?: (text: string) => void;
  onActiveModelChange?: (modelId: string) => void;
}): Promise<AgentRequestOutcome> {
  const {
    userRequest,
    aiConfig,
    sessionMemory,
    globalOpts,
    interactive,
    maxTurns,
    pool,
    c,
    chatUi,
    pinnedAccount,
    initialToolCalls,
    initialLlmCalls,
    initialTokens,
    initialRetriedTokens,
    readCache,
    peerAliasMap,
    excludedModels,
    onAppControl,
    onTurnUsage,
    onEquivalentCommand,
    onAssistantReply,
    onActiveModelChange,
  } = params;
  const executionMode: ExecutionMode = params.executionMode ?? 'ask';
  let lastPreflight: DownloadPreflightResult | null = null;
  let cancelledViaEsc = false;

  const emitTurnFooter = (opts: {
    localFastPath?: boolean;
    totalTokens?: number;
    activeModel?: string;
    failoverFrom?: string;
  }) => {
    if (globalOpts.json || chatUi) return;
    if (opts.failoverFrom && opts.activeModel) {
      process.stderr.write(
        `${c.dim(`↪ Completed via ${opts.activeModel} (${opts.failoverFrom} unavailable)`)}\n`
      );
    }
    if (opts.localFastPath) {
      process.stderr.write(`${c.dim('0 tok · local')}\n`);
    } else if (typeof opts.totalTokens === 'number' && opts.totalTokens > 0) {
      process.stderr.write(`${c.dim(`~${opts.totalTokens} tok`)}\n`);
    }
  };

  if (isSessionResetCommand(userRequest)) {
    sessionMemory?.clear();
    onTurnUsage?.({ tokens: 0, localFastPath: true });
    if (globalOpts.json) {
      emitJson({
        ok: true,
        status: 'direct_reply',
        local_fast_path: true,
        tokens: 0,
        session_cleared: true,
        message: 'Session memory cleared.',
      });
    } else if (chatUi) {
      chatUi.onAssistantMessage('Session memory cleared.', {
        localFastPath: true,
        totalTokens: 0,
      });
    } else {
      writeLog(globalOpts, 'success', 'Session memory cleared.');
      emitTurnFooter({ localFastPath: true, totalTokens: 0 });
    }
    return { status: 'direct_reply' };
  }

  const runChatCallWithUi = async (
    label: string,
    fn: (signal?: AbortSignal, onFailover?: (ev: AiFailoverEvent) => void) => Promise<import('../../core/ai_client.ts').AiChatResponse>
  ) => {
    if (!chatUi) {
      return await withSpinner(
        label,
        (update) =>
          fn(undefined, (ev) => {
            update(`Auto: ${ev.failedModel} ${ev.reason} → trying ${ev.nextModel}...`);
          }),
        { json: globalOpts.json, color: globalOpts.color }
      );
    }

    const pendingFailovers: AiFailoverEvent[] = [];
    const res = await chatUi.withThinking(label, async ({ signal, update }) => {
      return await fn(signal, (ev) => {
        pendingFailovers.push(ev);
        if (ev.nextModel) {
          onActiveModelChange?.(ev.nextModel);
        }
        update(`Auto: ${ev.failedModel} ${ev.reason} → ${ev.nextModel}`);
      });
    });
    for (const ev of pendingFailovers) {
      chatUi.onFailover(ev);
    }
    if (res.cancelled) {
      cancelledViaEsc = true;
      const abortErr = new Error('Cancelled.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    return res.value;
  };

  const result = await runTwoStageAgentLoop({
    userRequest,
    config: aiConfig,
    sessionMemory,
    executionMode,
    dryRun: globalOpts.dryRun,
    maxTurns,
    pinnedAccount,
    initialToolCalls,
    initialLlmCalls,
    initialTokens,
    initialRetriedTokens,
    readCache,
    peerAliasMap,
    onAppControl,
    nonInteractive: Boolean(globalOpts.json || (!interactive && !chatUi)),
    ui: chatUi
      ? {
          onToolStart: (toolName, args) => chatUi.onToolStart(toolName, args),
          onToolEnd: (toolName, output) => chatUi.onToolEnd(toolName, output),
        }
      : undefined,
    callAiStage1: async (messages, config) =>
      await runChatCallWithUi(
        chatUi
          ? 'Thinking'
          : `AI Assistant (${config.modelMode === 'auto' ? `Auto · ${config.chat.model}` : config.chat.model}) inspecting your request...`,
        (signal, onFailover) =>
          callAiChat({
            messages,
            config,
            taskType: 'routing',
            stage: 'stage1',
            jsonMode: true,
            temperature: 0,
            maxTokens: 384,
            excludedModels,
            signal,
            onFailover,
          })
      ),
    callAiStage2: async (messages, config) =>
      await runChatCallWithUi(
        chatUi
          ? 'Planning next step'
          : `AI Assistant (${config.modelMode === 'auto' ? `Auto · ${config.chat.model}` : config.chat.model}) preparing next step...`,
        (signal, onFailover) =>
          callAiChat({
            messages,
            config,
            taskType: 'stage2',
            stage: 'stage2',
            jsonMode: true,
            temperature: 0.1,
            maxTokens: 1024,
            excludedModels,
            signal,
            onFailover,
          })
      ),
    runReadTool: async (toolName, args) => {
      const def = getActionByName(toolName);
      if (!def || def.riskTier !== 'read') {
        throw new Error(`Disallowed read-only tool: ${toolName}`);
      }
      const invoke = () =>
        def.run(args, {
          globalOpts,
          dryRun: globalOpts.dryRun,
          pool,
          onPreflightCaptured: (pf) => {
            lastPreflight = pf;
          },
          sessionMemory,
        });
      if (chatUi) {
        return await invoke();
      }
      return await withSpinner(
        `Inspecting via ${toolName}...`,
        invoke,
        { json: globalOpts.json, color: globalOpts.color, delayMs: 120 }
      );
    },
    onThought: (summary, tool) => {
      if (!chatUi) {
        writeLog(globalOpts, 'info', `${c.dim(`[${tool}]`)} ${summary}`);
      }
    },
    askUser: async (decision) => {
      if (chatUi) {
        const picked = await chatUi.askChoice({
          title: decision.question,
          options: decision.options,
          allowCustom: decision.allow_custom,
        });
        if (picked.type === 'cancelled') return null;
        if (picked.type === 'custom' && picked.value.trim()) {
          chatUi.onUserMessage(picked.value);
        }
        return picked.value;
      }
      return askUserInteractive(decision, globalOpts);
    },
    confirmPlan: async (plan) => {
      const hasDestructive = planNeedsDestructivePreview(plan, executionMode);
      if (chatUi) {
        const details: string[] = [];
        const warnings: string[] = [];
        for (let i = 0; i < plan.steps.length; i++) {
          const step = plan.steps[i];
          const badge = `[${step.riskTier}]`;
          details.push(`Step ${i + 1}: ${step.tool} ${badge}`);
          const detailLine = formatStepDetailLine(step);
          if (detailLine) details.push(`  ${detailLine}`);
          for (const w of step.warnings) warnings.push(w);
        }
        if (lastPreflight) {
          const pf = lastPreflight as DownloadPreflightResult;
          details.push(
            `Preflight: ${pf.counts.videos} video(s)${pf.counts.nonVideos > 0 ? `, ${pf.counts.nonVideos} other` : ''} · ${pf.estimatedTotalHuman}`
          );
        }
        for (const note of plan.notes) {
          details.push(note);
        }
        const eqCmd = plan.steps[0]?.equivalent_command || 'mirrorgram';
        onEquivalentCommand?.(eqCmd);
        return await chatUi.confirmPlan({
          summary: plan.summary,
          command: eqCmd,
          details,
          warnings,
          allowDryRun: true,
          isDestructive: hasDestructive,
        });
      }

      if (!globalOpts.json) {
        process.stdout.write(`\n${renderPlanCard(plan, lastPreflight, c)}\n\n`);
      }

      if (hasDestructive) {
        if (!interactive) {
          writeLog(
            globalOpts,
            'warn',
            'Plan contains destructive action(s). --yes is ignored in AI mode; run interactively to review dry-run preview first.'
          );
          return false;
        }
        const ok = await p.confirm({
          message: 'This plan includes destructive step(s). Run dry-run preview first?',
          initialValue: true,
        });
        return !p.isCancel(ok) && Boolean(ok);
      }

      if (globalOpts.yes) return true;
      if (!interactive) return false;

      const ok = await p.confirm({
        message: 'Proceed with this plan?',
        initialValue: true,
      });
      return !p.isCancel(ok) && Boolean(ok);
    },
  });

  const turnTokens = result.usage?.totalTokens ?? 0;
  const turnRetriedTokens = result.usage?.retriedTokens ?? 0;
  if (result.activeModel && result.activeModel !== aiConfig.chat.model) {
    onActiveModelChange?.(result.activeModel);
  }
  onTurnUsage?.({
    tokens: Math.max(0, turnTokens - (initialTokens ?? 0)),
    retriedTokens: Math.max(0, turnRetriedTokens - (initialRetriedTokens ?? 0)),
    localFastPath: Boolean(result.localFastPath),
  });

  if (result.status === 'handoff' && result.handoff) {
    if (globalOpts.json) {
      emitJson({
        ok: true,
        ...(globalOpts.dryRun ? { dry_run: true } : {}),
        status: 'handoff',
        command: result.handoff.command,
        reason: result.handoff.reason,
        privacy_note: result.handoff.reason,
      });
      return { status: 'handoff' };
    }
    const handoffArgv = parseHandoffArgv(result.handoff.command);
    const needConfirm = shouldConfirmHandoff(executionMode, globalOpts.dryRun);
    onEquivalentCommand?.(result.handoff.command);
    if (chatUi) {
      chatUi.onAssistantMessage(result.handoff.reason, {
        localFastPath: result.localFastPath,
        totalTokens: result.usage?.totalTokens,
      });
      if (interactive && handoffArgv && !globalOpts.dryRun) {
        let shouldLaunch = !needConfirm;
        if (needConfirm) {
          chatUi.onStatus(`Run locally: ${result.handoff.command}`);
          const launchChoice = await chatUi.confirmPlan({
            summary: `Launch '${result.handoff.command}' locally now?`,
            command: result.handoff.command,
            allowDryRun: false,
          });
          shouldLaunch = launchChoice === 'run';
        } else {
          chatUi.onStatus(
            executionMode === 'turbo'
              ? `⚡ Running: $ ${result.handoff.command}`
              : `$ ${result.handoff.command}`
          );
        }
        if (shouldLaunch) {
          await chatUi.withSuspendedRawMode(async () => {
            const { createCliProgram } = await import('../../cli.ts');
            const subProg = createCliProgram(['node', 'mirrorgram', ...handoffArgv]);
            await subProg.parseAsync(['node', 'mirrorgram', ...handoffArgv]);
          });
        }
      } else {
        chatUi.onStatus(`Run locally: ${result.handoff.command}`);
      }
      return { status: 'handoff' };
    }
    writeLog(globalOpts, 'info', result.handoff.reason);
    if (interactive && handoffArgv && !globalOpts.dryRun) {
      let shouldLaunch = !needConfirm;
      if (needConfirm) {
        writeLog(globalOpts, 'info', `Run locally: ${c.cyan(result.handoff.command)}`);
        const launchNow = await p.confirm({
          message: `Launch '${result.handoff.command}' now?`,
          initialValue: true,
        });
        shouldLaunch = !p.isCancel(launchNow) && Boolean(launchNow);
      } else {
        writeLog(
          globalOpts,
          'info',
          executionMode === 'turbo'
            ? `${c.yellow('⚡ Running:')} $ ${result.handoff.command}`
            : c.dim(`$ ${result.handoff.command}`)
        );
      }
      if (shouldLaunch) {
        const { createCliProgram } = await import('../../cli.ts');
        const subProg = createCliProgram(['node', 'mirrorgram', ...handoffArgv]);
        await subProg.parseAsync(['node', 'mirrorgram', ...handoffArgv]);
      }
    } else {
      writeLog(globalOpts, 'info', `Run locally: ${c.cyan(result.handoff.command)}`);
    }
    return { status: 'handoff' };
  }

  if (result.status === 'direct_reply') {
    const replyText = result.directReply || 'No matching MirrorGram action found.';
    if (result.appControl?.controlId !== 'copy') {
      onAssistantReply?.(replyText);
    }
    if (globalOpts.json) {
      emitJson({
        ok: true,
        ...(globalOpts.dryRun ? { dry_run: true } : {}),
        status: 'direct_reply',
        local_fast_path: Boolean(result.localFastPath),
        tokens: result.usage?.totalTokens ?? 0,
        message: replyText,
        ...(result.appControl
          ? {
              app_control: result.appControl.controlId,
              ...(result.appControl.mode ? { mode: result.appControl.mode } : {}),
              ...(result.appControl.exit ? { exit: true } : {}),
              ...(result.appControl.manual ? { manual: true } : {}),
            }
          : {}),
      });
    } else if (chatUi) {
      // Avoid double-printing when an app control already rendered its own UI card/screen
      const alreadyRenderedCard =
        result.appControl?.controlId === 'help' ||
        result.appControl?.controlId === 'status' ||
        result.appControl?.clearScreen ||
        result.appControl?.manual;
      if (!alreadyRenderedCard) {
        chatUi.onAssistantMessage(replyText, {
          localFastPath: result.localFastPath,
          totalTokens: result.usage?.totalTokens,
        });
      }
    } else if (!result.appControl?.manual) {
      process.stdout.write(`${result.directReply || 'No matching MirrorGram action found.'}\n`);
      emitTurnFooter({
        localFastPath: result.localFastPath,
        totalTokens: result.usage?.totalTokens,
        activeModel: result.activeModel,
        failoverFrom: result.failoverFrom,
      });
    }
    return {
      status: 'direct_reply',
      exit: Boolean(result.appControl?.exit),
      manual: Boolean(result.appControl?.manual),
    };
  }

  if (result.status === 'missing_prerequisite' && result.missingPrerequisite) {
    const prereq = result.missingPrerequisite;
    if (globalOpts.json) {
      emitJson({
        ok: false,
        ...(globalOpts.dryRun ? { dry_run: true } : {}),
        status: 'missing_prerequisite',
        prerequisite: prereq.key,
        remediation: prereq.remediationCommand,
        error: prereq.message,
      });
      if (interactive || chatUi) {
        return {
          status: 'missing_prerequisite',
          reason: prereq.message,
          missingPrerequisite: prereq,
        };
      }
      throw new CliExitError(prereq.message, 1, { alreadyEmittedJson: true });
    }
    if (chatUi) {
      return {
        status: 'missing_prerequisite',
        reason: prereq.message,
        missingPrerequisite: prereq,
      };
    }
    throw prereq;
  }

  if (result.status === 'local_tool') {
    if (globalOpts.json) {
      emitJson({
        ok: true,
        ...(globalOpts.dryRun ? { dry_run: true } : {}),
        status: 'local_tool',
        local_fast_path: true,
        tokens: 0,
        tool: result.localToolName,
        result: result.localToolResult,
      });
    } else if (chatUi) {
      const formatted = formatCompactLocalToolOutput(result.localToolName, result.localToolResult);
      chatUi.onAssistantMessage(formatted, { localFastPath: true, totalTokens: 0 });
    } else {
      const formatted = formatCompactLocalToolOutput(result.localToolName, result.localToolResult);
      process.stdout.write(`${formatted}\n`);
      emitTurnFooter({ localFastPath: true, totalTokens: 0 });
    }
    return { status: 'local_tool' };
  }

  if (result.status === 'dry_run_plan' && result.plan) {
    if (globalOpts.json) {
      emitJson({
        ok: true,
        dry_run: true,
        status: result.status,
        domains: result.domains,
        turns_used: result.turnsUsed,
        tool_calls_made: result.toolCallsMade,
        tokens: result.usage?.totalTokens ?? 0,
        plan: result.plan,
        preflight: lastPreflight,
      });
    } else if (chatUi) {
      if (result.plan.steps[0]?.equivalent_command) {
        onEquivalentCommand?.(result.plan.steps[0].equivalent_command);
      }
      const lines = result.plan.steps.map(
        (s, i) => `Step ${i + 1}: \`${s.equivalent_command}\` (${s.riskTier})`
      );
      chatUi.onAssistantMessage(
        `**Dry-run preview** — ${result.plan.summary}\n${lines.join('\n')}`,
        { totalTokens: result.usage?.totalTokens }
      );
      chatUi.onStatus('No downloads or mutations executed.');
    } else {
      process.stdout.write(
        `\n${renderPlanCard(result.plan, lastPreflight, c, '[dry-run] Proposed Plan')}\n\n`
      );
      writeLog(
        globalOpts,
        'success',
        '[dry-run] Plan prepared; no downloads or mutations executed.'
      );
      emitTurnFooter({
        totalTokens: result.usage?.totalTokens,
        activeModel: result.activeModel,
        failoverFrom: result.failoverFrom,
      });
    }
    return { status: 'dry_run_plan' };
  }

  if (result.status !== 'confirmed' || !result.plan) {
    const reason = result.reason || 'AI Assistant could not complete a plan.';
    if (globalOpts.json) {
      const isNeedsInput = result.status === 'needs_input';
      const isNeedsConfirmation = result.status === 'needs_confirmation';
      const isErrorOrLimit = result.status === 'error' || result.status === 'max_turns';
      const isOk = result.status === 'cancelled' || result.status === 'aborted';
      emitJson({
        ok: isOk,
        ...(globalOpts.dryRun ? { dry_run: true } : {}),
        status: result.status,
        domains: result.domains,
        reason,
        ...(isNeedsConfirmation && result.plan
          ? {
              question: 'Confirm execution of this plan?',
              summary: result.plan.summary,
              equivalent_command: result.plan.steps[0]?.equivalent_command,
              choices: ['run', 'dry_run', 'cancel'],
              plan: result.plan,
            }
          : {}),
        ...(result.needsInput
          ? {
              question: result.needsInput.question,
              options: result.needsInput.options,
              choices: result.needsInput.options,
              allow_custom: result.needsInput.allow_custom,
            }
          : {}),
        ...(result.partialSummary ? { partial_summary: result.partialSummary } : {}),
        turns_used: result.turnsUsed,
        tool_calls_made: result.toolCallsMade,
        tokens: result.usage?.totalTokens ?? 0,
      });
      if (isErrorOrLimit) {
        throw new CliExitError(reason, 1, { alreadyEmittedJson: true });
      }
      if ((isNeedsInput || isNeedsConfirmation) && !chatUi) {
        throw new CliExitError(reason, 2, { alreadyEmittedJson: true });
      }
      if (!isOk && !interactive && !chatUi) {
        throw new CliExitError(reason, 1, { alreadyEmittedJson: true });
      }
      return {
        status: result.status === 'confirmed' ? 'ok' : result.status,
        reason,
      };
    }
    if (result.status === 'needs_confirmation' && result.plan) {
      process.stdout.write(`\n${renderPlanCard(result.plan, lastPreflight, c)}\n\n`);
      writeLog(globalOpts, 'warn', 'Confirmation required. Re-run interactively or with --yes / --mode smart / --turbo.');
      return { status: 'needs_confirmation', reason };
    }
    if (result.status === 'cancelled' || result.status === 'aborted') {
      if (chatUi) {
        if (!cancelledViaEsc) {
          chatUi.onStatus(reason);
        }
      } else {
        writeLog(globalOpts, 'warn', reason);
      }
      return { status: result.status, reason };
    }
    if (interactive) {
      return {
        status: result.status === 'max_turns' ? 'max_turns' : 'error',
        reason,
        partialSummary: result.partialSummary,
        toolCallsMade: result.toolCallsMade,
        llmCallsMade: result.llmCallsMade,
        tokensUsed: result.usage?.totalTokens,
        retriedTokens: result.usage?.retriedTokens,
      };
    }
    throw new CliExitError(reason);
  }

  const runExec = () =>
    executeValidatedPlanSteps({
      plan: result.plan!,
      globalOpts,
      interactive,
      aiConfig,
      pool,
      sessionMemory,
      executionMode,
      onStepLog: chatUi ? (msg) => chatUi.onStatus(msg) : undefined,
      onPreflightCaptured: (pf) => {
        lastPreflight = pf;
      },
      c,
    });

  const execOutcome = chatUi ? await chatUi.withSuspendedRawMode(runExec) : await runExec();
  if (execOutcome.ok) {
    sessionMemory?.updateFactsFromPlan(result.plan);
  }

  if (execOutcome.blocked) {
    if (globalOpts.json) {
      emitJson({
        ok: false,
        ...(globalOpts.dryRun ? { dry_run: true } : {}),
        status: 'blocked',
        reason: execOutcome.blocked,
      });
      if (!interactive && !chatUi) {
        throw new CliExitError(execOutcome.blocked, 1, { alreadyEmittedJson: true });
      }
    } else if (chatUi) {
      chatUi.onError(execOutcome.blocked);
    } else {
      writeLog(globalOpts, 'warn', execOutcome.blocked);
    }
  } else if (globalOpts.json) {
    const hasStepOutputs = Boolean(
      execOutcome.stepOutputs && Object.keys(execOutcome.stepOutputs).length > 0
    );
    emitJson({
      ok: execOutcome.ok,
      ...(globalOpts.dryRun ? { dry_run: true } : {}),
      status: execOutcome.ok ? 'executed' : 'cancelled',
      executed: execOutcome.executed,
      skipped: execOutcome.skipped,
      ...(hasStepOutputs ? { results: execOutcome.stepOutputs } : {}),
      tokens: result.usage?.totalTokens ?? 0,
      ...(result.usage?.retriedTokens ? { retried_tokens: result.usage.retriedTokens } : {}),
      plan: result.plan,
    });
  } else if (chatUi) {
    if (execOutcome.ok) {
      const rendered = formatExecutedPlanOutputs(result.plan, execOutcome.stepOutputs, result.history);
      chatUi.onAssistantMessage(rendered || `Completed: ${result.plan.summary}`, {
        totalTokens: result.usage?.totalTokens,
      });
    } else {
      chatUi.onStatus('Plan cancelled.');
    }
  } else {
    if (execOutcome.ok) {
      const rendered = formatExecutedPlanOutputs(result.plan, execOutcome.stepOutputs, result.history);
      process.stdout.write(`${rendered || `Completed: ${result.plan.summary}`}\n`);
    } else {
      process.stdout.write('Plan cancelled.\n');
    }
    emitTurnFooter({
      totalTokens: result.usage?.totalTokens,
      activeModel: result.activeModel,
      failoverFrom: result.failoverFrom,
    });
  }
  return { status: execOutcome.ok ? 'ok' : 'cancelled' };
}

function formatCompactLocalToolOutput(toolName: string | undefined, value: unknown): string {
  if (value === null || value === undefined) return 'Done.';
  if (typeof value === 'string') return value;
  if (toolName === 'channel.list' && value && typeof value === 'object') {
    const channels = Array.isArray((value as { channels?: unknown[] }).channels)
      ? (value as { channels: Array<{ title?: string; channel_id?: string | number; username?: string; channel_type?: string }> }).channels
      : [];
    if (channels.length === 0) return 'No saved channels yet.';
    return channels
      .slice(0, 25)
      .map((ch) => {
        const handle = ch.username ? ` (@${ch.username})` : '';
        const role = ch.channel_type ? ` [${ch.channel_type}]` : '';
        return `  • ${ch.title || ch.channel_id}${handle}${role} — ${ch.channel_id}`;
      })
      .join('\n') + (channels.length > 25 ? `\n  ...and ${channels.length - 25} more.` : '');
  }
  if (toolName === 'account.list' && value && typeof value === 'object') {
    const accounts = Array.isArray((value as { accounts?: unknown[] }).accounts)
      ? (value as {
          accounts: Array<{
            display_name?: string;
            username?: string | null;
            status?: string;
            locked?: boolean;
          }>;
        }).accounts
      : [];
    if (accounts.length === 0) return 'No Telegram accounts connected yet.';
    return accounts
      .slice(0, 25)
      .map((a) => {
        const handle = a.username ? ` (${a.username})` : '';
        const status = a.locked ? ' [locked]' : a.status ? ` [${a.status}]` : '';
        return `  • ${a.display_name || 'Account'}${handle}${status}`;
      })
      .join('\n') + (accounts.length > 25 ? `\n  ...and ${accounts.length - 25} more.` : '');
  }
  if (toolName === 'update.check' && value && typeof value === 'object') {
    const info = value as {
      current_version?: string;
      latest_version?: string;
      update_available?: boolean;
      message?: string;
      status?: string;
    };
    if (info.update_available && info.latest_version) {
      return `Update available: v${info.latest_version} (current: v${info.current_version || 'unknown'}).\nRun \`mirrorgram update\` or \`mirrorgram -U\` to install.`;
    }
    if (info.message) return info.message;
    if (info.latest_version) {
      return `MirrorGram is up to date (v${info.latest_version}).`;
    }
  }
  if (toolName === 'session.recall' && value && typeof value === 'object') {
    const r = value as {
      found?: boolean;
      mode?: 'targeted' | 'recap';
      totalArchivedTurns?: number;
      totalTrackedEntities?: number;
      matches?: Array<{ kind?: string; value?: string; label?: string; tags?: string[]; turnIndex?: number }>;
      turns?: Array<{ turnIndex?: number; role?: string; text?: string }>;
      recap?: {
        channels?: string[];
        links?: Array<{ value: string; turnIndex: number; tags?: string[]; label?: string }>;
        messageIds?: Array<{ value: string; turnIndex: number; tags?: string[]; label?: string }>;
        files?: Array<{ value: string; turnIndex: number }>;
        folders?: string[];
        versions?: string[];
        recentActions?: string[];
      };
      note?: string;
    };
    if (!r.found) {
      return r.note || 'No matching entry is recorded in this session.';
    }
    if (r.mode === 'recap' && r.recap) {
      const lines = [
        `Session recap (${r.totalArchivedTurns ?? 0} archived exchanges, ${r.totalTrackedEntities ?? 0} tracked entities):`,
      ];
      if (r.recap.channels?.length) lines.push(`  Channels: ${r.recap.channels.join(', ')}`);
      if (r.recap.links?.length) {
        lines.push('  Links:');
        for (const l of r.recap.links) {
          const tags = l.tags?.length ? ` [${l.tags.join(', ')}]` : '';
          const lbl = l.label ? ` — ${l.label}` : '';
          lines.push(`    • (turn ${l.turnIndex}) ${l.value}${tags}${lbl}`);
        }
      }
      if (r.recap.messageIds?.length) {
        lines.push(
          `  Message IDs: ${r.recap.messageIds.map((m) => `${m.value} (t${m.turnIndex})`).join(', ')}`
        );
      }
      if (r.recap.files?.length) {
        lines.push(`  Files: ${r.recap.files.map((f) => f.value).join(', ')}`);
      }
      if (r.recap.folders?.length) lines.push(`  Folders: ${r.recap.folders.join(', ')}`);
      if (r.recap.versions?.length) lines.push(`  Versions: ${r.recap.versions.join(', ')}`);
      if (r.recap.recentActions?.length) {
        lines.push(`  Actions: ${r.recap.recentActions.join(' | ')}`);
      }
      return lines.join('\n');
    }
    const lines: string[] = ['Recalled from RAM-only session memory:'];
    for (const m of r.matches || []) {
      const tags = m.tags?.length ? ` [${m.tags.join(', ')}]` : '';
      const lbl = m.label ? ` — ${m.label}` : '';
      lines.push(`  • (turn ${m.turnIndex ?? '?'}) ${m.kind || 'item'}: ${m.value}${tags}${lbl}`);
    }
    for (const t of r.turns || []) {
      lines.push(`  • [turn ${t.turnIndex ?? '?'} ${t.role || ''}] ${t.text || ''}`);
    }
    return lines.join('\n');
  }
  if (toolName === 'ai.status' && value && typeof value === 'object') {
    const obj = value as {
      state?: string;
      model?: string;
      usage_today?: {
        date_key?: string;
        requests?: number;
        prompt_tokens?: number;
        output_tokens?: number;
        thought_tokens?: number;
        local_saved_requests?: number;
        total_tokens?: number;
      };
    };
    const u = obj.usage_today;
    const usageLine = u
      ? `\nToday (${u.date_key || 'UTC'}): ${u.total_tokens ?? 0} tok (in: ${u.prompt_tokens ?? 0} · out: ${u.output_tokens ?? 0} · think: ${u.thought_tokens ?? 0}) · ${u.requests ?? 0} req · ${u.local_saved_requests ?? 0} local`
      : '';
    return `Gemini status: ${obj.state || 'unknown'} · model: ${obj.model || 'unknown'}${usageLine}`;
  }
  if (toolName === 'audit.doctor' && value && typeof value === 'object') {
    const obj = value as {
      checks?: Array<{ id?: string; label?: string; status?: string; detail?: string }>;
    };
    const checks = Array.isArray(obj.checks) ? obj.checks : [];
    const online = checks.find((c) => c.id === 'online_github');
    if (online) {
      return `GitHub online check: [${String(online.status || 'info').toUpperCase()}] ${online.detail || ''}`.trim();
    }
    if (checks.length > 0) {
      return checks
        .slice(0, 12)
        .map((c) => `  • [${String(c.status || 'info').toUpperCase()}] ${c.label || c.id}: ${c.detail || ''}`)
        .join('\n');
    }
  }
  if (toolName === 'ai.transcribe' && value && typeof value === 'object') {
    const obj = value as {
      transcripts?: Array<{ id?: number; file?: string; text?: string; transcript?: string }>;
      text?: string;
      transcript?: string;
    };
    if (Array.isArray(obj.transcripts) && obj.transcripts.length > 0) {
      return obj.transcripts
        .map((t) => {
          const label = t.id ? `#${t.id}` : t.file || 'audio';
          return `${label}: ${t.text || t.transcript || ''}`.trim();
        })
        .join('\n');
    }
    if (typeof obj.text === 'string' && obj.text.trim()) return obj.text.trim();
    if (typeof obj.transcript === 'string' && obj.transcript.trim()) return obj.transcript.trim();
  }
  return JSON.stringify(value, null, 2);
}

export function formatExecutedPlanOutputs(
  plan: { summary: string; steps: Array<{ tool: string; params?: Record<string, unknown> }> },
  stepOutputs?: Record<number, Record<string, unknown>>,
  history?: Array<{ decision: { type: string; tool?: string }; toolResult?: unknown }>
): string | null {
  if (!stepOutputs) return null;
  const sections: string[] = [];
  let boundaryNote: string | null = null;
  if (Array.isArray(history)) {
    for (let i = history.length - 1; i >= 0; i--) {
      const h = history[i];
      if (h.decision.type === 'call_tool' && h.decision.tool === 'msg.find_boundary' && h.toolResult && typeof h.toolResult === 'object') {
        const b = h.toolResult as Record<string, unknown>;
        if (!b.error && b.start_id !== undefined && b.end_id !== undefined) {
          const reason = b.boundaryReason ?? b.boundary_reason ?? '';
          const bId = b.boundaryId ? ` at #${b.boundaryId}` : '';
          boundaryNote = `Boundary: #${b.start_id}–#${b.end_id}${reason ? ` (${reason}${bId})` : ''}`;
          break;
        }
      }
    }
  }
  for (let i = 0; i < plan.steps.length; i++) {
    const out = stepOutputs[i + 1];
    if (!out) continue;
    const tool = plan.steps[i].tool;
    const stepParams = plan.steps[i].params || {};
    if (tool === 'ai.transcribe' || tool === 'ai.ask' || tool === 'ai.digest') {
      sections.push(formatCompactLocalToolOutput(tool, out));
    } else if (tool === 'download.range' || tool === 'download.filtered') {
      const parts: string[] = [];
      const fromVal = out.from ?? stepParams.from;
      const toVal = out.to ?? stepParams.to;
      const rangeVal = out.range ?? stepParams.range;
      if (fromVal !== undefined && toVal !== undefined) {
        parts.push(`Range: #${fromVal}–#${toVal}`);
      } else if (rangeVal !== undefined) {
        parts.push(`Range: ${rangeVal}`);
      }
      if (boundaryNote) parts.push(boundaryNote);
      const saved = typeof out.downloaded_count === 'number' ? out.downloaded_count : undefined;
      const failed = typeof out.failed_count === 'number' ? out.failed_count : undefined;
      const skipped = typeof out.skipped_archive_count === 'number' ? out.skipped_archive_count : undefined;
      if (saved !== undefined) {
        const counts = [`Saved: ${saved}`];
        if (skipped && skipped > 0) counts.push(`Skipped: ${skipped}`);
        if (failed !== undefined) counts.push(`Failed: ${failed}`);
        parts.push(counts.join(', '));
      }
      if (typeof out.total_size_human === 'string' && out.total_size_human.trim()) {
        parts.push(`Size: ${out.total_size_human}`);
      }
      const dest = out.outputPath ?? stepParams.dir;
      if (typeof dest === 'string' && dest.trim()) {
        parts.push(`Destination: ${dest.trim()}`);
      }
      if (parts.length > 0) {
        sections.push(parts.join(' · '));
      }
    } else if (tool === 'msg.forward') {
      const fromTitle = typeof out.fromTitle === 'string' && out.fromTitle.trim() ? out.fromTitle.trim() : String(out.from ?? stepParams.from ?? '?');
      const toTitle = typeof out.toTitle === 'string' && out.toTitle.trim() ? out.toTitle.trim() : String(out.to ?? stepParams.to ?? '?');
      const idsArr = Array.isArray(out.ids) ? out.ids : Array.isArray(stepParams.ids) ? stepParams.ids : [];
      const rangeLabel =
        idsArr.length > 1 &&
        idsArr.every((v, idx) => idx === 0 || Number(v) === Number(idsArr[idx - 1]) + 1)
          ? `#${idsArr[0]}–#${idsArr[idsArr.length - 1]}`
          : idsArr.length > 0
            ? idsArr.map((v) => `#${v}`).join(', ')
            : '';
      const methodLabel =
        out.method === 'relay' ? 'protected-content relay' : out.drop_author ? 'native copy (no author)' : 'native forward';
      const parts = [`${fromTitle} → ${toTitle}`];
      if (rangeLabel) parts.push(`IDs: ${rangeLabel}`);
      parts.push(`Method: ${methodLabel}`);
      if (out.method === 'relay') {
        const saved = typeof out.relayedCount === 'number' ? out.relayedCount : 0;
        const failed = typeof out.failedCount === 'number' ? out.failedCount : 0;
        parts.push(`Saved: ${saved}, Failed: ${failed}`);
      } else if (typeof out.count === 'number') {
        parts.push(`Sent: ${out.count}`);
      }
      sections.push(parts.join(' · '));
    } else if (tool === 'backup.run') {
      const srcLabel = String(out.source_title ?? stepParams.source ?? '?');
      const dstLabel = String(out.dest_title ?? stepParams.dest ?? '?');
      const parts = [`${srcLabel} → ${dstLabel}`];
      if (stepParams.range) parts.push(`Range: ${String(stepParams.range)}`);
      if (stepParams.relay_only === true || stepParams.relay === true) {
        parts.push('Method: protected-content relay');
      }
      sections.push(parts.join(' · '));
    }
  }
  if (sections.length === 0) return null;
  return `Completed: ${plan.summary}\n${sections.join('\n')}`;
}

export async function executeAgentAction(
  requestParts: string[] | undefined,
  cmdOpts: AgentCmdOptions,
  command: Command
): Promise<void> {
  const globalOpts = resolveGlobalOptions(command);
  const c = createColorizer(globalOpts.color);
  const interactive = canPromptInteractively(globalOpts);
  const maxTurns = parseMaxTurns(cmdOpts.maxTurns);

  await initializeCoreStorage();

  const initialRequest = (requestParts || []).join(' ').trim();
  const aiConfig: ResolvedAiConfig = resolveAiConfig({
    model: cmdOpts.model,
    configPath: globalOpts.configPath,
    ignoreConfig: globalOpts.ignoreConfig,
  });

  if (!aiConfig.configured) {
    const note = buildMissingKeyMessage();
    if (globalOpts.json) {
      emitJson({
        ok: false,
        ai_configured: false,
        fallback: 'download --pick',
        message: note,
      });
      return;
    }

    writeLog(globalOpts, 'warn', note);
    if (interactive && (!initialRequest || isLikelyDownloadRequest(initialRequest))) {
      const launchPick = await p.confirm({
        message: 'Launch the no-AI interactive video picker (`mirrorgram download --pick`) instead?',
        initialValue: true,
      });
      if (!p.isCancel(launchPick) && launchPick) {
        await runDownloadWithOptions({ pick: true }, globalOpts);
        return;
      }
    } else {
      writeLog(
        globalOpts,
        'info',
        `Tip: For video downloads without AI, run ${c.cyan('mirrorgram download --pick')}.`
      );
    }
    return;
  }

  const useChatUi =
    !initialRequest &&
    interactive &&
    !globalOpts.json &&
    !globalOpts.dryRun &&
    Boolean(process.stdin.isTTY && process.stdout.isTTY) &&
    process.env.TERM !== 'dumb';

  const pool = new Map<string, TelegramClient>();
  // Strictly RAM-only per-session memory (empty fresh instance for one-shot mode, wiped on exit or /clear)
  const sessionMemory = createSessionMemory();
  const initialMode = resolveInitialExecutionMode(cmdOpts);
  let executionMode: ExecutionMode = initialMode.mode;
  const pinnedAccount = cmdOpts.account?.trim() || undefined;
  let activeAiConfig = aiConfig;
  let sessionTokens = 0;
  let localSavedCount = 0;
  pendingManualRedirect = false;

  const switchToAutoMode = async (reason?: string): Promise<string> => {
    const failedModel = activeAiConfig.chat.model;
    setAiModelMode('auto');

    if (failedModel && reason) {
      const reasonText = String(reason || '');
      const errStatus: number | 'TIMEOUT' = /timed?\s*out/i.test(reasonText)
        ? 'TIMEOUT'
        : /\b502\b/.test(reasonText)
          ? 502
          : /\b504\b/.test(reasonText)
            ? 504
            : /\b500\b/.test(reasonText)
              ? 500
              : /\b429\b/.test(reasonText)
                ? 429
                : /\b404\b/.test(reasonText)
                  ? 404
                  : 503;
      const prevHealth = db.getAiModelHealth(failedModel);
      recordModelFailure(
        failedModel,
        classifyGeminiFailure(errStatus, reasonText, { previousHealth: prevHealth })
      );
    }

    let models = readCachedTextModels().models;
    if (models.length === 0) {
      try {
        models = await getCachedOrFetchTextModels(activeAiConfig.chat.apiKey, {
          baseUrl: activeAiConfig.chat.baseUrl,
        });
      } catch {
        models = [];
      }
    }
    const ranked = rankModelsForAuto(models, 'routing');
    if (ranked.length > 0) {
      setActiveAutoModel(ranked[0].id);
    }

    activeAiConfig = resolveAiConfig({
      configPath: globalOpts.configPath,
      ignoreConfig: globalOpts.ignoreConfig,
    });
    const nextLabel = ranked[0]?.id ? ` → active: ${ranked[0].id}` : '';
    return reason
      ? `Switched to Auto mode (${failedModel} placed on cooldown${nextLabel}).`
      : `Switched to Auto mode${nextLabel}.`;
  };

  const buildSharedAppControlDispatcher = (opts: {
    chatUi?: ChatUI;
    getLastCommand: () => string;
    getLastReply: () => string;
    resetSessionStats: () => void;
  }): AppControlDispatcher => {
    const ui = opts.chatUi;
    return async (controlId: AppControlId, ctrlParams: Record<string, unknown>, ctx): Promise<AppControlExecutionResult> => {
      switch (controlId) {
        case 'exit':
          return { ok: true, controlId, message: 'Goodbye.', exit: true };

        case 'help':
          if (ui) {
            ui.printShortcutsCard();
          }
          return {
            ok: true,
            controlId,
            message: 'Keyboard Shortcuts & Commands shown. Type / for commands or Shift+Tab to cycle ask/smart/turbo.',
          };

        case 'clear': {
          sessionMemory.clear();
          opts.resetSessionStats();
          const wantScreen = Boolean(ctrlParams.clearScreen);
          if (wantScreen && ui) {
            ui.clearScreen();
          }
          return {
            ok: true,
            controlId,
            clearScreen: wantScreen,
            message: wantScreen ? 'Screen cleared and session memory reset.' : 'Session memory cleared.',
          };
        }

        case 'clear-history': {
          try {
            const removed = db.clearPromptHistory();
            ui?.clearPromptHistoryMemory();
            return {
              ok: true,
              controlId,
              message: `Cleared ${removed} saved prompt history item${removed === 1 ? '' : 's'}.`,
            };
          } catch (err) {
            return {
              ok: false,
              controlId,
              message: err instanceof Error ? err.message : String(err),
            };
          }
        }

        case 'copy': {
          const target = typeof ctrlParams.target === 'string' ? ctrlParams.target : 'command';
          const lastCmd = opts.getLastCommand();
          const lastReply = opts.getLastReply();
          const textToCopy =
            target === 'reply'
              ? lastReply || lastCmd
              : target === 'auto'
                ? lastCmd || lastReply
                : lastCmd;
          if (!textToCopy) {
            return {
              ok: true,
              controlId,
              message:
                target === 'reply'
                  ? 'No assistant reply yet in this session.'
                  : 'No CLI command generated yet in this session.',
            };
          }
          if (ui) {
            const cp = ui.copyText(textToCopy);
            return {
              ok: true,
              controlId,
              message: cp.ok
                ? `Copied: ${textToCopy.slice(0, 140)}`
                : `Value: ${textToCopy.slice(0, 140)}`,
            };
          }
          return { ok: true, controlId, message: textToCopy };
        }

        case 'theme': {
          if (ctrlParams.list) {
            return {
              ok: true,
              controlId,
              message: `Available themes: ${VALID_CHAT_THEMES.join(', ')}${ui ? ` (current: ${ui.themeMode})` : ''}.`,
            };
          }
          const rawTheme = typeof ctrlParams.theme === 'string' ? ctrlParams.theme : '';
          let nextTheme: ChatThemeMode;
          if (!rawTheme) {
            const order: ChatThemeMode[] = ['auto', 'dark', 'light', 'high-contrast'];
            const currentTheme: ChatThemeMode = ui ? ui.themeMode : 'auto';
            nextTheme = order[(order.indexOf(currentTheme) + 1) % order.length];
          } else {
            const norm = normalizeChatThemeOption(rawTheme);
            if (!norm) {
              return {
                ok: false,
                controlId,
                message: `Usage: /theme [${VALID_CHAT_THEMES.join('|')}]`,
              };
            }
            nextTheme = norm;
          }
          ui?.setTheme(nextTheme);
          if (!globalOpts.dryRun) {
            try {
              db.setAiSetting(UI_THEME_SETTING_KEY, nextTheme);
            } catch {
              // Non-fatal
            }
          }
          return { ok: true, controlId, message: `Theme set to: ${nextTheme}` };
        }

        case 'mode': {
          const requested = typeof ctrlParams.mode === 'string' ? ctrlParams.mode.trim().toLowerCase() : '';
          if (!requested) {
            if (ctx.source === 'slash' && ui) {
              const picked = await ui.askChoice({
                title: `Permission mode (current: ${formatExecutionModeLabel(executionMode, true)})`,
                options: [
                  'Ask — Prompt for local handoffs, changes & deletes (default)',
                  'Smart — Auto-run local handoffs & safe changes; confirm sends/deletes',
                  'Turbo — Run all actions, sends & deletes without asking',
                ],
                allowCustom: false,
                defaultIndex: executionMode === 'smart' ? 1 : executionMode === 'turbo' ? 2 : 0,
              });
              if (picked.type !== 'selected') {
                return {
                  ok: true,
                  controlId,
                  mode: executionMode,
                  message: `Permission mode unchanged: ${formatExecutionModeLabel(executionMode, true)}`,
                };
              }
              const nextPicked: ExecutionMode =
                picked.index === 1 ? 'smart' : picked.index === 2 ? 'turbo' : 'ask';
              executionMode = nextPicked;
              if (!globalOpts.dryRun) {
                try {
                  db.setAiSetting(UI_EXECUTION_MODE_SETTING_KEY, nextPicked);
                  if (nextPicked === 'turbo') db.setAiSetting(UI_TURBO_NOTICE_SETTING_KEY, '1');
                } catch {
                  // Non-fatal
                }
              }
              const msg =
                nextPicked === 'turbo'
                  ? `Permission mode set to: ${formatExecutionModeLabel(nextPicked, true)}\n${TURBO_MODE_NOTICE}`
                  : `Permission mode set to: ${formatExecutionModeLabel(nextPicked, true)}`;
              return { ok: true, controlId, mode: nextPicked, message: msg };
            }
            return {
              ok: true,
              controlId,
              mode: executionMode,
              message: `Current permission mode: ${formatExecutionModeLabel(executionMode, true)}`,
            };
          }
          if (!isValidExecutionModeArg(requested)) {
            return { ok: false, controlId, message: 'Usage: /mode [ask|smart|turbo]' };
          }
          executionMode = requested;
          if (!globalOpts.dryRun) {
            try {
              db.setAiSetting(UI_EXECUTION_MODE_SETTING_KEY, requested);
              if (requested === 'turbo') db.setAiSetting(UI_TURBO_NOTICE_SETTING_KEY, '1');
            } catch {
              // Non-fatal
            }
          }
          const modeLabel = formatExecutionModeLabel(requested, true);
          return {
            ok: true,
            controlId,
            mode: requested,
            message:
              requested === 'turbo'
                ? `Permission mode set to: ${modeLabel}\n${TURBO_MODE_NOTICE}`
                : `Permission mode set to: ${modeLabel}`,
          };
        }

        case 'compact': {
          if (ui) {
            const next = !ui.isCompact;
            ui.setCompact(next);
            if (!globalOpts.dryRun) {
              try {
                db.setAiSetting(UI_COMPACT_SETTING_KEY, next ? '1' : '0');
              } catch {
                // Non-fatal
              }
            }
            return {
              ok: true,
              controlId,
              message: next ? 'Compact density enabled.' : 'Standard density enabled.',
            };
          }
          sessionMemory.compactHotWindow();
          return {
            ok: true,
            controlId,
            message: 'Compact mode enabled and hot prompt window trimmed (full RAM archive preserved until /clear).',
          };
        }

        case 'manual':
          pendingManualRedirect = true;
          return {
            ok: true,
            controlId,
            manual: true,
            message: 'Opening the Manual command launcher...',
          };

        case 'auto': {
          try {
            const msg = await switchToAutoMode();
            return { ok: true, controlId, message: msg };
          } catch (err) {
            return {
              ok: false,
              controlId,
              message: err instanceof Error ? err.message : String(err),
            };
          }
        }

        case 'model': {
          const requestedModel =
            typeof ctrlParams.model === 'string' ? ctrlParams.model.trim() : '';
          if (requestedModel) {
            let models = readCachedTextModels().models;
            if (models.length === 0) {
              try {
                models = await getCachedOrFetchTextModels(activeAiConfig.chat.apiKey, {
                  baseUrl: activeAiConfig.chat.baseUrl,
                });
              } catch {
                models = [];
              }
            }
            const matchedId = resolveFuzzyModelAlias(requestedModel, models);
            if (matchedId) {
              setAiModelMode('manual');
              db.setAiSetting('ai.model', matchedId);
              activeAiConfig = resolveAiConfig({
                configPath: globalOpts.configPath,
                ignoreConfig: globalOpts.ignoreConfig,
              });
              return {
                ok: true,
                controlId,
                message: `Active model set to: ${matchedId} (Manual mode). Use /auto to switch back to Auto.`,
              };
            }
            if (!ui) {
              return {
                ok: false,
                controlId,
                message: `No cached model matched "${requestedModel}". Run \`mirrorgram ai model --list\` to view available models.`,
              };
            }
          }
          if (!ui) {
            return {
              ok: true,
              controlId,
              message: `Active model: ${activeAiConfig.modelMode === 'auto' ? `Auto · ${activeAiConfig.chat.model}` : activeAiConfig.chat.model}. Pass a model name or run \`mirrorgram ai model\` to pick interactively.`,
            };
          }
          try {
            await ui.withSuspendedRawMode(() =>
              runChangeGeminiModel({ globalOpts, interactive: true, c })
            );
            activeAiConfig = resolveAiConfig({
              configPath: globalOpts.configPath,
              ignoreConfig: globalOpts.ignoreConfig,
            });
            return {
              ok: true,
              controlId,
              message: `Active model: ${activeAiConfig.modelMode === 'auto' ? `Auto · ${activeAiConfig.chat.model}` : activeAiConfig.chat.model}`,
            };
          } catch (err) {
            if (err instanceof CliCancelledError) {
              return { ok: true, controlId, message: 'Model selection cancelled.' };
            }
            return {
              ok: false,
              controlId,
              message: err instanceof Error ? err.message : String(err),
            };
          }
        }

        case 'status': {
          if (ui) {
            try {
              await ui.withSuspendedRawMode(() =>
                runGeminiStatusCheck({ cached: false, globalOpts, interactive: false, c })
              );
              return { ok: true, controlId, message: 'Displayed live Gemini status.' };
            } catch (err) {
              return {
                ok: false,
                controlId,
                message: err instanceof Error ? err.message : String(err),
              };
            }
          }
          const accountsCount = (() => {
            try { return db.listAccountsRaw().length; } catch { return 0; }
          })();
          const channelsCount = (() => {
            try { return db.listChannelsRaw().length; } catch { return 0; }
          })();
          return {
            ok: true,
            controlId,
            message: [
              `Version: v${readAssistantVersion()}`,
              `Permission mode: ${formatExecutionModeLabel(executionMode, true)}`,
              `Active model: ${activeAiConfig.modelMode === 'auto' ? `Auto · ${activeAiConfig.chat.model}` : activeAiConfig.chat.model}`,
              `Tokens this session: ${sessionTokens} (${localSavedCount} local)`,
              `Accounts: ${accountsCount} · Channels: ${channelsCount}`,
            ].join('\n'),
          };
        }
        case 'tokens': {
          let usageToday: ReturnType<typeof db.getAiUsageSummary> | null = null;
          try {
            usageToday = db.getAiUsageSummary();
          } catch {
            usageToday = null;
          }
          return {
            ok: true,
            controlId,
            message: sessionMemory.formatTokensReport({
              sessionTokens,
              localSavedCount,
              usageToday,
            }),
          };
        }
        case 'memory': {
          return {
            ok: true,
            controlId,
            message: sessionMemory.formatMemoryReport(),
          };
        }
      }
    };
  };

  if (useChatUi) {
    const historyEnabled = cmdOpts.history !== false;
    let savedTheme: ChatThemeMode = 'auto';
    let savedCompact: boolean | undefined;
    let initialHistory: string[] = [];
    let lastEquivalentCommand = '';
    let lastAssistantReply = '';

    try {
      savedTheme = normalizeThemeMode(db.getAiSetting(UI_THEME_SETTING_KEY));
      const rawCompact = db.getAiSetting(UI_COMPACT_SETTING_KEY);
      if (rawCompact === '1') savedCompact = true;
      else if (rawCompact === '0') savedCompact = false;
      if (historyEnabled) {
        initialHistory = db.listPromptHistory(30);
      }
    } catch {
      // Non-fatal on read-only DB
    }

    const chatUi = new ChatUI({
      version: readAssistantVersion(),
      color: globalOpts.color,
      noAnim: globalOpts.noAnim,
      theme: savedTheme,
      compact: savedCompact,
      initialHistory,
      getChannels: () => {
        try {
          return db.listChannelsRaw().map((ch) => ({
            id: String(ch.channel_id),
            title: ch.title || String(ch.channel_id),
            alias: ch.username || undefined,
          }));
        } catch {
          return [];
        }
      },
      getGhostSuggestion: () => buildGhostSuggestionFromFacts(sessionMemory.facts, sessionMemory),
      onCycleMode: () => {
        const next = cycleExecutionMode(executionMode);
        executionMode = next;
        try {
          db.setAiSetting(UI_EXECUTION_MODE_SETTING_KEY, next);
        } catch {
          // Non-fatal
        }
        if (next === 'turbo') {
          showOneTimeTurboNotice(globalOpts, c, chatUi);
        }
        return `Mode: ${formatExecutionModeLabel(next, true)}`;
      },
      getStatusMeta: () => ({
        executionMode,
        modelMode: activeAiConfig.modelMode === 'auto' ? 'auto' : 'manual',
        modelId: activeAiConfig.chat.model,
        sessionTokens,
        localSavedCount,
      }),
    });

    const executeAppControl = buildSharedAppControlDispatcher({
      chatUi,
      getLastCommand: () => lastEquivalentCommand,
      getLastReply: () => lastAssistantReply,
      resetSessionStats: () => {
        sessionTokens = 0;
        localSavedCount = 0;
      },
    });

    try {
      chatUi.printHeader();
      if (executionMode === 'turbo') {
        showOneTimeTurboNotice(globalOpts, c, chatUi);
      }
      try {
        const resumeHint = db.getResumableJobHint();
        if (resumeHint) {
          chatUi.onStatus(
            `↻ Interrupted: ${resumeHint.label} · resume via ${resumeHint.command || 'mirrorgram download run'}`
          );
        }
      } catch {
        // Ignore local hint lookup errors
      }
      showOneTimePrivacyNote(globalOpts, c, chatUi);

      while (true) {
        const input = await chatUi.readPrompt();
        if (input.type === 'exit') {
          chatUi.onStatus('Goodbye.');
          break;
        }

        if (input.type === 'slash') {
          const cmd = input.command.toLowerCase();
          const argText = input.raw.slice(input.command.length).trim();
          const control = getAppControlBySlash(cmd);
          if (!control) {
            chatUi.onStatus(`Unknown command "${cmd}". Type /help for available commands.`);
            continue;
          }
          const ctrlParams: Record<string, unknown> = {};
          if (argText) {
            if (control.id === 'mode') ctrlParams.mode = argText;
            else if (control.id === 'theme') ctrlParams.theme = argText;
            else if (control.id === 'model') ctrlParams.model = argText;
          }
          const res = await executeAppControl(control.id, ctrlParams, {
            source: 'slash',
            interactive: true,
          });
          if (res.exit) {
            chatUi.onStatus(res.message);
            break;
          }
          if (res.manual) {
            break;
          }
          if (!res.ok) {
            chatUi.onError(res.message);
          } else if (control.id === 'clear') {
            chatUi.onAssistantMessage(res.message, {
              localFastPath: true,
              totalTokens: 0,
            });
          } else if (control.id !== 'help' && control.id !== 'status') {
            chatUi.onStatus(res.message);
          }
          continue;
        }

        // Persist non-sensitive redacted user prompt only (never AI replies or OTPs)
        if (historyEnabled) {
          try {
            db.addPromptHistory(input.text);
          } catch {
            // Non-fatal
          }
        }

        // Standard prompt submission (hard error boundary keeps chat alive across ALL errors)
        chatUi.onUserMessage(input.text);
        let reqToRun = input.text;
        let turnToolCalls = 0;
        let turnLlmCalls = 0;
        let turnTokensUsed = 0;
        let turnRetriedTokens = 0;
        const turnReadCache = new Map<string, CachedReadToolResult>();
        const turnPeerAliases = new Map<string, string>();
        const turnExcludedModels = new Set<string>();
        while (reqToRun) {
          let outcome: AgentRequestOutcome;
          try {
            outcome = await runSingleAgentRequest({
              userRequest: reqToRun,
              aiConfig: activeAiConfig,
              sessionMemory,
              executionMode,
              globalOpts,
              interactive: true,
              maxTurns,
              pool,
              c,
              chatUi,
              pinnedAccount,
              initialToolCalls: turnToolCalls,
              initialLlmCalls: turnLlmCalls,
              initialTokens: turnTokensUsed,
              initialRetriedTokens: turnRetriedTokens,
              readCache: turnReadCache,
              peerAliasMap: turnPeerAliases,
              excludedModels: turnExcludedModels.size > 0 ? Array.from(turnExcludedModels) : undefined,
              onAppControl: executeAppControl,
              onEquivalentCommand: (eqCmd) => {
                lastEquivalentCommand = eqCmd;
              },
              onAssistantReply: (replyText) => {
                lastAssistantReply = replyText;
              },
              onActiveModelChange: (modelId) => {
                if (activeAiConfig.modelMode === 'auto' && modelId && modelId !== activeAiConfig.chat.model) {
                  activeAiConfig = {
                    ...activeAiConfig,
                    chat: { ...activeAiConfig.chat, model: modelId },
                  };
                }
              },
              onTurnUsage: ({ tokens, localFastPath }) => {
                sessionTokens += tokens;
                if (localFastPath) localSavedCount++;
              },
            });
          } catch (err) {
            if (err instanceof CliCancelledError) {
              chatUi.onStatus('Cancelled.');
              break;
            }
            const caughtPrereq = isMissingPrerequisiteError(err, 'continue');
            if (caughtPrereq) {
              if (!sessionMemory.getPendingIntent()) {
                sessionMemory.setPendingIntent({
                  request: reqToRun,
                  actionLabel: caughtPrereq.actionLabel,
                  missingKey: caughtPrereq.key,
                });
              }
              const nextReq = await handleChatPrerequisiteRemediation({
                err: caughtPrereq,
                sessionMemory,
                chatUi,
                executionMode,
                dryRun: globalOpts.dryRun,
                runSubcommand: async (argv) => {
                  const { createCliProgram } = await import('../../cli.ts');
                  const subProg = createCliProgram(['node', 'mirrorgram', ...argv]);
                  await subProg.parseAsync(['node', 'mirrorgram', ...argv]);
                },
                onConfigChanged: () => {
                  activeAiConfig = resolveAiConfig({
                    configPath: globalOpts.configPath,
                    ignoreConfig: globalOpts.ignoreConfig,
                  });
                },
              });
              if (nextReq) {
                reqToRun = nextReq;
                continue;
              }
              break;
            }
            const safeErr = redactText(err instanceof Error ? err.message : String(err));
            outcome = { status: 'error', reason: safeErr };
          }

          if (typeof outcome.toolCallsMade === 'number') {
            turnToolCalls = Math.max(turnToolCalls, outcome.toolCallsMade);
          }
          if (typeof outcome.llmCallsMade === 'number') {
            turnLlmCalls = Math.max(turnLlmCalls, outcome.llmCallsMade);
          }
          if (typeof outcome.tokensUsed === 'number') {
            turnTokensUsed = Math.max(turnTokensUsed, outcome.tokensUsed);
          }
          if (typeof outcome.retriedTokens === 'number') {
            turnRetriedTokens = Math.max(turnRetriedTokens, outcome.retriedTokens);
          }

          if (outcome.exit) {
            pendingManualRedirect = false;
            return;
          }
          if (outcome.manual || pendingManualRedirect) break;

          if (outcome.status === 'missing_prerequisite' && outcome.missingPrerequisite) {
            if (!sessionMemory.getPendingIntent()) {
              sessionMemory.setPendingIntent({
                request: reqToRun,
                actionLabel: outcome.missingPrerequisite.actionLabel,
                missingKey: outcome.missingPrerequisite.key,
              });
            }
            const nextReq = await handleChatPrerequisiteRemediation({
              err: outcome.missingPrerequisite,
              sessionMemory,
              chatUi,
              executionMode,
              dryRun: globalOpts.dryRun,
              runSubcommand: async (argv) => {
                const { createCliProgram } = await import('../../cli.ts');
                const subProg = createCliProgram(['node', 'mirrorgram', ...argv]);
                await subProg.parseAsync(['node', 'mirrorgram', ...argv]);
              },
              onConfigChanged: () => {
                activeAiConfig = resolveAiConfig({
                  configPath: globalOpts.configPath,
                  ignoreConfig: globalOpts.ignoreConfig,
                });
              },
            });
            if (nextReq) {
              reqToRun = nextReq;
              continue;
            }
            break;
          }

          if (outcome.status !== 'error' && outcome.status !== 'max_turns') break;

          const rawReason = outcome.reason || 'Gemini could not complete this request.';
          const classified = classifyExecutionError(rawReason);
          const displayReason =
            classified.kind === 'ai_or_network'
              ? rawReason
              : `${classified.explanation}\nNext step: ${classified.nextStep}`;
          chatUi.onError(displayReason);
          const menu = buildErrorRecoveryOptions(outcome, { modelMode: activeAiConfig.modelMode });
          const recovery = await chatUi.askChoice({
            title: 'How would you like to continue?',
            options: menu.options,
            allowCustom: false,
            defaultIndex: 0,
          });
          if (recovery.type !== 'selected') break;
          const actionId = menu.ids[recovery.index];
          if (actionId === 'cancel' || !actionId) break;
          if (actionId === 'partial') {
            const summaryText =
              outcome.partialSummary ||
              'No tool results were gathered before reaching the step limit.';
            chatUi.onAssistantMessage(summaryText, { localFastPath: true, totalTokens: 0 });
            lastAssistantReply = summaryText;
            break;
          }
          if (actionId === 'scan_range') {
            reqToRun = `Use msg.scan_range ONCE (do not loop msg.read) to answer: ${input.text}`;
            turnToolCalls = 0;
            turnLlmCalls = 0;
            continue;
          }
          if (actionId === 'relay_retry') {
            reqToRun = `Source restricts forwarding (noforwards). Do NOT use native-only forwarding; use protected-content download & re-upload relay (backup.run with relay_only:true or msg.forward with relay_fallback:true) to complete: ${input.text}`;
            turnToolCalls = 0;
            turnLlmCalls = 0;
            continue;
          }
          if (actionId === 'download_local') {
            reqToRun = `Source restricts forwarding (noforwards). Ask the user where to save the files locally and download them instead of forwarding: ${input.text}`;
            turnToolCalls = 0;
            turnLlmCalls = 0;
            continue;
          }
          if (actionId === 'retry') {
            continue;
          }
          const reason = rawReason;
          if (actionId === 'switch_auto') {
            if (activeAiConfig.chat.model) {
              turnExcludedModels.add(activeAiConfig.chat.model);
            }
            try {
              const msg = await switchToAutoMode(reason);
              chatUi.onStatus(msg);
            } catch (err) {
              chatUi.onError(err instanceof Error ? err.message : String(err));
            }
            continue;
          }
          if (actionId === 'change_model') {
            try {
              await chatUi.withSuspendedRawMode(() =>
                runChangeGeminiModel({ globalOpts, interactive: true, c })
              );
              activeAiConfig = resolveAiConfig({
                configPath: globalOpts.configPath,
                ignoreConfig: globalOpts.ignoreConfig,
              });
            } catch (err) {
              if (!(err instanceof CliCancelledError)) {
                chatUi.onError(err instanceof Error ? err.message : String(err));
              }
            }
            continue;
          }
          if (actionId === 'manual') {
            pendingManualRedirect = true;
            reqToRun = '';
            break;
          }
        }
        if (pendingManualRedirect) break;
      }
    } finally {
      chatUi.close();
      await Promise.allSettled(
        Array.from(pool.values()).map((client) => forceDisconnectTelegramClient(client))
      );
      pool.clear();
    }
    return;
  }

  // Fallback path: one-shot (`mirrorgram do "..."`), --json, --dry-run, or non-TTY / TERM=dumb
  showOneTimePrivacyNote(globalOpts, c);

  const continuousMode = !initialRequest && interactive;
  let currentRequest = initialRequest;

  if (!currentRequest) {
    if (!interactive) {
      throw new CliExitError(
        'Provide a natural-language request, e.g. `mirrorgram do "download videos from Course Vault into ./videos"`.',
        2
      );
    }
    const typed = await p.text({
      message: 'What would you like MirrorGram to do?',
      placeholder: 'e.g. download videos from "Course Vault" from #10 to #35 into ./lectures',
    });
    if (p.isCancel(typed) || !String(typed || '').trim()) {
      throw new CliCancelledError('AI Assistant cancelled.');
    }
    currentRequest = String(typed).trim();
  }

  const fallbackAppControl = buildSharedAppControlDispatcher({
    getLastCommand: () => '',
    getLastReply: () => '',
    resetSessionStats: () => {
      sessionTokens = 0;
      localSavedCount = 0;
    },
  });

  try {
    await runAgentSessionWithRecovery({
      initialRequest: currentRequest,
      continuousMode,
      interactive,
      runTurn: (req) =>
        runSingleAgentRequest({
          userRequest: req,
          aiConfig: activeAiConfig,
          sessionMemory,
          executionMode,
          globalOpts,
          interactive,
          maxTurns,
          pool,
          c,
          pinnedAccount,
          onAppControl: fallbackAppControl,
        }),
      onErrorDisplay: (reason) => {
        clearActiveProgress();
        const classified = classifyExecutionError(reason);
        p.log.error(
          classified.kind === 'ai_or_network'
            ? reason
            : `${classified.explanation}\nNext step: ${classified.nextStep}`
        );
      },
      pickRecovery: async (reason) => {
        const picked = await p.select({
          message: 'How would you like to continue?',
          options: buildAiFailureRecoveryOptions({ modelMode: activeAiConfig.modelMode, reason }),
        });
        if (p.isCancel(picked)) return 'exit';
        return picked as AiFailureRecoveryChoice;
      },
      switchAuto: async (reason) => {
        const msg = await switchToAutoMode(reason);
        writeLog(globalOpts, 'success', msg);
      },
      refreshModels: async () => {
        db.resetAiModelHealth();
        const models = await withSpinner(
          'Refreshing Gemini text models...',
          () =>
            getCachedOrFetchTextModels(activeAiConfig.chat.apiKey, {
              forceRefresh: true,
              baseUrl: activeAiConfig.chat.baseUrl,
            }),
          { json: globalOpts.json, color: globalOpts.color }
        );
        const ranked = rankModelsForAuto(models, 'routing');
        if (ranked.length > 0 && activeAiConfig.modelMode === 'auto') {
          setActiveAutoModel(ranked[0].id);
        }
        activeAiConfig = resolveAiConfig({
          configPath: globalOpts.configPath,
          ignoreConfig: globalOpts.ignoreConfig,
        });
        writeLog(globalOpts, 'success', `Refreshed ${models.length} text model(s) and cleared cooldowns.`);
      },
      switchModel: async () => {
        await runChangeGeminiModel({ globalOpts, interactive: true, c });
        activeAiConfig = resolveAiConfig({
          configPath: globalOpts.configPath,
          ignoreConfig: globalOpts.ignoreConfig,
        });
      },
      onManualRedirect: () => {
        pendingManualRedirect = true;
      },
      promptNextRequest: async () => {
        const next = await p.text({
          message: 'Anything else? (enter request, /clear to reset memory, or Enter to exit)',
          placeholder: 'Press Enter to return',
        });
        if (p.isCancel(next)) return null;
        return String(next || '').trim() || null;
      },
    });
  } finally {
    await Promise.allSettled(
      Array.from(pool.values()).map((client) => forceDisconnectTelegramClient(client))
    );
    pool.clear();
  }
}
