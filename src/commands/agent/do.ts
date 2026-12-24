import * as p from '@clack/prompts';
import type { Command } from 'commander';
import readline from 'readline';
import type { TelegramClient } from 'telegram';
import { getActionByName } from '../../core/action_registry.ts';
import {
  runAgentErrorRecovery,
  runTwoStageAgentLoop,
} from '../../core/agent_loop.ts';
import {
  DEFAULT_MAX_AGENT_TURNS_V2,
  type Stage2AskUserDecision,
  type Stage2ConfirmPlanDecision,
  type ValidatedPlanStep,
} from '../../core/agent_router.ts';
import { resolveAiConfig, type ResolvedAiConfig } from '../../core/ai_client.ts';
import { db, initializeCoreStorage } from '../../core/db.ts';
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
import { runDownloadWithOptions } from '../download/run.ts';

export interface AgentCmdOptions {
  maxTurns?: string;
  model?: string;
  allowBeta?: boolean;
}

const CUSTOM_OPTION_VALUE = '__mg_custom__';
const PRIVACY_SETTING_KEY = 'ai.privacy_note_shown';

function parseMaxTurns(raw: string | undefined): number {
  if (!raw || !raw.trim()) return DEFAULT_MAX_AGENT_TURNS_V2;
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1 || n > 20) {
    throw new CliExitError('--max-turns must be an integer between 1 and 20.', 2);
  }
  return n;
}

function isLikelyDownloadRequest(text: string): boolean {
  return /\b(download|save|fetch|grab|video|videos|range|folder|dir|mp4|mkv)\b/i.test(text);
}

function buildMissingKeyMessage(): string {
  return 'No Gemini API key is configured yet. Run `mirrorgram ai setup` to connect Gemini and enable AI Assistant mode.';
}

