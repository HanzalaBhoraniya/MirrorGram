import type { ValidatedPlanStep } from './agent_router.ts';
import type { Stage2ConfirmPlanDecision } from './agent_router.ts';

export type ExecutionMode = 'ask' | 'smart' | 'turbo';

export const EXECUTION_MODES: readonly ExecutionMode[] = ['ask', 'smart', 'turbo'] as const;

export const UI_EXECUTION_MODE_SETTING_KEY = 'ui.execution_mode';
export const UI_TURBO_NOTICE_SETTING_KEY = 'ui.turbo_notice_shown';

export const TURBO_MODE_NOTICE =
  'Turbo mode ON: actions, sends, and deletes run without asking. Press Shift+Tab or /mode ask to revert.';

/**
 * Tier-2 actions that send outward messages or join external chats.
 * Always confirmed in `smart` mode; auto-run only in explicit `turbo` mode.
 */
export const OUTWARD_ACTION_NAMES: ReadonlySet<string> = new Set([
  'msg.send',
  'msg.forward',
  'schedule.add',
  'away.start',
  'chat.join',
]);

export function normalizeExecutionMode(raw: string | null | undefined): ExecutionMode {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'smart' || v === 'turbo' || v === 'ask') {
    return v;
  }
  return 'ask';
}

export function isValidExecutionModeArg(raw: string | null | undefined): raw is ExecutionMode {
  const v = String(raw || '').trim().toLowerCase();
  return v === 'ask' || v === 'smart' || v === 'turbo';
}

export function cycleExecutionMode(current: ExecutionMode): ExecutionMode {
  const idx = EXECUTION_MODES.indexOf(current);
  return EXECUTION_MODES[(idx + 1) % EXECUTION_MODES.length];
}

export function formatExecutionModeLabel(mode: ExecutionMode, unicode = true): string {
  if (mode === 'smart') return 'Smart';
  if (mode === 'turbo') return unicode ? '⚡ Turbo' : '! Turbo';
  return 'Ask';
}

export function isOutwardAction(toolName: string): boolean {
  return OUTWARD_ACTION_NAMES.has(toolName);
}

/**
 * Returns true if a local interactive handoff (e.g., `auth.login`, `ai.setup`)
 * requires a confirmation prompt under the given execution mode.
 */
export function shouldConfirmHandoff(mode: ExecutionMode, dryRun = false): boolean {
  if (dryRun) return false;
  return mode === 'ask';
}

/**
 * Returns true if a plan step requires confirmation before executing.
 * - `ask`: confirms Tier 2 (`confirm`) and Tier 3 (`destructive`).
 * - `smart`: auto-runs local/reversible Tier 2; confirms outward actions and Tier 3.
 * - `turbo`: executes all tiers without confirmation (dry-run is checked separately).
 */
export function shouldConfirmStep(step: Pick<ValidatedPlanStep, 'tool' | 'riskTier'>, mode: ExecutionMode): boolean {
  if (step.riskTier === 'read') return false;
  if (mode === 'turbo') return false;
  if (mode === 'ask') return true;
  // smart mode
  if (step.riskTier === 'destructive') return true;
  return isOutwardAction(step.tool);
}

export function shouldConfirmPlan(plan: Stage2ConfirmPlanDecision, mode: ExecutionMode): boolean {
  return plan.steps.some((step) => shouldConfirmStep(step, mode));
}

export function planNeedsDestructivePreview(plan: Stage2ConfirmPlanDecision, mode: ExecutionMode): boolean {
  if (mode === 'turbo') return false;
  return plan.steps.some((step) => step.riskTier === 'destructive');
}
