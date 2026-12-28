import { createRequire } from 'module';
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
export const MAX_ARCHIVE_TURNS = 250;
export const MAX_ARCHIVE_BYTES = 1_000_000;
export const MAX_ARCHIVE_TURN_TEXT_CHARS = 1_600;
export const MAX_SESSION_ENTITIES = 250;
export const MAX_RECALL_TARGETED_TOKENS = 500;
export const MAX_RECALL_BROAD_TOKENS = 600;

export type SessionEntityKind =
  | 'link'
  | 'msg'
  | 'channel'
  | 'account'
  | 'file'
  | 'folder'
  | 'version';

export interface SessionArchiveTurn {
  turnIndex: number;
  timestamp: number;
  role: 'user' | 'assistant';
  text: string;
  toolSummaries?: string[];
}

export interface SessionEntityEntry {
  kind: SessionEntityKind;
  value: string;
  label?: string;
  tags: string[];
  turnIndex: number;
  lastSeenTurn: number;
  context?: string;
}

export interface SessionRecallParams {
  query?: string;
  kind?: 'all' | 'link' | 'msg' | 'channel' | 'file' | 'folder' | 'turn';
  limit?: number;
}

export interface SessionRecallResult {
  ok: true;
  mode: 'targeted' | 'recap';
  found: boolean;
  query: string;
  totalArchivedTurns: number;
  totalTrackedEntities: number;
  indexMode: 'fts5' | 'memory';
  matches: Array<{
    kind: SessionEntityKind;
    value: string;
    label?: string;
    tags: string[];
    turnIndex: number;
    context?: string;
  }>;
  turns: Array<{
    turnIndex: number;
    role: 'user' | 'assistant';
    text: string;
    toolSummaries?: string[];
  }>;
  recap?: {
    channels: string[];
    links: Array<{ value: string; turnIndex: number; tags: string[]; label?: string }>;
    messageIds: Array<{ value: string; turnIndex: number; tags: string[]; label?: string }>;
    files: Array<{ value: string; turnIndex: number; tags: string[] }>;
    folders: string[];
    versions: string[];
    accounts: string[];
    recentActions: string[];
  };
  note: string;
}

export interface SessionMemoryOptions {
  /** Force pure-TS fallback index instead of attempting bun:sqlite FTS5 (used in tests). */
  disableFts?: boolean;
}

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
  activeAccount?: string;
}

const RAW_TELEGRAM_PEER_ID_RE = /^-?\d{6,}$/;

function isRawNumericPeerId(value: string): boolean {
  return RAW_TELEGRAM_PEER_ID_RE.test(value.trim());
}

function isCanonicalAccountValue(value: string): boolean {
  const t = value.trim();
  if (!t) return false;
  return /^@[A-Za-z0-9_]{3,}$/.test(t) || /^\+?\d{5,}$/.test(t);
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

interface BunFtsDbLike {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    all(...params: unknown[]): Array<Record<string, unknown>>;
  };
  close(): void;
}

const ROLE_TAG_SYNONYMS: Record<string, string> = {
  start: 'start',
  starting: 'start',
  started: 'start',
  strt: 'start',
  first: 'start',
  frist: 'start',
  begin: 'start',
  beginning: 'start',
  opener: 'start',
  opening: 'start',
  intro: 'start',
  initial: 'start',
  thumbnail: 'thumbnail',
  thumnail: 'thumbnail',
  thumbnal: 'thumbnail',
  tumbnail: 'thumbnail',
  thumb: 'thumbnail',
  cover: 'thumbnail',
  banner: 'thumbnail',
  end: 'end',
  ending: 'end',
  endng: 'end',
  last: 'end',
  final: 'end',
  finl: 'end',
  finale: 'end',
  closing: 'end',
  conclusion: 'end',
  done: 'end',
  download: 'download',
  downlaod: 'download',
  dl: 'download',
  course: 'course',
  corse: 'course',
  academy: 'course',
  lecture: 'course',
  lesson: 'course',
  creator: 'creator',
  update: 'update',
  updt: 'update',
  upgrade: 'update',
  version: 'update',
  video: 'video',
  vidoe: 'video',
  mp4: 'video',
  pdf: 'pdf',
  post: 'post',
  link: 'link',
  channel: 'channel',
  channle: 'channel',
  backup: 'backup',
  export: 'export',
  catalog: 'catalog',
  folder: 'folder',
  dir: 'folder',
  memory: 'memory',
  memry: 'memory',
  previous: 'previous',
  prevous: 'previous',
  earlier: 'earlier',
  erlier: 'earlier',
};

const START_ROLE_TOKENS = new Set(['start', 'first', 'thumbnail']);
const END_ROLE_TOKENS = new Set(['end', 'last', 'final']);

const RECALL_STOPWORDS = new Set([
  'do', 'does', 'did', 'you', 'also', 'remember', 'recall', 'the', 'a', 'an',
  'is', 'was', 'were', 'are', 'be', 'been', 'being', 'what', 'which', 'who',
  'where', 'when', 'why', 'how', 'i', 'we', 'my', 'me', 'our', 'us', 'your',
  'of', 'for', 'to', 'in', 'on', 'at', 'by', 'from', 'with', 'about', 'into',
  'that', 'this', 'those', 'these', 'it', 'its', 'they', 'them', 'and', 'or',
  'but', 'if', 'not', 'no', 'any', 'all', 'some', 'tell', 'show', 'give',
  'find', 'get', 'can', 'could', 'would', 'should', 'please', 'pls', 'hey',
  'earlier', 'previous', 'prev', 'before', 'ago', 'back', 'session', 'chat', 'conversation',
  'discuss', 'discussed', 'talk', 'talked', 'say', 'said', 'ask', 'asked', 'shared', 'sent', 'mentioned', 'posted',
  'have', 'has', 'had', 'there', 'here', 'just', 'like', 'know', 'still',
  'link', 'url', 'post', 'message', 'msg', 'id', 'thing', 'things', 'one',
  'recap', 'summary', 'summarize', 'again', 'please',
]);

