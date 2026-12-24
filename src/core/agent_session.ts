import { redactText } from '../../server/paths.ts';
import type { Stage2ConfirmPlanDecision } from './agent_router.ts';

export const MAX_SESSION_EXCHANGES = 6;
export const MAX_SESSION_TOKENS = 450;
export const MAX_USER_TURN_CHARS = 180;
export const MAX_ASSISTANT_TURN_CHARS = 220;

export interface SessionMemoryTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface SessionFacts {
  lastChannel?: { id: string; title: string };
  lastRange?: { from: number; to: number };
  lastFolder?: string;
  lastExportPath?: string;
  lastAction?: string;
  lastAccount?: string;
}

const SESSION_RESET_RE = /^(?:\/clear|clear\s+memory|reset\s+chat|new\s+session)[!.?\s]*$/i;

/**
 * Returns true when the user typed a zero-token in-session memory reset command.
 */
export function isSessionResetCommand(input: string): boolean {
  const clean = String(input || '').trim();
  if (!clean) return false;
  return SESSION_RESET_RE.test(clean);
}

function sanitizeAndClamp(raw: string, maxChars: number): string {
  const clean = redactText(String(raw || ''))
    .replace(/\s+/g, ' ')
    .trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

function parseRangeValue(
  rawFrom: unknown,
  rawTo: unknown,
  rawRange: unknown
): { from: number; to: number } | null {
  const f = Number(rawFrom);
  const t = Number(rawTo);
  if (Number.isInteger(f) && Number.isInteger(t) && f > 0 && t > 0) {
    return { from: f, to: t };
  }
  if (typeof rawRange === 'string') {
    const m = rawRange.trim().match(/^#?(\d+)\s*(?:\.\.|-|–|to|:)\s*#?(\d+)$/i);
    if (m) {
      const a = Number(m[1]);
      const b = Number(m[2]);
      if (Number.isInteger(a) && Number.isInteger(b) && a > 0 && b > 0) {
        return { from: a, to: b };
      }
    }
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Lightweight, RAM-only conversation memory for one interactive `mirrorgram do` session.
 * Never persisted to SQLite; automatically discarded on exit or `/clear`.
 */
export class SessionMemory {
  private _turns: SessionMemoryTurn[] = [];
  private _facts: SessionFacts = {};

  get turns(): readonly SessionMemoryTurn[] {
    return this._turns;
  }

  get facts(): Readonly<SessionFacts> {
    return this._facts;
  }

  isEmpty(): boolean {
    return this._turns.length === 0 && Object.keys(this._facts).length === 0;
  }

  clear(): void {
    this._turns = [];
    this._facts = {};
  }

  estimatedTokens(): number {
    return estimateTokens(this.formatContextBlock());
  }

  updateFacts(patch: Partial<SessionFacts>): void {
    if (patch.lastChannel && patch.lastChannel.id !== undefined) {
      const id = redactText(String(patch.lastChannel.id)).trim();
      const title = sanitizeAndClamp(String(patch.lastChannel.title || id), 80);
      if (id) {
        this._facts.lastChannel = { id, title: title || id };
      }
    }
    if (patch.lastRange) {
      const from = Number(patch.lastRange.from);
      const to = Number(patch.lastRange.to);
      if (Number.isInteger(from) && Number.isInteger(to) && from > 0 && to > 0) {
        this._facts.lastRange = { from, to };
      }
    }
    if (typeof patch.lastFolder === 'string' && patch.lastFolder.trim()) {
      this._facts.lastFolder = sanitizeAndClamp(patch.lastFolder, 120);
    }
    if (typeof patch.lastExportPath === 'string' && patch.lastExportPath.trim()) {
      this._facts.lastExportPath = sanitizeAndClamp(patch.lastExportPath, 140);
    }
    if (typeof patch.lastAction === 'string' && patch.lastAction.trim()) {
      this._facts.lastAction = sanitizeAndClamp(patch.lastAction, 60);
    }
    if (typeof patch.lastAccount === 'string' && patch.lastAccount.trim()) {
      this._facts.lastAccount = sanitizeAndClamp(patch.lastAccount, 60);
    }
    this.trimToBudget();
  }

  recordTurn(userText: string, assistantText: string): void {
    const cleanUser = sanitizeAndClamp(userText, MAX_USER_TURN_CHARS);
    const cleanAssistant = sanitizeAndClamp(assistantText, MAX_ASSISTANT_TURN_CHARS);
    if (!cleanUser && !cleanAssistant) return;

    this._turns.push({ role: 'user', text: cleanUser || '(empty)' });
    this._turns.push({ role: 'assistant', text: cleanAssistant || '(done)' });
    this.trimToBudget();
  }

  updateFactsFromToolResult(
    toolName: string,
    args: Record<string, unknown>,
    result: unknown
  ): void {
    const resObj = isPlainObject(result) ? result : {};
    const argObj = isPlainObject(args) ? args : {};
    const patch: Partial<SessionFacts> = {};

    // Channel extraction
    const directChannelId = resObj.channel_id ?? resObj.channelId ?? argObj.channel_id;
    const directChannelTitle = resObj.title ?? resObj.channel_title ?? resObj.channelTitle;
    if (directChannelId !== undefined && directChannelId !== null && String(directChannelId).trim()) {
      patch.lastChannel = {
        id: String(directChannelId),
        title: String(directChannelTitle || argObj.channel || directChannelId),
      };
    } else if (isPlainObject(resObj.channel)) {
      const cid = resObj.channel.channel_id ?? resObj.channel.id;
      const ctitle = resObj.channel.title ?? resObj.channel.username ?? cid;
      if (cid !== undefined && cid !== null && String(cid).trim()) {
        patch.lastChannel = { id: String(cid), title: String(ctitle || cid) };
      }
    } else if (typeof argObj.channel === 'string' && argObj.channel.trim()) {
      patch.lastChannel = {
        id: argObj.channel.trim(),
        title: String(directChannelTitle || argObj.channel.trim()),
      };
    } else if (toolName === 'channel.list' && Array.isArray(resObj.channels) && resObj.channels.length === 1) {
      const only = resObj.channels[0];
      if (isPlainObject(only) && (only.channel_id ?? only.id) !== undefined) {
        const oid = String(only.channel_id ?? only.id);
        patch.lastChannel = { id: oid, title: String(only.title || only.username || oid) };
      }
    }

    // Range extraction
    const range =
      parseRangeValue(argObj.from, argObj.to, argObj.range) ??
      parseRangeValue(resObj.from, resObj.to, resObj.range);
    if (range) {
      patch.lastRange = range;
    }

    // Folder extraction
    const dirVal = argObj.dir ?? argObj.outputDir ?? resObj.dir ?? resObj.folder ?? resObj.outputDir;
    if (typeof dirVal === 'string' && dirVal.trim()) {
      patch.lastFolder = dirVal.trim();
    }

    // Export / output artifact path extraction
    const isExportOrCatalog = /^(?:export|catalog)\./i.test(toolName);
    const expVal =
      resObj.exportPath ??
      resObj.export_path ??
      resObj.output_path ??
      resObj.outputPath ??
      resObj.pdf_path ??
      resObj.pdfPath ??
      (isExportOrCatalog ? resObj.path ?? argObj.out ?? argObj.output : undefined);
    if (typeof expVal === 'string' && expVal.trim()) {
      patch.lastExportPath = expVal.trim();
    }

    // Account extraction
    const acctVal = argObj.account ?? resObj.account;
    if (typeof acctVal === 'string' && acctVal.trim()) {
      patch.lastAccount = acctVal.trim();
    }

    if (toolName && !/^channel\.list$|^inbox\.unread$|^ai\.status$|^audit\./i.test(toolName)) {
      patch.lastAction = toolName;
    }

    if (Object.keys(patch).length > 0) {
      this.updateFacts(patch);
    }
  }

  updateFactsFromPlan(plan: Stage2ConfirmPlanDecision): void {
    for (const step of plan.steps) {
      const p = isPlainObject(step.params) ? step.params : {};
      const patch: Partial<SessionFacts> = { lastAction: step.tool };

      const ch = p.channel ?? p.source;
      if (typeof ch === 'string' && ch.trim()) {
        const existing = this._facts.lastChannel;
        const reuseTitle =
          existing && (existing.id === ch.trim() || existing.title === ch.trim())
            ? existing.title
            : ch.trim();
        patch.lastChannel = { id: ch.trim(), title: reuseTitle };
      }

      const range = parseRangeValue(p.from, p.to, p.range);
      if (range) {
        patch.lastRange = range;
      }

      const dir = p.dir ?? p.outputDir ?? p.folder;
      if (typeof dir === 'string' && dir.trim()) {
        patch.lastFolder = dir.trim();
      }

      if (/^(?:export|catalog)\./i.test(step.tool)) {
        const exp = p.out ?? p.output ?? p.outputPath ?? p.path;
        if (typeof exp === 'string' && exp.trim()) {
          patch.lastExportPath = exp.trim();
        }
      }

      if (typeof p.account === 'string' && p.account.trim()) {
        patch.lastAccount = p.account.trim();
      }

      this.updateFacts(patch);
    }
  }

  formatFactsSummary(): string {
    const parts: string[] = [];
    if (this._facts.lastChannel) {
      const { id, title } = this._facts.lastChannel;
      parts.push(
        title && title !== id ? `lastChannel=${title} (${id})` : `lastChannel=${id}`
      );
    }
    if (this._facts.lastRange) {
      parts.push(`lastRange=${this._facts.lastRange.from}..${this._facts.lastRange.to}`);
    }
    if (this._facts.lastFolder) {
      parts.push(`lastFolder=${this._facts.lastFolder}`);
    }
    if (this._facts.lastExportPath) {
      parts.push(`lastExportPath=${this._facts.lastExportPath}`);
    }
    if (this._facts.lastAction) {
      parts.push(`lastAction=${this._facts.lastAction}`);
    }
    if (this._facts.lastAccount) {
      parts.push(`lastAccount=${this._facts.lastAccount}`);
    }
    return parts.join(', ');
  }

  formatContextBlock(): string {
    if (this.isEmpty()) return '';
    const lines: string[] = ['[SESSION CONTEXT]'];
    const factsLine = this.formatFactsSummary();
    if (factsLine) {
      lines.push(`Facts: ${factsLine}`);
    }
    for (const turn of this._turns) {
      lines.push(`${turn.role === 'user' ? 'U' : 'A'}: ${turn.text}`);
    }
    return lines.join('\n');
  }

  /**
   * Appends the compact `[SESSION CONTEXT]` block directly before the current user request
   * so static system instructions stay untouched at the top for prefix caching.
   */
  buildUserPromptWithContext(currentRequest: string): string {
    const safeRequest = redactText(String(currentRequest || '').trim());
    const ctx = this.formatContextBlock();
    if (!ctx) return safeRequest;
    return `${ctx}\n\nCurrent request: ${safeRequest}`;
  }

  private trimToBudget(): void {
    // Hard cap: max 6 completed exchanges (12 turns)
    while (this._turns.length > MAX_SESSION_EXCHANGES * 2) {
      this._turns.splice(0, 2);
    }
    // Token budget cap (~450 estimated tokens total including facts)
    while (this._turns.length > 0 && this.estimatedTokens() > MAX_SESSION_TOKENS) {
      this._turns.splice(0, 2);
    }
  }
}

export function createSessionMemory(): SessionMemory {
  return new SessionMemory();
}