function showOneTimePrivacyNote(globalOpts: GlobalCliOptions, c: Colorizer): void {
  if (globalOpts.json) return;
  try {
    if (db.getAiSetting(PRIVACY_SETTING_KEY) === '1') return;
    writeLog(
      globalOpts,
      'info',
      c.dim(
        'Privacy note: Google AI Studio free-tier prompts outside the EU/UK/EEA may be used by Google to improve its products. Secrets (api_hash, StringSession, OTP, 2FA, AIza keys) are never sent.'
      )
    );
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
      step.status === 'beta'
        ? c.yellow(`[beta/${step.riskTier}]`)
        : c.dim(`[${step.riskTier}]`);
    lines.push(`  Step ${i + 1}  : ${c.cyan(step.tool)} ${badge}`);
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
  allowBeta: boolean;
  aiConfig: ResolvedAiConfig;
  pool: Map<string, TelegramClient>;
  onPreflightCaptured: (pf: DownloadPreflightResult) => void;
  c: Colorizer;
  confirmStep?: (message: string, defaultValue: boolean) => Promise<boolean>;
}

/**
 * Executes a validated Stage-2 confirm_plan enforcing risk-tier guardrails:
 * - Tier 2 (`confirm`, core): runs after confirmation (or immediately when `-y` was set).
 * - Tier 3 (`beta`): runs a mandatory `dryRun: true` preview first.
 * - Destructive (`riskTier === 'destructive'`): IGNORES `-y/--yes` in AI mode and requires
 *   explicit interactive confirmation after previewing.
 */
export async function executeValidatedPlanSteps(
  opts: ExecutePlanOptions
): Promise<{ ok: boolean; executed: string[]; skipped: string[]; blocked?: string }> {
  const { plan, globalOpts, interactive, allowBeta, pool, aiConfig, c } = opts;
  const executed: string[] = [];
  const skipped: string[] = [];

  const askConfirm =
    opts.confirmStep ??
    (async (message: string, initialValue: boolean) => {
      if (!interactive) return false;
      const ok = await p.confirm({ message, initialValue });
      return !p.isCancel(ok) && Boolean(ok);
    });

  for (const step of plan.steps) {
    const action = getActionByName(step.tool);
    if (!action) {
      throw new CliExitError(`Refusing unknown action "${step.tool}".`, 2);
    }
    if (action.status === 'beta' && !allowBeta) {
      return {
        ok: false,
        executed,
        skipped,
        blocked: `Experimental (beta) action "${action.name}" is disabled without --allow-beta. Direct dry-run command: ${step.equivalent_command}`,
      };
    }

    // Tier 3 (beta) mandatory dry-run preview first
    if (action.status === 'beta') {
      if (!globalOpts.json) {
        writeLog(globalOpts, 'info', `${c.yellow('[beta preview]')} Running dry-run preview for ${action.name}...`);
      }
      await action.run(step.params, {
        globalOpts,
        dryRun: true,
        pool,
        onPreflightCaptured: opts.onPreflightCaptured,
      });

      if (action.riskTier === 'destructive') {
        if (!interactive) {
          skipped.push(action.name);
          return {
            ok: false,
            executed,
            skipped,
            blocked: `Destructive beta action "${action.name}" ignores --yes inside AI mode and requires interactive confirmation after dry-run preview.`,
          };
        }
        const proceed = await askConfirm(
          `Dry-run preview complete for destructive action "${action.name}". Execute for real now?`,
          false
        );
        if (!proceed) {
          skipped.push(action.name);
          return { ok: false, executed, skipped };
        }
      }
    }

    // Run download actions with sanitized error recovery support
    if (action.name === 'download.range' || action.name === 'download.filtered') {
      const mutableParams: Record<string, unknown> = { ...step.params };
      let stepDone = false;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await action.run(mutableParams, {
            globalOpts,
            dryRun: false,
            pool,
            onPreflightCaptured: opts.onPreflightCaptured,
          });
          executed.push(action.name);
          stepDone = true;
          break;
        } catch (err) {
          if (err instanceof CliCancelledError) throw err;
          if (!interactive || globalOpts.json || attempt >= 1) throw err;

          const recovery = await runAgentErrorRecovery({
            err,
            stateSummary: {
              action: action.name,
              channel: mutableParams.channel,
              from: mutableParams.from,
              to: mutableParams.to,
              dir: mutableParams.dir,
            },
            config: aiConfig,
          });
          if (recovery.decision.type === 'abort') {
            writeLog(globalOpts, 'warn', recovery.decision.reason);
            return { ok: false, executed, skipped };
          }
          const choice = await askUserInteractive(recovery.decision, globalOpts);
          if (!choice || /\b(stop|cancel|exit|abort|quit)\b/i.test(choice)) {
            writeLog(globalOpts, 'warn', 'Stopped safely. Any completed .part blocks are preserved.');
            return { ok: false, executed, skipped };
          }
          if (/\bfolder|dir\b/i.test(choice) && !/^(retry|wait)/i.test(choice)) {
            const newDir = await p.text({
              message: 'Enter new destination folder:',
              initialValue: String(mutableParams.dir || './Downloads'),
            });
            if (p.isCancel(newDir) || !String(newDir || '').trim()) {
              writeLog(globalOpts, 'warn', 'Stopped safely.');
              return { ok: false, executed, skipped };
            }
            mutableParams.dir = String(newDir).trim();
          }
          writeLog(globalOpts, 'info', 'Retrying with updated recovery settings...');
        }
      }
      if (!stepDone) return { ok: false, executed, skipped };
      continue;
    }

    await action.run(step.params, {
      globalOpts,
      dryRun: false,
      pool,
      onPreflightCaptured: opts.onPreflightCaptured,
    });
    executed.push(action.name);
  }

  return { ok: true, executed, skipped };
}

function planContainsDestructive(plan: Stage2ConfirmPlanDecision): boolean {
  return plan.steps.some((s: ValidatedPlanStep) => s.riskTier === 'destructive');
}

