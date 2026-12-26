import * as p from '@clack/prompts';
import type { Command } from 'commander';
import readline from 'readline';
import type { TelegramClient } from 'telegram';
import { getActionByName } from '../../core/action_registry.ts';
import {
  resolveStepReferences,
  runAgentErrorRecovery,
  runTwoStageAgentLoop,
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

export function buildAiFailureRecoveryOptions(): Array<{
  value: AiFailureRecoveryChoice;
  label: string;
  hint: string;
}> {
  return [
    { value: 'retry', label: 'Retry request', hint: 'Try sending the same request again' },
    { value: 'switch_auto', label: 'Switch to Auto mode', hint: 'Auto-select fastest healthy model + failover' },
    { value: 'refresh_models', label: 'Refresh model list', hint: 'Re-fetch available text models & reset cooldowns' },
    { value: 'switch_model', label: 'Manual mode (pick model)', hint: 'Pin a specific Gemini model' },
    { value: 'manual', label: 'Browse Commands (Manual)', hint: 'Open the manual command menu' },
    { value: 'exit', label: 'Exit Assistant', hint: 'Leave AI Assistant mode' },
  ];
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
  missingPrerequisite?: MissingPrerequisiteError;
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

function buildGhostSuggestionFromFacts(facts: SessionMemory['facts']): string | null {
  if (!facts?.lastChannel?.title) return null;
  const title = facts.lastChannel.title;
  if (facts.lastAction === 'download.range' || facts.lastAction === 'download.filtered') {
    return `export "${title}" as PDF`;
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
    const mode = p.drop_author ? ' (copy without author)' : '';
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
  onTurnUsage?: (info: { tokens: number; localFastPath: boolean }) => void;
  onEquivalentCommand?: (cmd: string) => void;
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
    onTurnUsage,
    onEquivalentCommand,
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
            jsonMode: true,
            temperature: 0,
            maxTokens: 256,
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
            jsonMode: true,
            temperature: 0.1,
            maxTokens: 2048,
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
  if (result.activeModel && result.activeModel !== aiConfig.chat.model) {
    onActiveModelChange?.(result.activeModel);
  }
  onTurnUsage?.({
    tokens: turnTokens,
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
    if (globalOpts.json) {
      emitJson({
        ok: true,
        ...(globalOpts.dryRun ? { dry_run: true } : {}),
        status: 'direct_reply',
        local_fast_path: Boolean(result.localFastPath),
        tokens: result.usage?.totalTokens ?? 0,
        message: result.directReply,
      });
    } else if (chatUi) {
      chatUi.onAssistantMessage(result.directReply || 'No matching MirrorGram action found.', {
        localFastPath: result.localFastPath,
        totalTokens: result.usage?.totalTokens,
      });
    } else {
      process.stdout.write(`${result.directReply || 'No matching MirrorGram action found.'}\n`);
      emitTurnFooter({
        localFastPath: result.localFastPath,
        totalTokens: result.usage?.totalTokens,
        activeModel: result.activeModel,
        failoverFrom: result.failoverFrom,
      });
    }
    return { status: 'direct_reply' };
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
      return { status: 'error', reason };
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
    emitJson({
      ok: execOutcome.ok,
      ...(globalOpts.dryRun ? { dry_run: true } : {}),
      status: execOutcome.ok ? 'executed' : 'cancelled',
      executed: execOutcome.executed,
      skipped: execOutcome.skipped,
      tokens: result.usage?.totalTokens ?? 0,
      plan: result.plan,
    });
  } else if (chatUi) {
    if (execOutcome.ok) {
      chatUi.onAssistantMessage(`Completed: ${result.plan.summary}`, {
        totalTokens: result.usage?.totalTokens,
      });
    } else {
      chatUi.onStatus('Plan cancelled.');
    }
  } else {
    if (execOutcome.ok) {
      process.stdout.write(`Completed: ${result.plan.summary}\n`);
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
  return JSON.stringify(value, null, 2);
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

  if (useChatUi) {
    const historyEnabled = cmdOpts.history !== false;
    let savedTheme: ChatThemeMode = 'auto';
    let savedCompact: boolean | undefined;
    let initialHistory: string[] = [];
    let lastEquivalentCommand = '';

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
      getGhostSuggestion: () => buildGhostSuggestionFromFacts(sessionMemory.facts),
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
          if (cmd === '/exit' || cmd === '/quit') {
            chatUi.onStatus('Goodbye.');
            break;
          }
          if (cmd === '/help') {
            chatUi.printShortcutsCard();
            continue;
          }
          if (cmd === '/clear') {
            sessionMemory.clear();
            sessionTokens = 0;
            localSavedCount = 0;
            chatUi.onAssistantMessage('Session memory cleared.', {
              localFastPath: true,
              totalTokens: 0,
            });
            continue;
          }
          if (cmd === '/clear-history') {
            try {
              const removed = db.clearPromptHistory();
              chatUi.clearPromptHistoryMemory();
              chatUi.onStatus(`Cleared ${removed} saved prompt history item${removed === 1 ? '' : 's'}.`);
            } catch (err) {
              chatUi.onError(err instanceof Error ? err.message : String(err));
            }
            continue;
          }
          if (cmd === '/copy') {
            if (!lastEquivalentCommand) {
              chatUi.onStatus('No CLI command generated yet in this session.');
              continue;
            }
            const cp = chatUi.copyText(lastEquivalentCommand);
            chatUi.onStatus(
              cp.ok
                ? `Copied command: ${lastEquivalentCommand}`
                : `Command: ${lastEquivalentCommand}`
            );
            continue;
          }
          if (cmd === '/theme') {
            const requested = argText.toLowerCase();
            if (!requested) {
              const order: ChatThemeMode[] = ['auto', 'dark', 'light', 'high-contrast'];
              const next = order[(order.indexOf(chatUi.themeMode) + 1) % order.length];
              chatUi.setTheme(next);
              try { db.setAiSetting(UI_THEME_SETTING_KEY, next); } catch { /* ignore */ }
              chatUi.onStatus(`Theme set to: ${next}`);
              continue;
            }
            if (requested === 'auto' || requested === 'dark' || requested === 'light' || requested === 'high-contrast') {
              chatUi.setTheme(requested);
              try { db.setAiSetting(UI_THEME_SETTING_KEY, requested); } catch { /* ignore */ }
              chatUi.onStatus(`Theme set to: ${requested}`);
              continue;
            }
            chatUi.onStatus('Usage: /theme [auto|dark|light|high-contrast]');
            continue;
          }
          if (cmd === '/mode') {
            const requested = argText.toLowerCase();
            let nextMode: ExecutionMode | null = null;
            if (!requested) {
              const picked = await chatUi.askChoice({
                title: `Permission mode (current: ${formatExecutionModeLabel(executionMode, true)})`,
                options: [
                  'Ask — Prompt for local handoffs, changes & deletes (default)',
                  'Smart — Auto-run local handoffs & safe changes; confirm sends/deletes',
                  'Turbo — Run all actions, sends & deletes without asking',
                ],
                allowCustom: false,
                defaultIndex: executionMode === 'smart' ? 1 : executionMode === 'turbo' ? 2 : 0,
              });
              if (picked.type === 'selected') {
                nextMode = picked.index === 1 ? 'smart' : picked.index === 2 ? 'turbo' : 'ask';
              }
            } else if (isValidExecutionModeArg(requested)) {
              nextMode = requested;
            } else {
              chatUi.onStatus('Usage: /mode [ask|smart|turbo]');
            }
            if (nextMode) {
              executionMode = nextMode;
              try { db.setAiSetting(UI_EXECUTION_MODE_SETTING_KEY, nextMode); } catch { /* ignore */ }
              chatUi.onStatus(`Permission mode set to: ${formatExecutionModeLabel(nextMode, true)}`);
              if (nextMode === 'turbo') {
                showOneTimeTurboNotice(globalOpts, c, chatUi);
              }
            }
            continue;
          }
          if (cmd === '/compact') {
            const next = !chatUi.isCompact;
            chatUi.setCompact(next);
            try { db.setAiSetting(UI_COMPACT_SETTING_KEY, next ? '1' : '0'); } catch { /* ignore */ }
            chatUi.onStatus(next ? 'Compact density enabled.' : 'Standard density enabled.');
            continue;
          }
          if (cmd === '/manual') {
            pendingManualRedirect = true;
            break;
          }
          if (cmd === '/auto') {
            try {
              const msg = await switchToAutoMode();
              chatUi.onStatus(msg);
            } catch (err) {
              chatUi.onError(err instanceof Error ? err.message : String(err));
            }
            continue;
          }
          if (cmd === '/model') {
            try {
              await chatUi.withSuspendedRawMode(() =>
                runChangeGeminiModel({ globalOpts, interactive: true, c })
              );
              activeAiConfig = resolveAiConfig({
                configPath: globalOpts.configPath,
                ignoreConfig: globalOpts.ignoreConfig,
              });
              chatUi.onStatus(
                `Active model: ${activeAiConfig.modelMode === 'auto' ? `Auto · ${activeAiConfig.chat.model}` : activeAiConfig.chat.model}`
              );
            } catch (err) {
              if (!(err instanceof CliCancelledError)) {
                chatUi.onError(err instanceof Error ? err.message : String(err));
              }
            }
            continue;
          }
          if (cmd === '/status') {
            try {
              await chatUi.withSuspendedRawMode(() =>
                runGeminiStatusCheck({ cached: false, globalOpts, interactive: false, c })
              );
            } catch (err) {
              chatUi.onError(err instanceof Error ? err.message : String(err));
            }
            continue;
          }
          chatUi.onStatus(`Unknown command "${cmd}". Type /help for available commands.`);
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
              onEquivalentCommand: (eqCmd) => {
                lastEquivalentCommand = eqCmd;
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

          if (outcome.status !== 'error') break;

          const reason = outcome.reason || 'Gemini could not complete this request.';
          chatUi.onError(reason);
          const recovery = await chatUi.askChoice({
            title: 'How would you like to continue?',
            options: [
              'Retry',
              'Switch to Auto mode',
              'Change model',
              'Open Manual menu',
              'Cancel turn',
            ],
            allowCustom: false,
            defaultIndex: 0,
          });
          if (recovery.type !== 'selected' || recovery.index === 4) {
            break;
          }
          if (recovery.index === 0) {
            continue;
          }
          if (recovery.index === 1) {
            try {
              const msg = await switchToAutoMode(reason);
              chatUi.onStatus(msg);
            } catch (err) {
              chatUi.onError(err instanceof Error ? err.message : String(err));
            }
            continue;
          }
          if (recovery.index === 2) {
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
          if (recovery.index === 3) {
            pendingManualRedirect = true;
            reqToRun = '';
            break;
          }
        }
        if (pendingManualRedirect) break;
      }
    } finally {
      chatUi.close();
      for (const client of pool.values()) {
        await client.disconnect().catch(() => {});
      }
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
        }),
      onErrorDisplay: (reason) => {
        clearActiveProgress();
        p.log.error(reason);
      },
      pickRecovery: async () => {
        const picked = await p.select({
          message: 'How would you like to continue?',
          options: buildAiFailureRecoveryOptions(),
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
    for (const client of pool.values()) {
      await client.disconnect().catch(() => {});
    }
  }
}
