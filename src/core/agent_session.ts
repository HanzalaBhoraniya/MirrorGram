import { redactText } from '../../server/paths.ts';
import type { Stage2ConfirmPlanDecision } from './agent_router.ts';
import type { PrerequisiteKey } from './prerequisites.ts';

export interface PendingIntent {
  request: string;
  actionLabel: string;
  missingKey: PrerequisiteKey;
}

export interface LastIntent {
  request: string;
  domains: string[];
  actionLabel?: string;
}

const AFFIRMATIVE_FOLLOW_UP_RE =
  /^(?:(?:yeah+|yep+|yup+|yes+|sure+|ok(?:ay)?|alright|please|pls|go\s+ahead|do\s+it|do\s+that|let'?s\s+do\s+it|proceed|continue|sounds?\s+good|help\s+me(?:\s+(?:in|with)\s+(?:that|it|this))?|walk\s+me\s+through(?:\s+(?:it|that))?|set\s+it\s+up|start\s+it|run\s+it)[,!.?\s]*)+$/i;

/**
 * Detects short affirmative follow-ups like "yeah", "help me in that", "do it", "go ahead".
 */
export function isAffirmativeFollowUp(input: string): boolean {
  const clean = String(input || '').trim();
  if (!clean || clean.length > 64) return false;
  return AFFIRMATIVE_FOLLOW_UP_RE.test(clean);
}

export const MAX_SESSION_EXCHANGES = 6;
export const MAX_SESSION_TOKENS = 450;
export const MAX_USER_TURN_CHARS = 180;
export const MAX_ASSISTANT_TURN_CHARS = 220;
export const MAX_TOKEN_TURNS = 10;

export interface TurnTokenBreakdown {
  inTokens: number;
  cachedTokens: number;
  thinkTokens: number;
  outTokens: number;
  totalTokens: number;
  retriedTokens: number;
  calls: number;
  model?: string;
  label?: string;
  localFastPath?: boolean;
}

export interface SessionMemoryTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface SessionFacts {
  lastChannel?: { id: string; title: string };
  lastPeer?: { id: string; title: string; username?: string | null; type?: string };
  lastMessageIds?: number[];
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
  private _pendingIntent: PendingIntent | null = null;
  private _lastIntent: LastIntent | null = null;
  private _tokenTurns: TurnTokenBreakdown[] = [];

  get turns(): readonly SessionMemoryTurn[] {
    return this._turns;
  }

  get facts(): Readonly<SessionFacts> {
    return this._facts;
  }

  get tokenTurns(): readonly TurnTokenBreakdown[] {
    return this._tokenTurns;
  }

  recordTokenTurn(entry: Partial<TurnTokenBreakdown>): void {
    const clean: TurnTokenBreakdown = {
      inTokens: Math.max(0, Math.round(Number(entry.inTokens) || 0)),
      cachedTokens: Math.max(0, Math.round(Number(entry.cachedTokens) || 0)),
      thinkTokens: Math.max(0, Math.round(Number(entry.thinkTokens) || 0)),
      outTokens: Math.max(0, Math.round(Number(entry.outTokens) || 0)),
      totalTokens: Math.max(0, Math.round(Number(entry.totalTokens) || 0)),
      retriedTokens: Math.max(0, Math.round(Number(entry.retriedTokens) || 0)),
      calls: Math.max(0, Math.round(Number(entry.calls) || 0)),
      ...(entry.model ? { model: sanitizeAndClamp(String(entry.model), 64) } : {}),
      ...(entry.label ? { label: sanitizeAndClamp(String(entry.label), 48) } : {}),
      ...(entry.localFastPath ? { localFastPath: true } : {}),
    };
    this._tokenTurns.push(clean);
    if (this._tokenTurns.length > MAX_TOKEN_TURNS) {
      this._tokenTurns.splice(0, this._tokenTurns.length - MAX_TOKEN_TURNS);
    }
  }

  getLastTokenTurn(): TurnTokenBreakdown | null {
    if (this._tokenTurns.length === 0) return null;
    return { ...this._tokenTurns[this._tokenTurns.length - 1] };
  }

  getTokenTotals(): TurnTokenBreakdown {
    return this._tokenTurns.reduce<TurnTokenBreakdown>(
      (acc, t) => ({
        inTokens: acc.inTokens + t.inTokens,
        cachedTokens: acc.cachedTokens + t.cachedTokens,
        thinkTokens: acc.thinkTokens + t.thinkTokens,
        outTokens: acc.outTokens + t.outTokens,
        totalTokens: acc.totalTokens + t.totalTokens,
        retriedTokens: acc.retriedTokens + t.retriedTokens,
        calls: acc.calls + t.calls,
      }),
      {
        inTokens: 0,
        cachedTokens: 0,
        thinkTokens: 0,
        outTokens: 0,
        totalTokens: 0,
        retriedTokens: 0,
        calls: 0,
      }
    );
  }

  formatTokensReport(sessionOverride?: { sessionTokens?: number; localSavedCount?: number }): string {
    const fmt = (n: number) => Math.max(0, Math.round(n)).toLocaleString('en-US');
    const formatLine = (prefix: string, t: TurnTokenBreakdown): string => {
      const retryPart = t.retriedTokens > 0 ? ` (+${fmt(t.retriedTokens)} retried)` : '';
      return `${prefix}: ${fmt(t.totalTokens)} tok (in: ${fmt(t.inTokens)} · cached: ${fmt(t.cachedTokens)} · think: ${fmt(t.thinkTokens)} · out: ${fmt(t.outTokens)} · calls: ${t.calls})${retryPart}`;
    };

    const last = this.getLastTokenTurn();
    const totals = this.getTokenTotals();
    const lines: string[] = [];

    if (!last) {
      const totalSess = sessionOverride?.sessionTokens ?? 0;
      const localPart =
        sessionOverride?.localSavedCount && sessionOverride.localSavedCount > 0
          ? ` (${sessionOverride.localSavedCount} local)`
          : '';
      lines.push(
        `Last turn: 0 tok (in: 0 · cached: 0 · think: 0 · out: 0 · calls: 0)`
      );
      lines.push(
        `Session total: ${fmt(totalSess)} tok${localPart} · no LLM turns recorded yet.`
      );
      return lines.join('\n');
    }

    lines.push(formatLine('Last turn', last));
    const localSuffix =
      sessionOverride?.localSavedCount && sessionOverride.localSavedCount > 0
        ? ` · ${sessionOverride.localSavedCount} local`
        : '';
    lines.push(
      formatLine(`Session (last ${this._tokenTurns.length} turn${this._tokenTurns.length === 1 ? '' : 's'})`, totals) +
        localSuffix
    );
    return lines.join('\n');
  }

  setPendingIntent(intent: PendingIntent): void {
    const cleanReq = redactText(String(intent.request || '')).trim();
    if (!cleanReq) return;
    this._pendingIntent = {
      request: cleanReq,
      actionLabel: sanitizeAndClamp(String(intent.actionLabel || 'continue'), 80),
      missingKey: intent.missingKey,
    };
  }

  getPendingIntent(): PendingIntent | null {
    return this._pendingIntent ? { ...this._pendingIntent } : null;
  }

  clearPendingIntent(): void {
    this._pendingIntent = null;
  }

  setLastIntent(intent: LastIntent): void {
    const cleanReq = redactText(String(intent.request || '')).trim();
    if (!cleanReq) return;
    this._lastIntent = {
      request: cleanReq,
      domains: Array.isArray(intent.domains) ? intent.domains.slice(0, 3) : [],
      actionLabel: intent.actionLabel
        ? sanitizeAndClamp(String(intent.actionLabel), 80)
        : undefined,
    };
  }

  getLastIntent(): LastIntent | null {
    return this._lastIntent
      ? {
          request: this._lastIntent.request,
          domains: [...this._lastIntent.domains],
          actionLabel: this._lastIntent.actionLabel,
        }
      : null;
  }

  clearLastIntent(): void {
    this._lastIntent = null;
  }

  isEmpty(): boolean {
    return this._turns.length === 0 && Object.keys(this._facts).length === 0;
  }

  clear(): void {
    this._turns = [];
    this._facts = {};
    this._pendingIntent = null;
    this._lastIntent = null;
    this._tokenTurns = [];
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
    if (patch.lastPeer && patch.lastPeer.id !== undefined) {
      const id = redactText(String(patch.lastPeer.id)).trim();
      const title = sanitizeAndClamp(String(patch.lastPeer.title || id), 80);
      if (id && !id.startsWith('$step')) {
        this._facts.lastPeer = {
          id,
          title: title || id,
          username: patch.lastPeer.username
            ? sanitizeAndClamp(String(patch.lastPeer.username), 40)
            : null,
          type: patch.lastPeer.type ? sanitizeAndClamp(String(patch.lastPeer.type), 20) : undefined,
        };
      }
    }
    if (Array.isArray(patch.lastMessageIds)) {
      const cleaned = patch.lastMessageIds
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0)
        .slice(0, 10);
      if (cleaned.length > 0) {
        this._facts.lastMessageIds = cleaned;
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

    // Peer extraction (chat.resolve / msg.* / chat.*)
    const peerIdVal = resObj.peerId ?? resObj.peer_id ?? (typeof resObj.peer === 'string' ? resObj.peer : undefined);
    if (peerIdVal !== undefined && peerIdVal !== null && String(peerIdVal).trim()) {
      const pid = String(peerIdVal).trim();
      if (!pid.startsWith('$step')) {
        patch.lastPeer = {
          id: pid,
          title: String(resObj.title || argObj.query || argObj.peer || argObj.to || pid),
          username: typeof resObj.username === 'string' ? resObj.username : null,
          type: typeof resObj.type === 'string' ? resObj.type : undefined,
        };
      }
    } else if (isPlainObject(resObj.peer) && (resObj.peer.peerId ?? resObj.peer.id) !== undefined) {
      const pid = String(resObj.peer.peerId ?? resObj.peer.id).trim();
      if (pid && !pid.startsWith('$step')) {
        patch.lastPeer = {
          id: pid,
          title: String(resObj.peer.title || pid),
          username: typeof resObj.peer.username === 'string' ? resObj.peer.username : null,
          type: typeof resObj.peer.type === 'string' ? resObj.peer.type : undefined,
        };
      }
    }

    // Message ID extraction
    const extractedIds: number[] = [];
    if (Array.isArray(resObj.ids)) {
      for (const id of resObj.ids) {
        const n = Number(id);
        if (Number.isInteger(n) && n > 0) extractedIds.push(n);
      }
    } else if (typeof resObj.id === 'number' && Number.isInteger(resObj.id) && resObj.id > 0) {
      extractedIds.push(resObj.id);
    } else if (Array.isArray(resObj.messages)) {
      for (const m of resObj.messages) {
        if (isPlainObject(m) && typeof m.id === 'number' && Number.isInteger(m.id) && m.id > 0) {
          extractedIds.push(m.id);
        }
      }
    } else if (Array.isArray(argObj.ids)) {
      for (const id of argObj.ids) {
        const n = Number(id);
        if (Number.isInteger(n) && n > 0) extractedIds.push(n);
      }
    } else if (typeof argObj.id === 'number' && Number.isInteger(argObj.id) && argObj.id > 0) {
      extractedIds.push(argObj.id);
    }
    if (extractedIds.length > 0) {
      patch.lastMessageIds = extractedIds.slice(0, 10);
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
      if (typeof ch === 'string' && ch.trim() && !ch.trim().startsWith('$step')) {
        const existing = this._facts.lastChannel;
        const reuseTitle =
          existing && (existing.id === ch.trim() || existing.title === ch.trim())
            ? existing.title
            : ch.trim();
        patch.lastChannel = { id: ch.trim(), title: reuseTitle };
      }

      const peerCand = p.peer ?? p.to ?? p.from ?? p.chat;
      if (typeof peerCand === 'string' && peerCand.trim() && !peerCand.trim().startsWith('$step')) {
        const pid = peerCand.trim();
        const existing = this._facts.lastPeer;
        patch.lastPeer = {
          id: pid,
          title: existing && (existing.id === pid || existing.title === pid) ? existing.title : pid,
          username: existing && existing.id === pid ? existing.username : null,
          type: existing && existing.id === pid ? existing.type : undefined,
        };
      }

      if (Array.isArray(p.ids)) {
        const ids = p.ids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
        if (ids.length > 0) patch.lastMessageIds = ids.slice(0, 10);
      } else if (typeof p.id === 'number' && Number.isInteger(p.id) && p.id > 0) {
        patch.lastMessageIds = [p.id];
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
    if (this._facts.lastPeer) {
      const { id, title, username } = this._facts.lastPeer;
      const handle = username ? ` @${username.replace(/^@+/, '')}` : '';
      parts.push(
        title && title !== id
          ? `lastPeer=${title}${handle} (${id})`
          : `lastPeer=${id}${handle}`
      );
    }
    if (this._facts.lastMessageIds && this._facts.lastMessageIds.length > 0) {
      parts.push(`lastMessageIds=[${this._facts.lastMessageIds.slice(0, 6).join(',')}]`);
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