async function runSingleAgentRequest(params: {
  userRequest: string;
  aiConfig: ResolvedAiConfig;
  globalOpts: GlobalCliOptions;
  interactive: boolean;
  allowBeta: boolean;
  maxTurns: number;
  pool: Map<string, TelegramClient>;
  c: Colorizer;
}): Promise<void> {
  const { userRequest, aiConfig, globalOpts, interactive, allowBeta, maxTurns, pool, c } = params;
  let lastPreflight: DownloadPreflightResult | null = null;

  if (!globalOpts.json) {
    writeLog(
      globalOpts,
      'info',
      `AI Assistant (${c.cyan(aiConfig.chat.model)}) inspecting your request...`
    );
  }

  const result = await runTwoStageAgentLoop({
    userRequest,
    config: aiConfig,
    allowBeta,
    dryRun: globalOpts.dryRun,
    maxTurns,
    runReadTool: async (toolName, args) => {
      const def = getActionByName(toolName);
      if (!def || def.riskTier !== 'read') {
        throw new Error(`Disallowed read-only tool: ${toolName}`);
      }
      return def.run(args, {
        globalOpts,
        dryRun: globalOpts.dryRun,
        pool,
        onPreflightCaptured: (pf) => {
          lastPreflight = pf;
        },
      });
    },
    onThought: (summary, tool) => {
      writeLog(globalOpts, 'info', `${c.dim(`[${tool}]`)} ${summary}`);
    },
    askUser: async (decision) => askUserInteractive(decision, globalOpts),
    confirmPlan: async (plan) => {
      const hasDestructive = planContainsDestructive(plan);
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
          message: 'This plan includes beta/destructive step(s). Run dry-run preview first?',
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

  if (result.status === 'handoff' && result.handoff) {
    if (globalOpts.json) {
      emitJson({
        ok: true,
        status: 'handoff',
        command: result.handoff.command,
        reason: result.handoff.reason,
      });
      return;
    }
    writeLog(globalOpts, 'info', result.handoff.reason);
    writeLog(globalOpts, 'info', `Run locally: ${c.cyan(result.handoff.command)}`);
    const handoffArgv = parseHandoffArgv(result.handoff.command);
    if (interactive && handoffArgv) {
      const launchNow = await p.confirm({
        message: `Launch \`${result.handoff.command}\` directly now?`,
        initialValue: true,
      });
      if (!p.isCancel(launchNow) && launchNow) {
        const { createCliProgram } = await import('../../cli.ts');
        const subProg = createCliProgram(['node', 'mirrorgram', ...handoffArgv]);
        await subProg.parseAsync(['node', 'mirrorgram', ...handoffArgv]);
      }
    }
    return;
  }

  if (result.status === 'direct_reply') {
    if (globalOpts.json) {
      emitJson({ ok: true, status: 'direct_reply', message: result.directReply });
    } else {
      writeLog(globalOpts, 'info', result.directReply || 'No matching MirrorGram action found.');
    }
    return;
  }

  if (result.status === 'beta_blocked' && result.betaNotice) {
    if (globalOpts.json) {
      emitJson({
        ok: false,
        status: 'beta_blocked',
        action: result.betaNotice.actionName,
        dry_run_command: result.betaNotice.dryRunCommand,
        message: result.betaNotice.message,
      });
    } else {
      writeLog(globalOpts, 'warn', result.betaNotice.message);
      writeLog(
        globalOpts,
        'info',
        `Direct command: ${c.cyan(result.betaNotice.dryRunCommand)}`
      );
    }
    return;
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
        plan: result.plan,
        preflight: lastPreflight,
      });
    } else {
      process.stdout.write(
        `\n${renderPlanCard(result.plan, lastPreflight, c, '[dry-run] Proposed Plan')}\n\n`
      );
      writeLog(
        globalOpts,
        'success',
        '[dry-run] Plan prepared; no downloads or mutations executed.'
      );
    }
    return;
  }

  if (result.status !== 'confirmed' || !result.plan) {
    if (globalOpts.json) {
      emitJson({
        ok: result.status === 'cancelled' || result.status === 'aborted',
        status: result.status,
        domains: result.domains,
        reason: result.reason,
        turns_used: result.turnsUsed,
        tool_calls_made: result.toolCallsMade,
      });
    } else if (result.status === 'cancelled' || result.status === 'aborted') {
      writeLog(globalOpts, 'warn', result.reason || 'Operation cancelled.');
    } else {
      throw new CliExitError(result.reason || 'AI Assistant could not complete a plan.');
    }
    return;
  }

  const execOutcome = await executeValidatedPlanSteps({
    plan: result.plan,
    globalOpts,
    interactive,
    allowBeta,
    aiConfig,
    pool,
    onPreflightCaptured: (pf) => {
      lastPreflight = pf;
    },
    c,
  });

  if (execOutcome.blocked) {
    if (globalOpts.json) {
      emitJson({ ok: false, status: 'blocked', reason: execOutcome.blocked });
    } else {
      writeLog(globalOpts, 'warn', execOutcome.blocked);
    }
  } else if (globalOpts.json) {
    emitJson({
      ok: execOutcome.ok,
      status: execOutcome.ok ? 'executed' : 'cancelled',
      executed: execOutcome.executed,
      skipped: execOutcome.skipped,
      plan: result.plan,
    });
  }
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
  const allowBeta = Boolean(cmdOpts.allowBeta);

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

  const pool = new Map<string, TelegramClient>();
  try {
    while (currentRequest) {
      await runSingleAgentRequest({
        userRequest: currentRequest,
        aiConfig,
        globalOpts,
        interactive,
        allowBeta,
        maxTurns,
        pool,
        c,
      });

      if (!continuousMode) break;

      const next = await p.text({
        message: 'Anything else? (enter next request or press Enter to exit)',
        placeholder: 'Press Enter to return',
      });
      if (p.isCancel(next)) break;
      currentRequest = String(next || '').trim();
    }
  } finally {
    for (const client of pool.values()) {
      await client.disconnect().catch(() => {});
    }
  }
}