const BROAD_RECALL_RE =
  /^(?:(?:what(?:'s|\s+is|\s+are)?|tell\s+me|list|show|give\s+me|recap|summarize)\s+(?:all\s+|the\s+|everything\s+)?(?:things?\s+)?(?:you\s+remember|we\s+(?:discussed|talked\s+about|did)|this\s+(?:session|chat|conversation)|(?:of|from)\s+(?:this|our)\s+(?:session|chat|conversation)|i\s+(?:told|shared\s+with)\s+you)(?:\s+(?:of|from|in)\s+(?:this|our)\s+(?:session|chat|conversation))?|recap(?:\s+this\s+session)?|session\s+recap|what\s+do\s+you\s+remember(?:\s+(?:so\s+far|from\s+this\s+(?:session|chat|conversation)|of\s+this\s+(?:session|chat|conversation)))?)[!.?\s]*$/i;

const PREVIOUS_TURN_RECALL_RE =
  /\b(?:previous|prev|last|latest|earlier)\s+(?:message|msg|turn|question|reply|response|exchange|prompt)\b/i;

function isBunRuntime(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== 'undefined';
}

function tryOpenInMemoryFts5(): BunFtsDbLike | null {
  if (!isBunRuntime()) return null;
  try {
    const req = createRequire(import.meta.url);
    const mod = req('bun:sqlite') as { Database?: new (name: string) => BunFtsDbLike };
    if (!mod || typeof mod.Database !== 'function') return null;
    const memDb = new mod.Database(':memory:');
    const opts = memDb.prepare('PRAGMA compile_options').all();
    const hasFts5 = opts.some((row) =>
      Object.values(row).some((v) => String(v || '').toUpperCase().includes('ENABLE_FTS5'))
    );
    if (!hasFts5) {
      memDb.close();
      return null;
    }
    memDb.exec(
      'CREATE VIRTUAL TABLE archive_fts USING fts5(turn_index UNINDEXED, role UNINDEXED, body, tools)'
    );
    return memDb;
  } catch {
    return null;
  }
}

function normalizeToken(raw: string): string {
  const lower = String(raw || '').toLowerCase().replace(/^[^a-z0-9]+|[^a-z0-9.]+$/g, '');
  if (!lower) return '';
  return ROLE_TAG_SYNONYMS[lower] ?? lower;
}

function sanitizeFts5Query(tokens: readonly string[]): string {
  const safe: string[] = [];
  const seen = new Set<string>();
  for (const t of tokens) {
    const pieces = String(t || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((p) => p.length >= 2);
    for (const p of pieces) {
      if (seen.has(p)) continue;
      seen.add(p);
      safe.push(`"${p.replace(/"/g, '')}"`);
      if (safe.length >= 10) return safe.join(' OR ');
    }
  }
  return safe.join(' OR ');
}

function levenshteinBounded(a: string, b: string, maxDist: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  const m = a.length;
  const n = b.length;
  let prev = new Array<number>(n + 1);
  let curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      if (curr[j] < rowMin) rowMin = curr[j];
    }
    if (rowMin > maxDist) return maxDist + 1;
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

function fuzzyTokenEquals(queryTok: string, targetTok: string): boolean {
  if (!queryTok || !targetTok) return false;
  if (queryTok === targetTok) return true;
  const minLen = Math.min(queryTok.length, targetTok.length);
  if (minLen >= 5 && (queryTok.includes(targetTok) || targetTok.includes(queryTok))) {
    return true;
  }
  if (minLen >= 6) {
    const maxDist = minLen >= 9 ? 2 : 1;
    if (levenshteinBounded(queryTok, targetTok, maxDist) <= maxDist) return true;
  }
  return false;
}

function tokenizeForSearch(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const rawParts = String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9._-]+/);
  for (const part of rawParts) {
    const clean = part.replace(/^[._-]+|[._-]+$/g, '');
    if (clean.length < 2) continue;
    const norm = normalizeToken(clean);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
    if (clean !== norm && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function extractRoleTags(text: string): string[] {
  const tags = new Set<string>();
  const words = String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .filter(Boolean);
  for (const w of words) {
    const mapped = ROLE_TAG_SYNONYMS[w];
    if (mapped) tags.add(mapped);
    if (/^\d{1,4}\.$/.test(w)) tags.add(w);
  }
  return [...tags].slice(0, 8);
}

function extractShortLabel(text: string): string | undefined {
  const quoted = String(text || '').match(/["'“”]([^"'“”]{2,80})["'“”]/);
  if (quoted && quoted[1]) {
    const cleaned = sanitizeAndClamp(quoted[1], 72);
    if (cleaned) return cleaned;
  }
  const paren = String(text || '').match(/\(([^()]{3,72})\)/);
  if (paren && paren[1]) {
    const cleaned = sanitizeAndClamp(paren[1], 72);
    if (cleaned && !/^\d+\s*(?:local|tok|kb|mb|gb)/i.test(cleaned)) return cleaned;
  }
  return undefined;
}

function extractSubstantiveQueryTokens(rawQuery: string): {
  tokens: string[];
  rawIds: string[];
  rawUrls: string[];
  wantsStart: boolean;
  wantsEnd: boolean;
  hintKind?: SessionRecallParams['kind'];
} {
  const safe = redactText(String(rawQuery || '')).trim();
  const rawUrls = (safe.match(/https?:\/\/(?:t|telegram)\.me\/[^\s)"'<>]+/gi) || []).map((u) =>
    u.replace(/[.,;!?]+$/, '')
  );
  const rawIds = [...new Set((safe.match(/#(\d{2,10})\b/g) || []).map((s) => s.slice(1)))];
  const bareLongIds = safe.match(/\b\d{4,12}\b/g) || [];
  for (const id of bareLongIds) {
    if (!rawIds.includes(id)) rawIds.push(id);
  }

  let hintKind: SessionRecallParams['kind'] | undefined;
  const lower = safe.toLowerCase();
  if (/\b(?:links?|urls?)\b/.test(lower)) hintKind = 'link';
  else if (/\b(?:files?|videos?|pdfs?|mp4)\b/.test(lower)) hintKind = 'file';
  else if (/\b(?:channels?)\b/.test(lower)) hintKind = 'channel';
  else if (/\b(?:folders?|dirs?|directories|paths?)\b/.test(lower)) hintKind = 'folder';

  const parts = lower.split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    if (RECALL_STOPWORDS.has(part)) continue;
    const norm = normalizeToken(part);
    if (!norm || RECALL_STOPWORDS.has(norm)) continue;
    if (!seen.has(norm)) {
      seen.add(norm);
      tokens.push(norm);
    }
  }

  const wantsStart = tokens.some((t) => START_ROLE_TOKENS.has(t));
  const wantsEnd = tokens.some((t) => END_ROLE_TOKENS.has(t));

  return { tokens, rawIds, rawUrls, wantsStart, wantsEnd, hintKind };
}

function getEntityRolePolarity(tags: readonly string[]): 'start' | 'end' | 'both' | 'none' {
  const hasStart = tags.some((t) => START_ROLE_TOKENS.has(normalizeToken(t)));
  const hasEnd = tags.some((t) => END_ROLE_TOKENS.has(normalizeToken(t)));
  if (hasStart && hasEnd) return 'both';
  if (hasStart) return 'start';
  if (hasEnd) return 'end';
  return 'none';
}

/**
 * Three-tier, RAM-only conversation memory for one interactive `mirrorgram do` session:
 *  1) Hot window (`turns` + `facts`) sent on normal turns (<= 450 est. tokens).
 *  2) Cold full-session archive (`archiveTurns`, capped at 250 turns / ~1 MB RAM) indexed
 *     with in-memory FTS5+BM25 when available (pure-TS fallback otherwise).
 *  3) Append-only entity ledger (`entities`) capturing links, IDs, channels, files, folders,
 *     accounts, and versions with typo-tolerant role tags (never overwrites older entries).
 * Never persisted to SQLite; completely wiped on exit or `/clear`.
 */
export class SessionMemory {
  private _turns: SessionMemoryTurn[] = [];
  private _facts: SessionFacts = {};
  private _pendingIntent: PendingIntent | null = null;
  private _lastIntent: LastIntent | null = null;
  private _tokenTurns: TurnTokenBreakdown[] = [];

  private _archiveTurns: SessionArchiveTurn[] = [];
  private _archiveBytes = 0;
  private _exchangeCount = 0;
  private _entities: SessionEntityEntry[] = [];
  private _entityMap = new Map<string, SessionEntityEntry>();
  private _ftsDb: BunFtsDbLike | null = null;
  private _ftsDisabled = false;

  constructor(options: SessionMemoryOptions = {}) {
    this._ftsDisabled = Boolean(options.disableFts);
    if (!this._ftsDisabled) {
      this._ftsDb = tryOpenInMemoryFts5();
    }
  }

  get turns(): readonly SessionMemoryTurn[] {
    return this._turns;
  }

  get facts(): Readonly<SessionFacts> {
    return this._facts;
  }

  get tokenTurns(): readonly TurnTokenBreakdown[] {
    return this._tokenTurns;
  }

  get archiveTurns(): readonly SessionArchiveTurn[] {
    return this._archiveTurns;
  }

  get entities(): readonly SessionEntityEntry[] {
    return this._entities;
  }

  get indexMode(): 'fts5' | 'memory' {
    return this._ftsDb ? 'fts5' : 'memory';
  }

  get exchangeCount(): number {
    return this._exchangeCount;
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

  formatTokensReport(sessionOverride?: {
    sessionTokens?: number;
    localSavedCount?: number;
    usageToday?: {
      date_key: string;
      requests: number;
      prompt_tokens: number;
      output_tokens: number;
      thought_tokens: number;
      local_saved_requests: number;
      total_tokens: number;
    } | null;
  }): string {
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
        `Session total: ${fmt(totalSess)} tok${localPart} · no LLM turns in this session yet.`
      );
    } else {
      lines.push(formatLine('Last turn', last));
      const localSuffix =
        sessionOverride?.localSavedCount && sessionOverride.localSavedCount > 0
          ? ` · ${sessionOverride.localSavedCount} local`
          : '';
      lines.push(
        formatLine(`Session (last ${this._tokenTurns.length} turn${this._tokenTurns.length === 1 ? '' : 's'})`, totals) +
          localSuffix
      );
    }

    const today = sessionOverride?.usageToday;
    if (today) {
      lines.push(
        `Today (${today.date_key}, SQLite): ${fmt(today.total_tokens)} tok ` +
          `(in: ${fmt(today.prompt_tokens)} · out: ${fmt(today.output_tokens)} · think: ${fmt(today.thought_tokens)} · ` +
          `req: ${fmt(today.requests)} · ${fmt(today.local_saved_requests)} local)`
      );
    }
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
    this._archiveTurns = [];
    this._archiveBytes = 0;
    this._exchangeCount = 0;
    this._entities = [];
    this._entityMap.clear();
    if (this._ftsDb) {
      try {
        this._ftsDb.exec('DELETE FROM archive_fts');
      } catch {
        // Re-create cleanly if needed
      }
    }
  }

  /**
   * Trims only the hot prompt window (used by `/compact`), preserving the RAM-only
   * cold full-session archive and entity ledger so earlier links/IDs remain recallable.
   */
  compactHotWindow(): void {
    if (this._turns.length > 2) {
      this._turns = this._turns.slice(-2);
    }
    this.trimToBudget();
  }

  private upsertEntity(input: {
    kind: SessionEntityKind;
    value: string;
    label?: string;
    tags?: readonly string[];
    turnIndex: number;
    context?: string;
  }): void {
    const cleanValue = redactText(String(input.value || '')).trim();
    if (!cleanValue || cleanValue.startsWith('$step')) return;
    if (cleanValue.includes('<AI_KEY_REDACTED>') || cleanValue.includes('<SESSION_REDACTED>')) return;
    const key = `${input.kind}::${cleanValue.toLowerCase()}`;
    const incomingTags = (input.tags || []).map((t) => normalizeToken(t)).filter(Boolean);
    const cleanLabel = input.label ? sanitizeAndClamp(input.label, 80) : undefined;
    const cleanContext = input.context ? sanitizeAndClamp(input.context, 140) : undefined;

    const existing = this._entityMap.get(key);
    if (existing) {
      const merged = new Set(existing.tags);
      for (const t of incomingTags) merged.add(t);
      existing.tags = [...merged].slice(0, 12);
      if (!existing.label && cleanLabel) existing.label = cleanLabel;
      if (!existing.context && cleanContext) existing.context = cleanContext;
      existing.lastSeenTurn = Math.max(existing.lastSeenTurn, input.turnIndex);
      return;
    }

    const entry: SessionEntityEntry = {
      kind: input.kind,
      value: sanitizeAndClamp(cleanValue, 180),
      ...(cleanLabel ? { label: cleanLabel } : {}),
      tags: [...new Set(incomingTags)].slice(0, 12),
      turnIndex: input.turnIndex,
      lastSeenTurn: input.turnIndex,
      ...(cleanContext ? { context: cleanContext } : {}),
    };
    this._entities.push(entry);
    this._entityMap.set(key, entry);
    if (this._entities.length > MAX_SESSION_ENTITIES) {
      const evicted = this._entities.shift();
      if (evicted) {
        this._entityMap.delete(`${evicted.kind}::${evicted.value.toLowerCase()}`);
      }
    }
  }

  private extractAndAppendEntitiesFromText(rawText: string, turnIndex: number, extraTags: readonly string[] = []): void {
    const safe = redactText(String(rawText || '')).trim();
    if (!safe) return;
    const tags = [...new Set([...extractRoleTags(safe), ...extraTags])];
    const label = extractShortLabel(safe);
    const context = sanitizeAndClamp(safe, 140);

    // 1. t.me links + derived channel IDs / message IDs
    const tmeLinks = safe.match(/https?:\/\/(?:t|telegram)\.me\/[^\s)"'<>]+/gi) || [];
    for (const rawUrl of tmeLinks) {
      const url = rawUrl.replace(/[.,;!?]+$/, '');
      this.upsertEntity({ kind: 'link', value: url, label, tags, turnIndex, context });
      const priv = url.match(/\/c\/(\d+)\/(\d+)/i);
      if (priv) {
        const chId = `-100${priv[1]}`;
        this.upsertEntity({ kind: 'channel', value: chId, label, tags, turnIndex, context });
        this.upsertEntity({ kind: 'msg', value: `#${priv[2]}`, label, tags, turnIndex, context });
      } else {
        const pub = url.match(/\/(?:s\/)?([A-Za-z0-9_]{3,})\/(\d+)/i);
        if (pub) {
          this.upsertEntity({ kind: 'channel', value: `@${pub[1]}`, label, tags, turnIndex, context });
          this.upsertEntity({ kind: 'msg', value: `#${pub[2]}`, label, tags, turnIndex, context });
        }
      }
    }

    // 2. Explicit #message IDs
    const hashIds = safe.match(/#(\d{2,10})\b/g) || [];
    for (const hid of hashIds) {
      this.upsertEntity({ kind: 'msg', value: hid, label, tags, turnIndex, context });
    }

    // 3. Channel IDs (-100...)
    const chIds = safe.match(/-100\d{5,15}\b/g) || [];
    for (const cid of chIds) {
      this.upsertEntity({ kind: 'channel', value: cid, label, tags, turnIndex, context });
    }

    // 4. @handles (skip emails / redacted tokens)
    const handles = safe.match(/(^|[\s(])@([A-Za-z][A-Za-z0-9_]{3,31})\b/g) || [];
    for (const h of handles) {
      const clean = h.trim().replace(/^[(]+/, '');
      if (clean.startsWith('@')) {
        this.upsertEntity({ kind: 'link', value: clean, tags, turnIndex, context });
      }
    }

    // 5. Filenames (quoted or standalone with common media/doc extensions)
    const fileMatches =
      safe.match(
        /["']([^"'\n]{2,90}\.(?:mp4|mkv|webm|mov|pdf|zip|rar|7z|mp3|m4a|ogg|wav|jpg|jpeg|png|webp|tgs|json|ndjson|html|md))["']/gi
      ) || [];
    for (const rawF of fileMatches) {
      const cleaned = rawF.replace(/^["']|["']$/g, '').trim();
      if (cleaned) {
        this.upsertEntity({ kind: 'file', value: cleaned, tags, turnIndex, context });
      }
    }
    const bareFiles =
      safe.match(
        /\b([A-Za-z0-9._-]{2,64}\.(?:mp4|mkv|webm|mov|pdf|zip|rar|7z|mp3|m4a|ogg|wav|jpg|jpeg|png|webp|tgs|json|ndjson|html|md))\b/gi
      ) || [];
    for (const f of bareFiles) {
      if (!/tele_manager\.db/i.test(f)) {
        this.upsertEntity({ kind: 'file', value: f, tags, turnIndex, context });
      }
    }

    // 6. Local folder paths (./..., ~/..., C:\..., /path/to/dir) — exclude URLs
    const withoutUrls = safe.replace(/https?:\/\/\S+/gi, ' ');
    const folderMatches =
      withoutUrls.match(/(?:^|\s)((?:\.\.?\/|~\/|[A-Za-z]:\\)[A-Za-z0-9._/\\-]{2,90})/g) || [];
    for (const rawDir of folderMatches) {
      const dir = rawDir.trim().replace(/[.,;!?)]+$/, '');
      if (dir) {
        this.upsertEntity({ kind: 'folder', value: dir, tags, turnIndex, context });
      }
    }

    // 7. Update versions (v1.0.16, v1.0.17)
    const versions = safe.match(/\bv\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?\b/g) || [];
    for (const ver of versions) {
      this.upsertEntity({ kind: 'version', value: ver, tags: [...tags, 'update'], turnIndex, context });
    }
  }

  private appendArchiveEntry(entry: SessionArchiveTurn): void {
    const entryBytes = entry.text.length + (entry.toolSummaries?.join(' ').length ?? 0) + 48;
    this._archiveTurns.push(entry);
    this._archiveBytes += entryBytes;

    if (this._ftsDb) {
      try {
        this._ftsDb
          .prepare('INSERT INTO archive_fts (turn_index, role, body, tools) VALUES (?, ?, ?, ?)')
          .run(entry.turnIndex, entry.role, entry.text, (entry.toolSummaries || []).join(' '));
      } catch {
        // Fallback smoothly if FTS insert fails
      }
    }

    while (
      this._archiveTurns.length > MAX_ARCHIVE_TURNS ||
      (this._archiveBytes > MAX_ARCHIVE_BYTES && this._archiveTurns.length > 2)
    ) {
      const dropped = this._archiveTurns.shift();
      if (dropped) {
        this._archiveBytes = Math.max(
          0,
          this._archiveBytes - (dropped.text.length + (dropped.toolSummaries?.join(' ').length ?? 0) + 48)
        );
        if (this._ftsDb) {
          try {
            this._ftsDb
              .prepare('DELETE FROM archive_fts WHERE turn_index = ? AND role = ?')
              .run(dropped.turnIndex, dropped.role);
          } catch {
            // Non-fatal
          }
        }
      }
    }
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
    if (typeof patch.activeAccount === 'string' && isCanonicalAccountValue(patch.activeAccount)) {
      this._facts.activeAccount = sanitizeAndClamp(patch.activeAccount, 60);
    }
    this.trimToBudget();
  }

  recordTurn(
    userText: string,
    assistantText: string,
    meta?: { toolSummaries?: readonly string[]; skipArchive?: boolean }
  ): void {
    const rawSafeUser = redactText(String(userText || '')).replace(/\s+/g, ' ').trim();
    const rawSafeAssistant = redactText(String(assistantText || '')).replace(/\s+/g, ' ').trim();
    const cleanUser = sanitizeAndClamp(rawSafeUser, MAX_USER_TURN_CHARS);
    const cleanAssistant = sanitizeAndClamp(rawSafeAssistant, MAX_ASSISTANT_TURN_CHARS);
    if (!cleanUser && !cleanAssistant) return;

    this._turns.push({ role: 'user', text: cleanUser || '(empty)' });
    this._turns.push({ role: 'assistant', text: cleanAssistant || '(done)' });
    this.trimToBudget();

    if (meta?.skipArchive) return;
    this._exchangeCount++;
    const turnIdx = this._exchangeCount;
    const nowTs = Date.now();
    const cleanToolSummaries = Array.isArray(meta?.toolSummaries)
      ? meta.toolSummaries
          .map((s) => sanitizeAndClamp(String(s || ''), 160))
          .filter(Boolean)
          .slice(0, 6)
      : undefined;

    const archUser = sanitizeAndClamp(rawSafeUser || '(empty)', MAX_ARCHIVE_TURN_TEXT_CHARS);
    const archAssistant = sanitizeAndClamp(rawSafeAssistant || '(done)', MAX_ARCHIVE_TURN_TEXT_CHARS);

    this.appendArchiveEntry({
      turnIndex: turnIdx,
      timestamp: nowTs,
      role: 'user',
      text: archUser,
    });
    this.appendArchiveEntry({
      turnIndex: turnIdx,
      timestamp: nowTs,
      role: 'assistant',
      text: archAssistant,
      ...(cleanToolSummaries && cleanToolSummaries.length > 0
        ? { toolSummaries: cleanToolSummaries }
        : {}),
    });

    this.extractAndAppendEntitiesFromText(rawSafeUser, turnIdx);
    this.extractAndAppendEntitiesFromText(rawSafeAssistant, turnIdx);
    if (cleanToolSummaries) {
      for (const s of cleanToolSummaries) {
        this.extractAndAppendEntitiesFromText(s, turnIdx);
      }
    }
  }

  updateFactsFromToolResult(
    toolName: string,
    args: Record<string, unknown>,
    result: unknown
  ): void {
    const resObj = isPlainObject(result) ? result : {};
    const argObj = isPlainObject(args) ? args : {};
    const patch: Partial<SessionFacts> = {};

    // Channel extraction (never overwrite a real human title with a raw -100... ID)
    const directChannelId = resObj.channel_id ?? resObj.channelId ?? argObj.channel_id;
    const directChannelTitle = resObj.title ?? resObj.channel_title ?? resObj.channelTitle;
    if (directChannelId !== undefined && directChannelId !== null && String(directChannelId).trim()) {
      const cid = String(directChannelId).trim();
      const rawTitle = directChannelTitle ? String(directChannelTitle).trim() : '';
      const argCh = typeof argObj.channel === 'string' ? argObj.channel.trim() : '';
      const resolvedTitle =
        (rawTitle && !isRawNumericPeerId(rawTitle) ? rawTitle : null) ||
        (argCh && !isRawNumericPeerId(argCh) ? argCh : null) ||
        this.resolveChannelTitle(cid) ||
        cid;
      patch.lastChannel = { id: cid, title: resolvedTitle };
    } else if (isPlainObject(resObj.channel)) {
      const cid = resObj.channel.channel_id ?? resObj.channel.id;
      const ctitle = resObj.channel.title ?? resObj.channel.username ?? cid;
      if (cid !== undefined && cid !== null && String(cid).trim()) {
        const cidStr = String(cid).trim();
        const ctStr = ctitle ? String(ctitle).trim() : '';
        patch.lastChannel = {
          id: cidStr,
          title: (ctStr && !isRawNumericPeerId(ctStr) ? ctStr : null) || this.resolveChannelTitle(cidStr) || cidStr,
        };
      }
    } else if (typeof argObj.channel === 'string' && argObj.channel.trim()) {
      const ch = argObj.channel.trim();
      const rawTitle = directChannelTitle ? String(directChannelTitle).trim() : '';
      patch.lastChannel = {
        id: ch,
        title: (rawTitle && !isRawNumericPeerId(rawTitle) ? rawTitle : null) || this.resolveChannelTitle(ch) || ch,
      };
    } else if (toolName === 'channel.list' && Array.isArray(resObj.channels) && resObj.channels.length === 1) {
      const only = resObj.channels[0];
      if (isPlainObject(only) && (only.channel_id ?? only.id) !== undefined) {
        const oid = String(only.channel_id ?? only.id).trim();
        patch.lastChannel = { id: oid, title: String(only.title || only.username || oid) };
      }
    }

    // Peer extraction (chat.resolve / msg.* / chat.*)
    const peerIdVal = resObj.peerId ?? resObj.peer_id ?? (typeof resObj.peer === 'string' ? resObj.peer : undefined);
    if (peerIdVal !== undefined && peerIdVal !== null && String(peerIdVal).trim()) {
      const pid = String(peerIdVal).trim();
      if (!pid.startsWith('$step')) {
        const candidateTitle = String(resObj.title || argObj.query || argObj.peer || argObj.to || '').trim();
        const resolvedTitle =
          (candidateTitle && !isRawNumericPeerId(candidateTitle) ? candidateTitle : null) ||
          this.resolveChannelTitle(pid) ||
          pid;
        patch.lastPeer = {
          id: pid,
          title: resolvedTitle,
          username: typeof resObj.username === 'string' ? resObj.username : null,
          type: typeof resObj.type === 'string' ? resObj.type : undefined,
        };
        if (!patch.lastChannel && (toolName === 'msg.find_boundary' || toolName === 'msg.scan_range')) {
          patch.lastChannel = { id: pid, title: resolvedTitle };
        }
      }
    } else if (isPlainObject(resObj.peer) && (resObj.peer.peerId ?? resObj.peer.id) !== undefined) {
      const pid = String(resObj.peer.peerId ?? resObj.peer.id).trim();
      if (pid && !pid.startsWith('$step')) {
        const rawTitle = String(resObj.peer.title || '').trim();
        patch.lastPeer = {
          id: pid,
          title: (rawTitle && !isRawNumericPeerId(rawTitle) ? rawTitle : null) || this.resolveChannelTitle(pid) || pid,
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

    // Range extraction (including msg.find_boundary start_id/end_id)
    const range =
      parseRangeValue(argObj.from, argObj.to, argObj.range) ??
      parseRangeValue(resObj.from, resObj.to, resObj.range) ??
      parseRangeValue(resObj.start_id, resObj.end_id, undefined);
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

    // Account extraction (keep activeAccount strictly canonical: @username, phone, or numeric ID)
    const acctVal = resObj.account ?? argObj.account;
    if (typeof acctVal === 'string' && acctVal.trim()) {
      const trimmedAcct = acctVal.trim();
      patch.lastAccount = trimmedAcct;
      if (isCanonicalAccountValue(trimmedAcct)) {
        patch.activeAccount = trimmedAcct;
      }
    }

    if (toolName && !/^channel\.list$|^inbox\.unread$|^ai\.status$|^audit\./i.test(toolName)) {
      patch.lastAction = toolName;
    }

    if (Object.keys(patch).length > 0) {
      this.updateFacts(patch);
    }

    // Append to RAM-only entity ledger (never overwrites older entries; 0 LLM calls)
    const ledgerTurn = Math.max(1, this._exchangeCount + 1);
    const toolTags = extractRoleTags(toolName.replace(/\./g, ' '));
    if (patch.lastChannel) {
      this.upsertEntity({
        kind: 'channel',
        value: patch.lastChannel.id,
        label: patch.lastChannel.title !== patch.lastChannel.id ? patch.lastChannel.title : undefined,
        tags: toolTags,
        turnIndex: ledgerTurn,
      });
    }
    if (patch.lastPeer) {
      this.upsertEntity({
        kind: 'channel',
        value: patch.lastPeer.id,
        label: patch.lastPeer.title !== patch.lastPeer.id ? patch.lastPeer.title : undefined,
        tags: toolTags,
        turnIndex: ledgerTurn,
      });
      if (patch.lastPeer.username) {
        this.upsertEntity({
          kind: 'link',
          value: `@${patch.lastPeer.username.replace(/^@+/, '')}`,
          label: patch.lastPeer.title,
          tags: toolTags,
          turnIndex: ledgerTurn,
        });
      }
    }
    if (patch.lastMessageIds) {
      for (const id of patch.lastMessageIds.slice(0, 6)) {
        this.upsertEntity({
          kind: 'msg',
          value: `#${id}`,
          label: patch.lastPeer?.title || patch.lastChannel?.title,
          tags: toolTags,
          turnIndex: ledgerTurn,
        });
      }
    }
    if (patch.lastFolder) {
      this.upsertEntity({ kind: 'folder', value: patch.lastFolder, tags: toolTags, turnIndex: ledgerTurn });
    }
    if (patch.lastExportPath) {
      this.upsertEntity({ kind: 'file', value: patch.lastExportPath, tags: toolTags, turnIndex: ledgerTurn });
    }
    if (patch.lastAccount) {
      this.upsertEntity({ kind: 'account', value: patch.lastAccount, tags: toolTags, turnIndex: ledgerTurn });
    }
    if (typeof resObj.filename === 'string' && resObj.filename.trim()) {
      this.upsertEntity({
        kind: 'file',
        value: resObj.filename.trim(),
        tags: toolTags,
        turnIndex: ledgerTurn,
      });
    }
    if (typeof resObj.latest_version === 'string' && resObj.latest_version.trim()) {
      this.upsertEntity({
        kind: 'version',
        value: `v${resObj.latest_version.replace(/^v/i, '')}`,
        tags: ['update'],
        turnIndex: ledgerTurn,
      });
    }
  }

  resolveChannelTitle(idOrTitle: string | undefined | null): string | null {
    const target = String(idOrTitle || '').trim();
    if (!target) return null;
    const targetLower = target.toLowerCase();

    if (this._facts.lastChannel) {
      const { id, title } = this._facts.lastChannel;
      if (
        (id === target || id.toLowerCase() === targetLower) &&
        title &&
        !isRawNumericPeerId(title)
      ) {
        return title;
      }
    }
    if (this._facts.lastPeer) {
      const { id, title } = this._facts.lastPeer;
      if (
        (id === target || id.toLowerCase() === targetLower) &&
        title &&
        !isRawNumericPeerId(title)
      ) {
        return title;
      }
    }
    for (let i = this._entities.length - 1; i >= 0; i--) {
      const ent = this._entities[i];
      if (ent.kind !== 'channel') continue;
      if (
        (ent.value === target || ent.value.toLowerCase() === targetLower) &&
        ent.label &&
        !isRawNumericPeerId(ent.label)
      ) {
        return ent.label;
      }
    }
    if (!isRawNumericPeerId(target)) return target;
    return null;
  }

  updateFactsFromPlan(plan: Stage2ConfirmPlanDecision): void {
    for (const step of plan.steps) {
      const p = isPlainObject(step.params) ? step.params : {};
      const patch: Partial<SessionFacts> = { lastAction: step.tool };

      const ch = p.channel ?? p.source;
      if (typeof ch === 'string' && ch.trim() && !ch.trim().startsWith('$step')) {
        const chTrim = ch.trim();
        const resolvedTitle =
          (!isRawNumericPeerId(chTrim) ? chTrim : null) ||
          this.resolveChannelTitle(chTrim) ||
          chTrim;
        patch.lastChannel = { id: chTrim, title: resolvedTitle };
      }

      const peerCand = p.peer ?? p.to ?? p.from ?? p.chat;
      if (typeof peerCand === 'string' && peerCand.trim() && !peerCand.trim().startsWith('$step')) {
        const pid = peerCand.trim();
        if (!/^\d{1,7}$/.test(pid)) {
          const resolvedTitle =
            (!isRawNumericPeerId(pid) ? pid : null) ||
            this.resolveChannelTitle(pid) ||
            pid;
          const existing = this._facts.lastPeer;
          patch.lastPeer = {
            id: pid,
            title: resolvedTitle,
            username: existing && existing.id === pid ? existing.username : null,
            type: existing && existing.id === pid ? existing.type : undefined,
          };
        }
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
        const trimmedAcct = p.account.trim();
        patch.lastAccount = trimmedAcct;
        if (isCanonicalAccountValue(trimmedAcct)) {
          patch.activeAccount = trimmedAcct;
        }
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
    if (this._facts.activeAccount) {
      parts.push(`activeAccount=${this._facts.activeAccount}`);
    } else if (this._facts.lastAccount) {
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

  /**
   * On-demand recall across the append-only entity ledger and cold RAM archive.
   * Zero network calls, strictly token-capped (<= 500 targeted, <= 600 broad recap).
   */
  recall(params: SessionRecallParams = {}): SessionRecallResult {
    const rawQuery = redactText(String(params.query || '')).trim();
    const kind = params.kind ?? 'all';
    const limit = Math.max(1, Math.min(8, Math.round(Number(params.limit) || 5)));

    const isBroad = !rawQuery || BROAD_RECALL_RE.test(rawQuery);
    if (isBroad) {
      const recap = this.buildCompactRecap();
      const hasAny =
        this._archiveTurns.length > 0 || this._entities.length > 0;
      const result: SessionRecallResult = {
        ok: true,
        mode: 'recap',
        found: hasAny,
        query: rawQuery,
        totalArchivedTurns: this._exchangeCount,
        totalTrackedEntities: this._entities.length,
        indexMode: this.indexMode,
        matches: this._entities.slice(0, 8).map((e) => ({
          kind: e.kind,
          value: e.value,
          ...(e.label ? { label: e.label } : {}),
          tags: e.tags.slice(0, 4),
          turnIndex: e.turnIndex,
        })),
        turns: [],
        recap,
        note: hasAny
          ? 'Session recap from RAM-only archive. Match exact labels and turn numbers; never substitute unrelated links.'
          : 'No earlier turns or entities are recorded in this session yet.',
      };
      this.clampRecallToTokenBudget(result, MAX_RECALL_BROAD_TOKENS);
      return result;
    }

    const parsed = extractSubstantiveQueryTokens(rawQuery);
    const hasSpecificSignals =
      parsed.tokens.length > 0 || parsed.rawIds.length > 0 || parsed.rawUrls.length > 0;

    if (!hasSpecificSignals) {
      if (PREVIOUS_TURN_RECALL_RE.test(rawQuery) && this._archiveTurns.length > 0) {
        const latestTurnIdx = this._archiveTurns[this._archiveTurns.length - 1].turnIndex;
        const latestPair = this._archiveTurns
          .filter((t) => t.turnIndex === latestTurnIdx)
          .slice(-2)
          .map((turn) => ({
            turnIndex: turn.turnIndex,
            role: turn.role,
            text: sanitizeAndClamp(turn.text, 220),
            ...(turn.toolSummaries && turn.toolSummaries.length > 0
              ? { toolSummaries: turn.toolSummaries.slice(0, 2) }
              : {}),
          }));
        const result: SessionRecallResult = {
          ok: true,
          mode: 'targeted',
          found: latestPair.length > 0,
          query: rawQuery,
          totalArchivedTurns: this._exchangeCount,
          totalTrackedEntities: this._entities.length,
          indexMode: this.indexMode,
          matches: [],
          turns: latestPair,
          note: `Most recent archived exchange (turn ${latestTurnIdx}) from RAM-only session memory.`,
        };
        this.clampRecallToTokenBudget(result, MAX_RECALL_TARGETED_TOKENS);
        return result;
      }
      return {
        ok: true,
        mode: 'targeted',
        found: false,
        query: rawQuery,
        totalArchivedTurns: this._exchangeCount,
        totalTrackedEntities: this._entities.length,
        indexMode: this.indexMode,
        matches: [],
        turns: [],
        note: 'No specific matching item is recorded in this session.',
      };
    }

    // 1. Score entities deterministically with typo tolerance + strict anti-conflation polarity check
    const scoredEntities: Array<{ entry: SessionEntityEntry; score: number }> = [];
    for (const ent of this._entities) {
      if (kind !== 'all' && kind !== 'turn' && ent.kind !== kind) continue;

      const polarity = getEntityRolePolarity(ent.tags);
      if (parsed.wantsStart && !parsed.wantsEnd && polarity === 'end') continue;
      if (parsed.wantsEnd && !parsed.wantsStart && polarity === 'start') continue;

      let score = 0;
      const valLower = ent.value.toLowerCase();
      const entTokens = tokenizeForSearch(
        `${ent.value} ${ent.label || ''} ${ent.tags.join(' ')} ${ent.context || ''}`
      );
      const tagSet = new Set(ent.tags.map((t) => normalizeToken(t)));

      for (const u of parsed.rawUrls) {
        if (valLower.includes(u.toLowerCase()) || u.toLowerCase().includes(valLower)) {
          score += 50;
        }
      }
      for (const id of parsed.rawIds) {
        if (valLower === `#${id}` || valLower.endsWith(`/${id}`) || valLower === id) {
          score += 40;
        } else if (ent.context && ent.context.includes(id)) {
          score += 18;
        }
      }

      let substantiveMatches = 0;
      for (const qt of parsed.tokens) {
        if (tagSet.has(qt)) {
          score += 14;
          substantiveMatches++;
          continue;
        }
        if (entTokens.some((et) => fuzzyTokenEquals(qt, et))) {
          score += 9;
          substantiveMatches++;
        }
      }

      if (score === 0 || (parsed.rawUrls.length === 0 && parsed.rawIds.length === 0 && substantiveMatches === 0)) {
        continue;
      }

      if (parsed.hintKind && ent.kind === parsed.hintKind) score += 4;
      if (ent.kind === 'link' && !parsed.hintKind) score += 2;
      if (parsed.wantsStart && !parsed.wantsEnd && polarity === 'start') score += 10;
      if (parsed.wantsEnd && !parsed.wantsStart && polarity === 'end') score += 10;

      scoredEntities.push({ entry: ent, score });
    }

    scoredEntities.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.entry.turnIndex - b.entry.turnIndex;
    });

    const matches = scoredEntities.slice(0, limit).map(({ entry }) => ({
      kind: entry.kind,
      value: entry.value,
      ...(entry.label ? { label: entry.label } : {}),
      tags: entry.tags.slice(0, 5),
      turnIndex: entry.turnIndex,
      ...(entry.context ? { context: sanitizeAndClamp(entry.context, 120) } : {}),
    }));

    // 2. Search cold archive (FTS5+BM25 when available, pure-TS fallback otherwise)
    const matchedTurnIndices = new Set<number>();
    const ftsRanks = new Map<number, number>();
    if (this._ftsDb) {
      const ftsQuery = sanitizeFts5Query([
        ...parsed.tokens,
        ...parsed.rawIds,
        ...parsed.rawUrls.map((u) => u.replace(/https?:\/\//i, '')),
      ]);
      if (ftsQuery) {
        try {
          const rows = this._ftsDb
            .prepare(
              'SELECT turn_index, bm25(archive_fts) AS rank FROM archive_fts WHERE archive_fts MATCH ? ORDER BY rank LIMIT 12'
            )
            .all(ftsQuery);
          for (const row of rows) {
            const idx = Number(row.turn_index);
            if (Number.isInteger(idx) && idx > 0) {
              matchedTurnIndices.add(idx);
              ftsRanks.set(idx, Number(row.rank) || 0);
            }
          }
        } catch {
          // Graceful fallback to pure-TS scorer below
        }
      }
    }

    const scoredTurns: Array<{ turn: SessionArchiveTurn; score: number }> = [];
    for (const turn of this._archiveTurns) {
      const hay = `${turn.text} ${(turn.toolSummaries || []).join(' ')}`;
      const hayLower = hay.toLowerCase();
      const hayTags = extractRoleTags(hay);
      const polarity = getEntityRolePolarity(hayTags);

      if (parsed.wantsStart && !parsed.wantsEnd && polarity === 'end') continue;
      if (parsed.wantsEnd && !parsed.wantsStart && polarity === 'start') continue;

      let score = 0;
      let hit = false;
      for (const u of parsed.rawUrls) {
        if (hayLower.includes(u.toLowerCase())) {
          score += 30;
          hit = true;
        }
      }
      for (const id of parsed.rawIds) {
        if (hayLower.includes(id)) {
          score += 20;
          hit = true;
        }
      }
      const turnTokens = tokenizeForSearch(hay);
      for (const qt of parsed.tokens) {
        if (turnTokens.some((tt) => fuzzyTokenEquals(qt, tt))) {
          score += 8;
          hit = true;
        }
      }
      if (!hit && matchedTurnIndices.has(turn.turnIndex)) {
        // Require at least one real token/ID/URL overlap even when FTS5 returns a row
        continue;
      }
      if (score === 0) continue;
      if (matchedTurnIndices.has(turn.turnIndex)) {
        score += Math.max(0, 6 + Math.min(6, Math.abs(ftsRanks.get(turn.turnIndex) ?? 0)));
      }
      if (parsed.wantsStart && !parsed.wantsEnd && polarity === 'start') score += 8;
      if (parsed.wantsEnd && !parsed.wantsStart && polarity === 'end') score += 8;
      if (turn.role === 'user') score += 2;
      scoredTurns.push({ turn, score });
    }

    scoredTurns.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.turn.turnIndex - b.turn.turnIndex;
    });

    const turns = scoredTurns.slice(0, 2).map(({ turn }) => ({
      turnIndex: turn.turnIndex,
      role: turn.role,
      text: sanitizeAndClamp(turn.text, 220),
      ...(turn.toolSummaries && turn.toolSummaries.length > 0
        ? { toolSummaries: turn.toolSummaries.slice(0, 2) }
        : {}),
    }));

    const found = matches.length > 0 || turns.length > 0;
    const result: SessionRecallResult = {
      ok: true,
      mode: 'targeted',
      found,
      query: rawQuery,
      totalArchivedTurns: this._exchangeCount,
      totalTrackedEntities: this._entities.length,
      indexMode: this.indexMode,
      matches,
      turns,
      note: found
        ? 'Match the exact entity label and turn number. NEVER substitute an end/last link for a start/thumbnail/first link.'
        : 'No matching entry is recorded in this session.',
    };
    this.clampRecallToTokenBudget(result, MAX_RECALL_TARGETED_TOKENS);
    return result;
  }

  private buildCompactRecap(): NonNullable<SessionRecallResult['recap']> {
    const channels: string[] = [];
    const links: Array<{ value: string; turnIndex: number; tags: string[]; label?: string }> = [];
    const messageIds: Array<{ value: string; turnIndex: number; tags: string[]; label?: string }> = [];
    const files: Array<{ value: string; turnIndex: number; tags: string[] }> = [];
    const folders: string[] = [];
    const versions: string[] = [];
    const accounts: string[] = [];
    const recentActions: string[] = [];

    for (const e of this._entities) {
      if (e.kind === 'channel' && channels.length < 8) {
        channels.push(e.label ? `${e.label} (${e.value})` : e.value);
      } else if (e.kind === 'link' && links.length < 8) {
        links.push({
          value: e.value,
          turnIndex: e.turnIndex,
          tags: e.tags.slice(0, 3),
          ...(e.label ? { label: e.label } : {}),
        });
      } else if (e.kind === 'msg' && messageIds.length < 10) {
        messageIds.push({
          value: e.value,
          turnIndex: e.turnIndex,
          tags: e.tags.slice(0, 3),
          ...(e.label ? { label: e.label } : {}),
        });
      } else if (e.kind === 'file' && files.length < 6) {
        files.push({ value: e.value, turnIndex: e.turnIndex, tags: e.tags.slice(0, 3) });
      } else if (e.kind === 'folder' && folders.length < 5) {
        folders.push(e.value);
      } else if (e.kind === 'version' && versions.length < 5) {
        versions.push(e.value);
      } else if (e.kind === 'account' && accounts.length < 5) {
        accounts.push(e.value);
      }
    }

    for (let i = this._archiveTurns.length - 1; i >= 0 && recentActions.length < 5; i--) {
      const t = this._archiveTurns[i];
      if (t.toolSummaries) {
        for (const s of t.toolSummaries) {
          if (recentActions.length < 5 && !recentActions.includes(s)) {
            recentActions.push(s);
          }
        }
      }
    }

    return { channels, links, messageIds, files, folders, versions, accounts, recentActions };
  }

  private clampRecallToTokenBudget(result: SessionRecallResult, maxTokens: number): void {
    while (estimateTokens(JSON.stringify(result)) > maxTokens) {
      if (result.turns.length > 1) {
        result.turns.pop();
      } else if (result.matches.length > 2) {
        result.matches.pop();
      } else if (result.turns.length > 0 && result.turns[0].text.length > 90) {
        result.turns[0].text = `${result.turns[0].text.slice(0, 87)}...`;
      } else if (result.recap && result.recap.messageIds.length > 3) {
        result.recap.messageIds.pop();
      } else if (result.recap && result.recap.links.length > 3) {
        result.recap.links.pop();
      } else if (result.recap && result.recap.recentActions.length > 2) {
        result.recap.recentActions.pop();
      } else if (result.matches.some((m) => Boolean(m.context))) {
        for (const m of result.matches) delete m.context;
      } else {
        break;
      }
    }
  }

  formatMemoryReport(): string {
    const counts = new Map<SessionEntityKind, number>();
    for (const e of this._entities) {
      counts.set(e.kind, (counts.get(e.kind) ?? 0) + 1);
    }
    const lines = [
      `RAM-only SessionMemory (cleared on exit or /clear):`,
      `  Archived exchanges: ${this._exchangeCount} (max ${MAX_ARCHIVE_TURNS}, index: ${this.indexMode})`,
      `  Hot prompt window: ${Math.floor(this._turns.length / 2)} exchanges (~${this.estimatedTokens()} tok)`,
      `  Tracked entities: ${this._entities.length} (links: ${counts.get('link') ?? 0}, msgs: ${counts.get('msg') ?? 0}, channels: ${counts.get('channel') ?? 0}, files: ${counts.get('file') ?? 0}, folders: ${counts.get('folder') ?? 0}, versions: ${counts.get('version') ?? 0})`,
    ];
    const preview = this._entities
      .filter((e) => e.kind === 'link' || e.kind === 'msg' || e.kind === 'channel')
      .slice(0, 6);
    if (preview.length > 0) {
      lines.push('  Ledger preview:');
      for (const e of preview) {
        const tagText = e.tags.length > 0 ? ` [${e.tags.slice(0, 3).join(', ')}]` : '';
        const lblText = e.label ? ` — ${e.label}` : '';
        lines.push(`    • (turn ${e.turnIndex}) ${e.kind}: ${e.value}${tagText}${lblText}`);
      }
    }
    return lines.join('\n');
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
