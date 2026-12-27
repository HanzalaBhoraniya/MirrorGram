import fs from 'fs';
import os from 'os';
import path from 'path';
import readline from 'readline';
import { redactText } from '../../server/paths.ts';
import { APP_CONTROLS } from './app_controls.ts';
import type { AiFailoverEvent } from './ai_client.ts';
import { formatExecutionModeLabel, type ExecutionMode } from './execution_mode.ts';
import {
  CREATOR_NAME,
  formatElapsed,
  stripAnsiText,
  truncatePlain,
  truncatePlainAscii,
  visibleLength,
} from './progress.ts';
import {
  copyToClipboard,
  disableBracketedPaste,
  enableBracketedPaste,
  getTerminalCaps,
  notifyDone,
  popKittyKeyboard,
  pushKittyKeyboard,
  registerGlobalRestore,
  resetTabTitle,
  setTabTitle,
  wrapSync,
  type TerminalCaps,
} from './terminal_caps.ts';

const ESC = '\x1b';
const BEL = '\x07';
const PASTE_START = `${ESC}[200~`;
const PASTE_END = `${ESC}[201~`;
const KITTY_SHIFT_ENTER = `${ESC}[13;2u`;
export const COLLAPSE_THRESHOLD_LINES = 15;
export const COLLAPSE_PREVIEW_LINES = 6;

export const THINKING_FRAMES_UNICODE = ['·', '✢', '✳', '✶', '✻', '✽'] as const;
export const THINKING_FRAMES_ASCII = ['|', '/', '-', '\\'] as const;
export const DOUBLE_CTRL_C_WINDOW_MS = 2000;
export const DOUBLE_ESC_WINDOW_MS = 800;

export interface SlashCommandDef {
  command: string;
  description: string;
}

export const SLASH_COMMANDS: readonly SlashCommandDef[] = APP_CONTROLS.map((ctrl) => ({
  command: ctrl.slashCommand,
  description: ctrl.slashDescription,
}));

export type ChatThemeMode = 'auto' | 'dark' | 'light' | 'high-contrast';

export interface ChannelCompletionItem {
  id: string;
  title: string;
  alias?: string;
}

export interface ChatUiStreamLike {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write: (chunk: string) => unknown;
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

export interface ChatUiInputLike {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (mode: boolean) => unknown;
  resume?: () => unknown;
  pause?: () => unknown;
  on: (event: string, listener: (...args: unknown[]) => void) => unknown;
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown;
}

export interface ChatRenderTheme {
  mode: ChatThemeMode;
  resolvedVariant: 'dark' | 'light' | 'high-contrast' | 'plain';
  color: boolean;
  trueColor: boolean;
  unicode: boolean;
  osc: boolean;
  cSky: string;
  cBold: string;
  cDim: string;
  cCode: string;
  cRuleActive: string;
  cRuleIdle: string;
  cUserBg: string;
  cOk: string;
  cWarn: string;
  cErr: string;
  cReset: string;
  gPrompt: string;
  gBullet: string;
  gBranch: string;
  gRule: string;
  gSep: string;
  gEllipsis: string;
  gArrow: string;
}

export interface ChatUiOptions {
  version: string;
  stdin?: ChatUiInputLike;
  stdout?: ChatUiStreamLike;
  color?: boolean;
  noAnim?: boolean;
  unicode?: boolean;
  osc?: boolean;
  theme?: ChatThemeMode;
  compact?: boolean;
  columns?: number;
  rows?: number;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  initialHistory?: string[];
  getStatusMeta?: () => ChatStatusMeta;
  getChannels?: () => ChannelCompletionItem[];
  getGhostSuggestion?: () => string | null;
  onCycleMode?: () => string | void;
}

export interface ChatStatusMeta {
  executionMode?: ExecutionMode;
  modelMode: 'auto' | 'manual';
  modelId: string;
  sessionTokens: number;
  localSavedCount: number;
}

export interface InlineChoiceParams {
  title: string;
  details?: string[];
  command?: string;
  warnings?: string[];
  options: string[];
  allowCustom?: boolean;
  defaultIndex?: number;
}

export type InlineChoiceResult =
  | { type: 'selected'; index: number; value: string }
  | { type: 'custom'; value: string }
  | { type: 'cancelled' };

export interface InlineConfirmPlanParams {
  summary: string;
  command: string;
  details?: string[];
  warnings?: string[];
  allowDryRun?: boolean;
  isDestructive?: boolean;
}

export interface AgentChatUiAdapter {
  onUserMessage?: (text: string) => void;
  onAssistantMessage?: (
    text: string,
    meta?: { localFastPath?: boolean; totalTokens?: number }
  ) => void;
  onToolStart?: (toolName: string, args: Record<string, unknown>) => void;
  onToolEnd?: (toolName: string, result: unknown) => void;
  onFailover?: (ev: AiFailoverEvent) => void;
  onStatus?: (text: string) => void;
  onError?: (text: string) => void;
  askChoice?: (params: InlineChoiceParams) => Promise<InlineChoiceResult>;
  confirmPlan?: (params: InlineConfirmPlanParams) => Promise<'run' | 'dry_run' | 'cancel'>;
}

export type ComposerReadResult =
  | { type: 'submit'; text: string }
  | { type: 'slash'; command: string; raw: string }
  | { type: 'exit' };

export interface ComposerSnapshot {
  buffer: string;
  cursor: number;
  focused: boolean;
  slashOpen: boolean;
  slashMatches: SlashCommandDef[];
  slashSelected: number;
  channelOpen?: boolean;
  channelMatches?: ChannelCompletionItem[];
  channelSelected?: number;
  ghostSuggestion?: string | null;
  compact?: boolean;
  hint?: string;
  statusMeta: ChatStatusMeta;
}

export function createChatTheme(opts: {
  mode?: ChatThemeMode;
  color?: boolean;
  unicode?: boolean;
  osc?: boolean;
  isTty?: boolean;
  env?: NodeJS.ProcessEnv;
}): ChatRenderTheme {
  const env = opts.env ?? process.env;
  const isTty = opts.isTty ?? Boolean(process.stdout.isTTY);
  const mode: ChatThemeMode = opts.mode ?? 'auto';
  const caps = getTerminalCaps(
    { isTTY: isTty },
    { env, color: opts.color, isTTY: isTty, utf8: opts.unicode, osc94: opts.osc }
  );
  const color = caps.color16;
  const trueColor = color && caps.truecolor;
  const unicode = opts.unicode ?? (isTty && env.TERM !== 'dumb' ? caps.utf8 : false);
  const osc = opts.osc ?? caps.osc94;

  const resolvedVariant: ChatRenderTheme['resolvedVariant'] = !color
    ? 'plain'
    : mode === 'high-contrast'
      ? 'high-contrast'
      : mode === 'light' || (mode === 'auto' && caps.isLightBg)
        ? 'light'
        : 'dark';

  const g = {
    gPrompt: unicode ? '❯' : '>',
    gBullet: unicode ? '●' : '*',
    gBranch: unicode ? '└' : '\\_',
    gRule: unicode ? '─' : '-',
    gSep: unicode ? '·' : '-',
    gEllipsis: unicode ? '…' : '...',
    gArrow: unicode ? '→' : '->',
  };

  if (!color) {
    return {
      mode,
      resolvedVariant,
      color: false,
      trueColor: false,
      unicode,
      osc: false,
      cSky: '',
      cBold: '',
      cDim: '',
      cCode: '',
      cRuleActive: '',
      cRuleIdle: '',
      cUserBg: '',
      cOk: '',
      cWarn: '',
      cErr: '',
      cReset: '',
      ...g,
    };
  }

  if (resolvedVariant === 'light') {
    return {
      mode,
      resolvedVariant,
      color,
      trueColor,
      unicode,
      osc,
      cSky: trueColor ? `${ESC}[38;2;0;119;182m` : `${ESC}[34m`,
      cBold: `${ESC}[1m`,
      cDim: trueColor ? `${ESC}[38;2;71;85;105m` : `${ESC}[90m`,
      cCode: trueColor ? `${ESC}[38;2;0;95;145m` : `${ESC}[34m`,
      cRuleActive: trueColor ? `${ESC}[38;2;0;119;182m` : `${ESC}[34m`,
      cRuleIdle: trueColor ? `${ESC}[38;2;148;163;184m` : `${ESC}[90m`,
      cUserBg: trueColor ? `${ESC}[48;2;235;238;242;38;2;15;23;42m` : `${ESC}[7m`,
      cOk: trueColor ? `${ESC}[38;2;21;128;61m` : `${ESC}[32m`,
      cWarn: trueColor ? `${ESC}[38;2;161;98;7m` : `${ESC}[33m`,
      cErr: trueColor ? `${ESC}[38;2;185;28;28m` : `${ESC}[31m`,
      cReset: `${ESC}[0m`,
      ...g,
    };
  }

  if (resolvedVariant === 'high-contrast') {
    return {
      mode,
      resolvedVariant,
      color,
      trueColor,
      unicode,
      osc,
      cSky: `${ESC}[1;96m`,
      cBold: `${ESC}[1;97m`,
      cDim: `${ESC}[37m`,
      cCode: `${ESC}[1;96m`,
      cRuleActive: `${ESC}[1;96m`,
      cRuleIdle: `${ESC}[97m`,
      cUserBg: `${ESC}[1;44;97m`,
      cOk: `${ESC}[1;92m`,
      cWarn: `${ESC}[1;93m`,
      cErr: `${ESC}[1;91m`,
      cReset: `${ESC}[0m`,
      ...g,
    };
  }

  return {
    mode,
    resolvedVariant,
    color,
    trueColor,
    unicode,
    osc,
    cSky: trueColor ? `${ESC}[38;2;42;171;238m` : `${ESC}[36m`,
    cBold: `${ESC}[1m`,
    cDim: trueColor ? `${ESC}[38;2;113;113;122m` : `${ESC}[90m`,
    cCode: trueColor ? `${ESC}[38;2;125;211;252m` : `${ESC}[36m`,
    cRuleActive: trueColor ? `${ESC}[38;2;42;171;238m` : `${ESC}[36m`,
    cRuleIdle: trueColor ? `${ESC}[38;2;63;63;70m` : `${ESC}[90m`,
    cUserBg: trueColor ? `${ESC}[48;2;32;34;40m` : `${ESC}[2m`,
    cOk: trueColor ? `${ESC}[38;2;34;197;94m` : `${ESC}[32m`,
    cWarn: `${ESC}[33m`,
    cErr: `${ESC}[31m`,
    cReset: `${ESC}[0m`,
    ...g,
  };
}

function clampCols(cols: number): number {
  return Math.max(24, Number.isFinite(cols) ? Math.floor(cols) : 80);
}

function trunc(text: string, maxCols: number, theme: ChatRenderTheme): string {
  return theme.unicode ? truncatePlain(text, maxCols) : truncatePlainAscii(text, maxCols);
}

function sanitizeDisplay(text: string): string {
  return redactText(String(text || ''));
}

export function filterSlashCommands(input: string): SlashCommandDef[] {
  const raw = String(input || '');
  if (!raw.startsWith('/')) return [];
  const token = raw.split(/\s+/)[0].toLowerCase();
  if (token === '/') {
    return SLASH_COMMANDS.slice(0, 6);
  }
  const prefixMatches = SLASH_COMMANDS.filter((c) => c.command.toLowerCase().startsWith(token));
  const subMatches = SLASH_COMMANDS.filter(
    (c) => !c.command.toLowerCase().startsWith(token) && c.command.toLowerCase().includes(token.slice(1))
  );
  return [...prefixMatches, ...subMatches].slice(0, 6);
}

export function completeSlashCommand(input: string, selectedIndex: number): string | null {
  const matches = filterSlashCommands(input);
  if (matches.length === 0) return null;
  const idx = Math.max(0, Math.min(matches.length - 1, selectedIndex));
  return matches[idx].command;
}

/**
 * Extracts active `@channel` query token immediately before cursor (at start or after whitespace).
 */
export function extractAtToken(
  buffer: string,
  cursor: number
): { start: number; end: number; query: string } | null {
  const before = buffer.slice(0, cursor);
  const m = before.match(/(?:^|\s)(@[^\s@]*)$/);
  if (!m) return null;
  const token = m[1];
  const start = cursor - token.length;
  return { start, end: cursor, query: token.slice(1).toLowerCase() };
}

export function filterChannelCompletions(
  buffer: string,
  cursor: number,
  channels: readonly ChannelCompletionItem[],
  maxMatches = 6
): { token: { start: number; end: number; query: string }; matches: ChannelCompletionItem[] } | null {
  const token = extractAtToken(buffer, cursor);
  if (!token || channels.length === 0) return null;
  const q = token.query;
  const matches = channels.filter((ch) => {
    if (!q) return true;
    const hay = `${ch.alias || ''} ${ch.title || ''} ${ch.id || ''}`.toLowerCase();
    return hay.includes(q);
  });
  if (matches.length === 0) return null;
  return { token, matches: matches.slice(0, maxMatches) };
}

/**
 * Completes a local folder path token (`./`, `../`, `~/`, `/`, `C:\`, `D:\`) via `Tab`.
 */
export function completeLocalPath(
  buffer: string,
  cursor: number,
  readdirImpl?: (dirPath: string) => fs.Dirent[]
): { nextBuffer: string; nextCursor: number; matches: string[] } | null {
  const before = buffer.slice(0, cursor);
  const m = before.match(/(?:^|\s)((?:\.\.?\/|~\/|\/|[A-Za-z]:\\)[^\s]*)$/);
  if (!m) return null;
  const token = m[1];
  const tokenStart = cursor - token.length;
  const isWinSlash = token.includes('\\') && !token.includes('/');
  const sep = isWinSlash ? '\\' : '/';

  let expanded = token;
  let usedTilde = false;
  if (expanded.startsWith('~/')) {
    expanded = path.join(os.homedir(), expanded.slice(2));
    usedTilde = true;
  }

  const lastSep = Math.max(expanded.lastIndexOf('/'), expanded.lastIndexOf('\\'));
  const dirPart = lastSep >= 0 ? expanded.slice(0, lastSep + 1) : '.';
  const basePart = lastSep >= 0 ? expanded.slice(lastSep + 1) : expanded;

  const listDir =
    readdirImpl ?? ((d: string) => fs.readdirSync(d, { withFileTypes: true }));
  let entries: fs.Dirent[] = [];
  try {
    entries = listDir(dirPart);
  } catch {
    return null;
  }

  const lowerBase = basePart.toLowerCase();
  const matchedDirs = entries
    .filter((ent) => ent.isDirectory() && ent.name.toLowerCase().startsWith(lowerBase))
    .map((ent) => ent.name)
    .sort((a, b) => a.localeCompare(b));

  if (matchedDirs.length === 0) return null;

  let chosen = matchedDirs[0];
  if (matchedDirs.length > 1) {
    // Longest common prefix
    let lcp = matchedDirs[0];
    for (let i = 1; i < matchedDirs.length; i++) {
      let j = 0;
      while (j < lcp.length && j < matchedDirs[i].length && lcp[j] === matchedDirs[i][j]) {
        j++;
      }
      lcp = lcp.slice(0, j);
    }
    chosen = lcp || matchedDirs[0];
  }

  const origLastSep = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  const prefix = origLastSep >= 0 ? token.slice(0, origLastSep + 1) : '';
  const suffix = matchedDirs.length === 1 ? sep : '';
  const completedToken = usedTilde
    ? `${prefix}${chosen}${suffix}`
    : `${prefix}${chosen}${suffix}`;

  const nextBuffer = `${buffer.slice(0, tokenStart)}${completedToken}${buffer.slice(cursor)}`;
  const nextCursor = tokenStart + completedToken.length;
  return { nextBuffer, nextCursor, matches: matchedDirs.slice(0, 6) };
}

/**
 * Formats a long output block (> 15 lines) as collapsible preview (first 6 lines + hint).
 */
export function formatCollapsibleLines(
  lines: readonly string[],
  expanded: boolean,
  theme: Pick<ChatRenderTheme, 'gEllipsis' | 'gSep'>
): { shown: string[]; hiddenCount: number } {
  if (expanded || lines.length <= COLLAPSE_THRESHOLD_LINES) {
    return { shown: [...lines], hiddenCount: 0 };
  }
  const hiddenCount = lines.length - COLLAPSE_PREVIEW_LINES;
  return {
    shown: [
      ...lines.slice(0, COLLAPSE_PREVIEW_LINES),
      `${theme.gEllipsis} ${hiddenCount} more lines ${theme.gSep} Ctrl+O to expand`,
    ],
    hiddenCount,
  };
}

/**
 * Formats a compact, secret-redacted Claude Code-style tool call signature.
 */
export function formatCompactToolCall(toolName: string, args: Record<string, unknown> = {}): string {
  const entries = Object.entries(args || {}).filter(
    ([, v]) => v !== undefined && v !== null && v !== ''
  );
  if (entries.length === 0) return `${toolName}()`;

  const parts: string[] = [];
  const from = args.from;
  const to = args.to;
  let skippedTo = false;

  for (const [k, v] of entries) {
    if (k === 'to' && skippedTo) continue;
    if (k === 'from' && to !== undefined && to !== null) {
      parts.push(`range: ${String(from)}..${String(to)}`);
      skippedTo = true;
      continue;
    }
    if (typeof v === 'string') {
      const clean = sanitizeDisplay(v).replace(/\s+/g, ' ').trim();
      const short = clean.length > 26 ? `${clean.slice(0, 23)}...` : clean;
      parts.push(`${k}: "${short}"`);
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      parts.push(`${k}: ${String(v)}`);
    } else if (Array.isArray(v)) {
      const isIdKey = /^ids?$/i.test(k);
      const numItems = v.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
      if (v.length === 0) {
        parts.push(`${k}: []`);
      } else if (v.length === 1 && numItems.length === 1) {
        parts.push(`${k}: [${isIdKey ? `#${numItems[0]}` : String(numItems[0])}]`);
      } else if (numItems.length === v.length) {
        const min = Math.min(...numItems);
        const max = Math.max(...numItems);
        if (min === max) {
          parts.push(`${k}: ${v.length} (${isIdKey ? `#${min}` : String(min)})`);
        } else {
          parts.push(
            `${k}: ${v.length} (${isIdKey ? `#${min}..#${max}` : `${min}..${max}`})`
          );
        }
      } else {
        parts.push(`${k}: [${v.length} items]`);
      }
    } else {
      parts.push(`${k}: {...}`);
    }
    if (parts.length >= 3) break;
  }

  return `${toolName}(${parts.join(', ')})`;
}

/**
 * Summarizes a tool output in 1–2 concise lines (never dumps raw JSON).
 */
export function formatCompactToolSummary(toolName: string, result: unknown): string {
  if (result === null || result === undefined) return 'Done';
  if (typeof result === 'string') {
    const clean = sanitizeDisplay(result).replace(/\s+/g, ' ').trim();
    return clean.length > 140 ? `${clean.slice(0, 137)}...` : clean || 'Done';
  }
  if (typeof result === 'object') {
    const obj = result as Record<string, unknown>;
    if (obj.error) {
      const msg = sanitizeDisplay(String(obj.message || obj.code || 'Tool error'))
        .replace(/\s+/g, ' ')
        .trim();
      return `Error: ${msg.slice(0, 130)}`;
    }
    if (toolName === 'channel.list' && Array.isArray(obj.channels)) {
      const count = obj.channels.length;
      if (count === 0) return 'No saved channels yet';
      const names = obj.channels
        .slice(0, 2)
        .map((c) => {
          const item = c as { title?: string; channel_id?: string | number };
          return sanitizeDisplay(String(item.title || item.channel_id || '')).trim();
        })
        .filter(Boolean);
      const extra = count > 2 ? `, +${count - 2} more` : '';
      return `Found ${count} channel${count === 1 ? '' : 's'}${names.length ? `: ${names.join(', ')}${extra}` : ''}`;
    }
    if (toolName === 'inbox.unread' && Array.isArray(obj.dialogs || obj.unread || obj.chats)) {
      const list = (obj.dialogs || obj.unread || obj.chats) as unknown[];
      return `${list.length} unread chat${list.length === 1 ? '' : 's'}`;
    }
    if (toolName === 'download.preflight') {
      const bits: string[] = [];
      if (typeof obj.video_count === 'number') bits.push(`${obj.video_count} video(s)`);
      if (typeof obj.non_video_count === 'number' && obj.non_video_count > 0) {
        bits.push(`${obj.non_video_count} other`);
      }
      if (typeof obj.total_size_human === 'string') bits.push(obj.total_size_human);
      if (obj.range_reversed === true) bits.push('reversed range');
      if (bits.length > 0) return bits.join(' · ');
    }
    if (typeof obj.summary === 'string' && obj.summary.trim()) {
      return sanitizeDisplay(obj.summary).replace(/\s+/g, ' ').trim().slice(0, 140);
    }
    if (typeof obj.message === 'string' && obj.message.trim()) {
      return sanitizeDisplay(obj.message).replace(/\s+/g, ' ').trim().slice(0, 140);
    }
    if (Array.isArray(obj.items)) {
      return `${obj.items.length} item${obj.items.length === 1 ? '' : 's'}`;
    }
    const keys = Object.keys(obj);
    if (keys.length === 0) return 'Done';
    return `Completed (${keys.slice(0, 4).join(', ')})`;
  }
  return sanitizeDisplay(String(result)).slice(0, 120);
}

/**
 * Lightweight inline markdown styling for assistant replies:
 * `**bold**` and `` `inline code` `` (tinted cyan/muted), with secret redaction first.
 */
export function renderInlineMarkdown(text: string, theme: ChatRenderTheme): string {
  const safe = sanitizeDisplay(text);
  if (!theme.color) {
    return safe
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1');
  }
  return safe
    .replace(/`([^`]+)`/g, (_m, code: string) => `${theme.cCode}${code}${theme.cReset}`)
    .replace(/\*\*([^*]+)\*\*/g, (_m, bold: string) => `${theme.cBold}${bold}${theme.cReset}`);
}

/**
 * Word-aware soft wrapper for plain text (keeps lines strictly <= maxCols).
 */
export function softWrapPlainLine(line: string, maxCols: number): string[] {
  const width = Math.max(8, Math.floor(maxCols));
  const clean = String(line || '');
  if (clean.length === 0) return [''];
  if (clean.length <= width) return [clean];

  const leadingMatch = clean.match(/^(\s*)/);
  const lead = leadingMatch ? leadingMatch[1].slice(0, Math.min(6, Math.floor(width / 3))) : '';
  const words = clean.slice(lead.length).split(/(\s+)/);
  const out: string[] = [];
  let current = lead;

  for (const part of words) {
    if (!part) continue;
    if (current.length + part.length <= width) {
      current += part;
      continue;
    }
    if (/^\s+$/.test(part)) {
      if (current.trim().length > 0) {
        out.push(current.trimEnd());
        current = lead;
      }
      continue;
    }
    if (current.trim().length > 0) {
      out.push(current.trimEnd());
      current = lead;
    }
    // Hard-break tokens longer than line width (e.g. URLs/paths)
    let rem = part;
    while (rem.length > width - current.length) {
      const take = Math.max(1, width - current.length);
      out.push(current + rem.slice(0, take));
      rem = rem.slice(take);
      current = lead;
    }
    current += rem;
  }
  if (current.trimEnd().length > 0 || out.length === 0) {
    out.push(current.trimEnd());
  }
  return out;
}

export function renderHeaderLines(params: {
  version: string;
  cwd?: string;
  statusMeta: ChatStatusMeta;
  columns: number;
  theme: ChatRenderTheme;
}): string[] {
  const cols = clampCols(params.columns);
  const { theme, statusMeta } = params;
  const line1Plain = `MirrorGram v${params.version} ${theme.gSep} crafted by ${CREATOR_NAME}`;
  const line1 =
    line1Plain.length <= cols
      ? `${theme.cBold}${theme.cSky}MirrorGram v${params.version}${theme.cReset} ${theme.cDim}${theme.gSep} crafted by ${CREATOR_NAME}${theme.cReset}`
      : `${theme.cBold}${theme.cSky}${trunc(line1Plain, cols, theme)}${theme.cReset}`;

  const modeLabel =
    statusMeta.modelMode === 'auto'
      ? `Auto ${theme.gSep} ${statusMeta.modelId}`
      : `Manual ${theme.gSep} ${statusMeta.modelId}`;
  const cwdRaw = params.cwd || process.cwd();
  const leftMeta = modeLabel;
  const sepStr = ` ${theme.gSep} `;
  let line2Plain = leftMeta;
  if (cols >= 64) {
    const cwdBudget = cols - leftMeta.length - sepStr.length;
    if (cwdBudget >= 10) {
      const shortCwd =
        cwdRaw.length <= cwdBudget
          ? cwdRaw
          : `${theme.gEllipsis}${cwdRaw.slice(-(cwdBudget - theme.gEllipsis.length))}`;
      line2Plain = `${leftMeta}${sepStr}${shortCwd}`;
    }
  } else {
    line2Plain = trunc(leftMeta, cols, theme);
  }
  const line2 = `${theme.cDim}${trunc(line2Plain, cols, theme)}${theme.cReset}`;

  const hintPlain =
    cols < 64
      ? `Plain English ${theme.gSep} / cmds ${theme.gSep} ? keys`
      : `Plain English to operate MirrorGram ${theme.gSep} / for commands ${theme.gSep} ? for shortcuts`;
  const line3 = `${theme.cDim}${trunc(hintPlain, cols, theme)}${theme.cReset}`;

  return [line1, line2, line3];
}

function styleExecutionModeBadge(mode: ExecutionMode | undefined, theme: ChatRenderTheme): { plain: string; styled: string } {
  if (!mode) return { plain: '', styled: '' };
  const plain = formatExecutionModeLabel(mode, theme.unicode);
  if (mode === 'turbo') {
    return { plain, styled: `${theme.cReset}${theme.cBold}${theme.cWarn}${plain}${theme.cReset}${theme.cDim}` };
  }
  if (mode === 'smart') {
    return { plain, styled: `${theme.cReset}${theme.cSky}${plain}${theme.cReset}${theme.cDim}` };
  }
  return { plain, styled: plain };
}

export function formatCompactTokenCount(tokens: number): string {
  const n = Math.max(0, Math.round(Number.isFinite(tokens) ? tokens : 0));
  if (n >= 10_000) {
    return `~${(n / 1000).toFixed(1)}k tok`;
  }
  return `~${n} tok`;
}

function statusDisplayWidth(text: string): number {
  const plain = stripAnsiText(text);
  // Count wide emoji glyphs (e.g. ⚡) as 2 columns conservatively so Windows Terminal never clips the right edge.
  const wideMatches = plain.match(/[\u26A1\u2600-\u26FF\u2700-\u27BF]/g);
  return plain.length + (wideMatches ? wideMatches.length : 0);
}

export function renderStatusStripLine(
  meta: ChatStatusMeta,
  cols: number,
  theme: ChatRenderTheme,
  hint?: string
): string {
  const safeCols = clampCols(cols);
  const width = Math.max(20, safeCols - 1);
  const tokStr = formatCompactTokenCount(meta.sessionTokens);
  const localStr = meta.localSavedCount > 0 ? ` (${meta.localSavedCount} local)` : '';
  const localShort = meta.localSavedCount > 0 ? ` (${meta.localSavedCount}L)` : '';
  const sep = ` ${theme.gSep} `;
  const modelModeLabel = meta.modelMode === 'auto' ? 'Auto' : 'Manual';
  const execBadge = styleExecutionModeBadge(meta.executionMode, theme);
  const execPlainPrefix = execBadge.plain ? `${execBadge.plain}${sep}` : '';
  const execStyledPrefix = execBadge.styled ? `${execBadge.styled}${sep}` : '';
  const shortModel =
    meta.modelId.length > 18 ? `${meta.modelId.slice(0, 17)}${theme.gEllipsis}` : meta.modelId;

  const fullLeft = hint ? trunc(hint, Math.max(10, Math.floor(width * 0.55)), theme) : '? for shortcuts';
  const candidateRights: Array<{ plain: string; styled: string }> = [
    ...(safeCols >= 64
      ? [
          {
            plain: `${execPlainPrefix}${modelModeLabel}${sep}${meta.modelId}${sep}${tokStr}${localStr}`,
            styled: `${execStyledPrefix}${modelModeLabel}${sep}${meta.modelId}${sep}${tokStr}${localStr}`,
          },
          {
            plain: `${execPlainPrefix}${meta.modelId}${sep}${tokStr}${localStr}`,
            styled: `${execStyledPrefix}${meta.modelId}${sep}${tokStr}${localStr}`,
          },
          {
            plain: `${execPlainPrefix}${shortModel}${sep}${tokStr}${localStr}`,
            styled: `${execStyledPrefix}${shortModel}${sep}${tokStr}${localStr}`,
          },
          {
            plain: `${execPlainPrefix}${tokStr}${localStr}`,
            styled: `${execStyledPrefix}${tokStr}${localStr}`,
          },
          {
            plain: `${tokStr}${localStr}`,
            styled: `${tokStr}${localStr}`,
          },
        ]
      : [
          {
            plain: `${execPlainPrefix}${shortModel}${sep}${tokStr}${localShort}`,
            styled: `${execStyledPrefix}${shortModel}${sep}${tokStr}${localShort}`,
          },
          {
            plain: `${execPlainPrefix}${tokStr}${localShort}`,
            styled: `${execStyledPrefix}${tokStr}${localShort}`,
          },
          {
            plain: `${tokStr}${localShort}`,
            styled: `${tokStr}${localShort}`,
          },
        ]),
    {
      plain: `${execPlainPrefix}${meta.modelId}${sep}${tokStr}`,
      styled: `${execStyledPrefix}${meta.modelId}${sep}${tokStr}`,
    },
    {
      plain: `${execPlainPrefix}${tokStr}`,
      styled: `${execStyledPrefix}${tokStr}`,
    },
    {
      plain: tokStr,
      styled: tokStr,
    },
  ];

  let leftPlain = fullLeft;

  const pickBestFit = (left: string): { plain: string; styled: string } | null => {
    const leftLen = statusDisplayWidth(left);
    for (const r of candidateRights) {
      if (leftLen + 1 + statusDisplayWidth(r.plain) <= width) {
        return r;
      }
    }
    return null;
  };

  let matched = pickBestFit(leftPlain);
  if (matched === null) {
    // Prefer shortening or dropping the left hint over clipping the token counter or closing paren.
    const maxLeftForTok = width - 1 - statusDisplayWidth(tokStr);
    if (maxLeftForTok >= 4) {
      leftPlain = trunc(fullLeft, maxLeftForTok, theme);
      matched = pickBestFit(leftPlain);
    } else if (statusDisplayWidth(tokStr) <= width) {
      return `${theme.cDim}${tokStr}${theme.cReset}`;
    } else {
      return `${theme.cDim}${trunc(tokStr, width, theme)}${theme.cReset}`;
    }
  }

  const chosen = matched ?? { plain: tokStr, styled: tokStr };
  const gap = Math.max(1, width - statusDisplayWidth(leftPlain) - statusDisplayWidth(chosen.plain));
  return `${theme.cDim}${leftPlain}${' '.repeat(gap)}${chosen.styled}${theme.cReset}`;
}

/**
 * Renders the open-flow bottom composer:
 *  - Blank breathing line above (NO top border, NO corners, NO vertical walls!)
 *  - `❯ ` input row(s) with multiline/wrapped indentation
 *  - STRICTLY ONE full-width horizontal hairline directly BELOW input
 *  - Status strip OR live slash-command autocomplete menu below the hairline
 */
export function renderComposerLines(
  snap: ComposerSnapshot,
  columns: number,
  theme: ChatRenderTheme
): { lines: string[]; cursorRow: number; cursorCol: number } {
  const cols = clampCols(columns);
  const promptPrefix = `${theme.gPrompt} `;
  const contIndent = '  ';
  const textWidth = Math.max(6, cols - promptPrefix.length);

  // Split buffer into visual rows tracking exact cursor row/col
  const rawLines = snap.buffer.split('\n');
  let charPos = 0;
  let cursorRow = 1; // offset 0 is the blank breathing line
  let cursorCol = promptPrefix.length;
  const visualRows: string[] = [];

  for (let li = 0; li < rawLines.length; li++) {
    const logical = rawLines[li];
    const lineStart = charPos;
    const lineEnd = lineStart + logical.length;

    if (logical.length === 0) {
      if (snap.cursor >= lineStart && snap.cursor <= lineEnd) {
        cursorRow = 1 + visualRows.length;
        cursorCol = promptPrefix.length;
      }
      visualRows.push('');
    } else {
      for (let off = 0; off < logical.length; off += textWidth) {
        const chunk = logical.slice(off, off + textWidth);
        const segStart = lineStart + off;
        const segEnd = segStart + chunk.length;
        if (snap.cursor >= segStart && snap.cursor <= segEnd) {
          cursorRow = 1 + visualRows.length;
          cursorCol = Math.min(cols - 1, promptPrefix.length + (snap.cursor - segStart));
        }
        visualRows.push(chunk);
      }
    }
    charPos = lineEnd + 1; // +1 for '\n'
  }

  const lines: string[] = snap.compact ? [] : ['']; // breathing line above composer (NO top border!)

  if (snap.buffer.length === 0) {
    const rawPlaceholder = snap.ghostSuggestion
      ? `${snap.ghostSuggestion}  (Tab)`
      : `Ask MirrorGram anything${theme.gEllipsis}`;
    const placeholder = trunc(rawPlaceholder, textWidth, theme);
    lines.push(`${theme.cBold}${theme.cSky}${promptPrefix}${theme.cReset}${theme.cDim}${placeholder}${theme.cReset}`);
    cursorRow = snap.compact ? 0 : 1;
    cursorCol = promptPrefix.length;
  } else {
    if (snap.compact) {
      cursorRow = Math.max(0, cursorRow - 1);
    }
    visualRows.forEach((seg, idx) => {
      const lead =
        idx === 0
          ? `${theme.cBold}${theme.cSky}${promptPrefix}${theme.cReset}`
          : contIndent;
      lines.push(`${lead}${seg}`);
    });
  }

  // Strictly ONE full-width horizontal hairline directly BELOW input (no corners, no side walls)
  const isTypingActive = snap.focused && snap.buffer.length > 0 && !snap.slashOpen && !snap.channelOpen;
  const ruleColor = isTypingActive ? theme.cRuleActive : theme.cRuleIdle;
  lines.push(`${ruleColor}${theme.gRule.repeat(cols)}${theme.cReset}`);

  // Below the hairline: live slash menu OR @channel menu OR compact status/shortcut strip
  if (snap.slashOpen && snap.slashMatches.length > 0) {
    for (let i = 0; i < snap.slashMatches.length; i++) {
      const item = snap.slashMatches[i];
      const active = i === snap.slashSelected;
      const pointer = active ? `${theme.gPrompt} ` : '  ';
      const cmdPart = item.command.padEnd(14);
      const descBudget = Math.max(6, cols - pointer.length - cmdPart.length - 1);
      const desc = trunc(item.description, descBudget, theme);
      const fullPlain = `${pointer}${cmdPart} ${desc}`;
      if (active) {
        lines.push(
          `${theme.cSky}${theme.cBold}${pointer}${cmdPart}${theme.cReset} ${theme.cDim}${desc}${theme.cReset}`
        );
      } else {
        lines.push(`${theme.cDim}${trunc(fullPlain, cols, theme)}${theme.cReset}`);
      }
    }
  } else if (snap.channelOpen && snap.channelMatches && snap.channelMatches.length > 0) {
    const sel = snap.channelSelected ?? 0;
    for (let i = 0; i < snap.channelMatches.length; i++) {
      const ch = snap.channelMatches[i];
      const active = i === sel;
      const pointer = active ? `${theme.gPrompt} ` : '  ';
      const label = ch.alias ? `@${ch.alias}` : ch.title;
      const meta = ch.alias ? ch.title : ch.id;
      const leftPart = trunc(label, Math.max(8, Math.floor(cols * 0.45)), theme).padEnd(
        Math.min(22, Math.max(8, Math.floor(cols * 0.45)))
      );
      const metaBudget = Math.max(4, cols - pointer.length - leftPart.length - 1);
      const metaShown = trunc(meta, metaBudget, theme);
      if (active) {
        lines.push(
          `${theme.cSky}${theme.cBold}${pointer}${leftPart}${theme.cReset} ${theme.cDim}${metaShown}${theme.cReset}`
        );
      } else {
        lines.push(`${theme.cDim}${trunc(`${pointer}${leftPart} ${metaShown}`, cols, theme)}${theme.cReset}`);
      }
    }
  } else {
    lines.push(renderStatusStripLine(snap.statusMeta, cols, theme, snap.hint));
  }

  return { lines, cursorRow, cursorCol };
}

export function renderChoiceLines(
  params: InlineChoiceParams,
  selectedIndex: number,
  columns: number,
  theme: ChatRenderTheme
): string[] {
  const cols = clampCols(columns);
  const lines: string[] = [''];

  for (const w of softWrapPlainLine(sanitizeDisplay(params.title), Math.max(12, cols - 2))) {
    lines.push(`${theme.cBold}${w}${theme.cReset}`);
  }
  if (params.details) {
    for (const d of params.details) {
      for (const w of softWrapPlainLine(sanitizeDisplay(d), Math.max(12, cols - 4))) {
        lines.push(`  ${theme.cDim}${w}${theme.cReset}`);
      }
    }
  }
  if (params.command) {
    const cmdLine = `$ ${sanitizeDisplay(params.command)}`;
    lines.push(`  ${theme.cCode}${trunc(cmdLine, Math.max(10, cols - 2), theme)}${theme.cReset}`);
  }
  if (params.warnings) {
    for (const warn of params.warnings) {
      for (const w of softWrapPlainLine(`! ${sanitizeDisplay(warn)}`, Math.max(12, cols - 4))) {
        lines.push(`  ${theme.cWarn}${w}${theme.cReset}`);
      }
    }
  }

  const allOptions = params.allowCustom
    ? [...params.options, `Type a custom answer${theme.gEllipsis}`]
    : [...params.options];

  for (let i = 0; i < allOptions.length; i++) {
    const active = i === selectedIndex;
    const prefix = active ? `${theme.gPrompt} ` : '  ';
    const num = `${i + 1}. `;
    const optLabel = trunc(
      sanitizeDisplay(allOptions[i]),
      Math.max(8, cols - prefix.length - num.length),
      theme
    );
    if (active) {
      lines.push(`${theme.cSky}${theme.cBold}${prefix}${num}${optLabel}${theme.cReset}`);
    } else {
      lines.push(`${prefix}${theme.cDim}${num}${theme.cReset}${optLabel}`);
    }
  }

  const hint = cols < 64
    ? `↑/↓ or 1-${allOptions.length} · Enter · Esc`
    : `Use ↑/↓ or press 1-${allOptions.length}, Enter to select, Esc to cancel`;
  lines.push(`${theme.cDim}${trunc(theme.unicode ? hint : hint.replace(/[↑↓]/g, 'up/dn').replace(/·/g, '-'), cols, theme)}${theme.cReset}`);
  return lines;
}

export function buildShortcutsCardLines(columns: number, theme: ChatRenderTheme): string[] {
  const cols = clampCols(columns);
  const rows = [
    'Keyboard Shortcuts & Commands',
    '  Enter           Submit prompt or execute highlighted /command',
    '  Shift+Enter     Insert newline (desktop) · Ctrl+J or \\ + Enter everywhere',
    `  /               Commands: ${SLASH_COMMANDS.map((c) => c.command).join(' ')}`,
    '  Shift+Tab       Cycle permission mode: ask → smart → turbo',
    '  @               Autocomplete saved channels (0 tok, local DB)',
    '  Tab             Complete /command, @channel, folder path, or ghost suggestion',
    '  Ctrl+O          Expand or collapse long output blocks (> 15 lines)',
    '  c               Copy CLI command on confirmation cards',
    '  ↑ / ↓           Browse prompt history or menu items',
    '  Esc             Cancel active AI request or dismiss menu (double-Esc clears draft)',
    '  Ctrl+C (×2)     Abort/clear draft, press again within 2s to exit (or Ctrl+D on empty)',
    '  Ctrl+L          Clear screen & redraw header',
    '  ?               Toggle this shortcut guide (0 tok)',
    'Try: "list channels"  ·  "check unread"  ·  "download videos from #10 to #25"',
  ];
  return rows.map((line, i) => {
    const safe = trunc(theme.unicode ? line : line.replace(/[↑↓·×]/g, (ch) => (ch === '×' ? 'x' : ch === '·' ? '-' : 'up/dn')), cols, theme);
    return i === 0 ? `${theme.cBold}${safe}${theme.cReset}` : `${theme.cDim}${safe}${theme.cReset}`;
  });
}

export interface KeyEventLike {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  sequence?: string;
}

export type ComposerStepAction =
  | { kind: 'redraw' }
  | { kind: 'toggle_shortcuts' }
  | { kind: 'toggle_expand' }
  | { kind: 'cycle_mode' }
  | { kind: 'clear_screen' }
  | { kind: 'submit'; text: string }
  | { kind: 'slash'; command: string; raw: string }
  | { kind: 'exit' };

/**
 * Pure, testable state machine for the bottom composer (history, slash menu,
 * @channel autocomplete, folder Tab completion, ghost suggestions, bracketed paste
 * pill tokens, Kitty Shift+Enter, double-Ctrl+C, double-Esc, cursor movement).
 */
export class ComposerController {
  buffer = '';
  cursor = 0;
  slashSelected = 0;
  slashDismissed = false;
  channelSelected = 0;
  channelDismissed = false;
  history: string[] = [];
  historyIndex = -1;
  historyDraft = '';
  ctrlCArmedUntil = 0;
  lastEscMs = 0;
  hint: string | undefined;
  pasting = false;
  pasteBuffer = '';

  private pastePayloads = new Map<string, string>();
  private readonly now: () => number;
  private readonly kittyKeyboard: boolean;
  private readonly getChannels?: () => ChannelCompletionItem[];
  private readonly getGhostSuggestion?: () => string | null;
  private readonly readdirImpl?: (dirPath: string) => fs.Dirent[];

  constructor(opts: {
    now?: () => number;
    history?: string[];
    kittyKeyboard?: boolean;
    getChannels?: () => ChannelCompletionItem[];
    getGhostSuggestion?: () => string | null;
    readdirImpl?: (dirPath: string) => fs.Dirent[];
  } = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.kittyKeyboard = Boolean(opts.kittyKeyboard);
    this.getChannels = opts.getChannels;
    this.getGhostSuggestion = opts.getGhostSuggestion;
    this.readdirImpl = opts.readdirImpl;
    if (opts.history) this.history = [...opts.history];
  }

  get slashMatches(): SlashCommandDef[] {
    if (this.slashDismissed || !this.buffer.startsWith('/')) return [];
    return filterSlashCommands(this.buffer);
  }

  get slashOpen(): boolean {
    return !this.slashDismissed && this.buffer.startsWith('/') && this.slashMatches.length > 0;
  }

  get channelCompletion(): { token: { start: number; end: number; query: string }; matches: ChannelCompletionItem[] } | null {
    if (this.channelDismissed || this.slashOpen || !this.getChannels) return null;
    return filterChannelCompletions(this.buffer, this.cursor, this.getChannels(), 6);
  }

  get channelMatches(): ChannelCompletionItem[] {
    return this.channelCompletion?.matches ?? [];
  }

  get channelOpen(): boolean {
    return this.channelMatches.length > 0;
  }

  get activeGhost(): string | null {
    if (this.buffer.length > 0 || !this.getGhostSuggestion) return null;
    const s = this.getGhostSuggestion();
    return s && s.trim() ? s.trim() : null;
  }

  resetForNextTurn(): void {
    this.buffer = '';
    this.cursor = 0;
    this.slashSelected = 0;
    this.slashDismissed = false;
    this.channelSelected = 0;
    this.channelDismissed = false;
    this.historyIndex = -1;
    this.historyDraft = '';
    this.pasting = false;
    this.pasteBuffer = '';
    this.pastePayloads.clear();
  }

  /**
   * Expands any `[Pasted N lines]` pill tokens back into their exact original payload.
   */
  expandPasteTokens(text: string): string {
    let out = text;
    for (const [token, payload] of this.pastePayloads.entries()) {
      out = out.replace(token, () => payload);
    }
    return out;
  }

  insertPastedText(rawText: string): void {
    const clean = String(rawText || '').replace(/\r\n?/g, '\n');
    if (!clean) return;
    const lineCount = clean.split('\n').length;
    let insertText = clean;
    if (lineCount >= 2) {
      let token = `[Pasted ${lineCount} lines]`;
      let suffix = 2;
      while (this.pastePayloads.has(token)) {
        token = `[Pasted ${lineCount} lines #${suffix++}]`;
      }
      this.pastePayloads.set(token, clean);
      insertText = token;
      this.hint = `Pasted ${lineCount} lines`;
    }
    this.buffer = `${this.buffer.slice(0, this.cursor)}${insertText}${this.buffer.slice(this.cursor)}`;
    this.cursor += insertText.length;
    this.slashSelected = 0;
    this.channelSelected = 0;
    this.channelDismissed = false;
  }

  recordSubmitted(text: string): void {
    const clean = text.trim();
    if (!clean) return;
    if (this.history[this.history.length - 1] !== clean) {
      this.history.push(clean);
      if (this.history.length > 50) this.history.shift();
    }
    this.historyIndex = -1;
    this.historyDraft = '';
  }

  private clearExpiredCtrlC(): void {
    if (this.ctrlCArmedUntil > 0 && this.now() >= this.ctrlCArmedUntil) {
      this.ctrlCArmedUntil = 0;
      if (this.hint === 'Press Ctrl+C again to exit') {
        this.hint = undefined;
      }
    }
  }

  private isOnFirstLine(): boolean {
    return !this.buffer.slice(0, this.cursor).includes('\n');
  }

  private isOnLastLine(): boolean {
    return !this.buffer.slice(this.cursor).includes('\n');
  }

  handleKey(str: string | undefined, key: KeyEventLike = {}): ComposerStepAction {
    this.clearExpiredCtrlC();
    const nowMs = this.now();
    const name = key.name || '';
    const seq = key.sequence || str || '';

    // Handle bracketed paste markers (never fire premature Enter submits while pasting)
    if (seq.includes(PASTE_START) || this.pasting) {
      let chunk = seq;
      if (chunk.includes(PASTE_START)) {
        this.pasting = true;
        this.pasteBuffer = '';
        chunk = chunk.slice(chunk.indexOf(PASTE_START) + PASTE_START.length);
      }
      if (chunk.includes(PASTE_END)) {
        const endIdx = chunk.indexOf(PASTE_END);
        this.pasteBuffer += chunk.slice(0, endIdx);
        const fullPaste = this.pasteBuffer;
        this.pasting = false;
        this.pasteBuffer = '';
        this.insertPastedText(fullPaste);
        return { kind: 'redraw' };
      }
      this.pasteBuffer += chunk;
      return { kind: 'redraw' };
    }

    // Double Ctrl+C exit logic
    if (key.ctrl && name === 'c') {
      if (this.ctrlCArmedUntil > nowMs) {
        this.ctrlCArmedUntil = 0;
        this.hint = undefined;
        return { kind: 'exit' };
      }
      if (this.buffer.length > 0) {
        this.buffer = '';
        this.cursor = 0;
        this.slashDismissed = false;
        this.channelDismissed = false;
        this.pastePayloads.clear();
      }
      this.ctrlCArmedUntil = nowMs + DOUBLE_CTRL_C_WINDOW_MS;
      this.hint = 'Press Ctrl+C again to exit';
      return { kind: 'redraw' };
    }

    // Any non-Ctrl+C key disarms double-Ctrl+C
    if (this.ctrlCArmedUntil > 0) {
      this.ctrlCArmedUntil = 0;
      if (this.hint === 'Press Ctrl+C again to exit') this.hint = undefined;
    }

    // Ctrl+D on empty buffer exits cleanly
    if (key.ctrl && name === 'd') {
      if (this.buffer.length === 0) return { kind: 'exit' };
      if (this.cursor < this.buffer.length) {
        this.buffer = this.buffer.slice(0, this.cursor) + this.buffer.slice(this.cursor + 1);
      }
      return { kind: 'redraw' };
    }

    // Ctrl+L clears screen & redraws header
    if (key.ctrl && name === 'l') {
      return { kind: 'clear_screen' };
    }

    // Ctrl+O toggles collapsible long output block
    if (key.ctrl && name === 'o') {
      return { kind: 'toggle_expand' };
    }

    // Esc: close menus, or double-Esc clears non-empty draft
    if (name === 'escape') {
      if (this.slashOpen) {
        this.slashDismissed = true;
        return { kind: 'redraw' };
      }
      if (this.channelOpen) {
        this.channelDismissed = true;
        return { kind: 'redraw' };
      }
      if (this.buffer.length > 0) {
        if (this.lastEscMs > 0 && nowMs - this.lastEscMs <= DOUBLE_ESC_WINDOW_MS) {
          this.buffer = '';
          this.cursor = 0;
          this.lastEscMs = 0;
          this.hint = undefined;
          this.pastePayloads.clear();
        } else {
          this.lastEscMs = nowMs;
          this.hint = 'Press Esc again to clear draft';
        }
      }
      return { kind: 'redraw' };
    }
    this.lastEscMs = 0;
    if (this.hint === 'Press Esc again to clear draft') this.hint = undefined;

    // `?` on empty buffer toggles shortcuts card
    if (this.buffer.length === 0 && (str === '?' || key.sequence === '?') && !key.ctrl && !key.meta) {
      return { kind: 'toggle_shortcuts' };
    }

    // Ctrl+J or gated Kitty Shift+Enter (`\x1b[13;2u`) inserts newline
    if (
      (key.ctrl && name === 'j') ||
      (this.kittyKeyboard && (seq === KITTY_SHIFT_ENTER || (key.shift && (name === 'return' || name === 'enter'))))
    ) {
      this.buffer = `${this.buffer.slice(0, this.cursor)}\n${this.buffer.slice(this.cursor)}`;
      this.cursor++;
      return { kind: 'redraw' };
    }

    // Shift+Tab (`\x1b[Z`) cycles execution permission mode (ask -> smart -> turbo)
    if ((key.shift && name === 'tab') || seq === `${ESC}[Z`) {
      return { kind: 'cycle_mode' };
    }

    // Tab: slash menu -> @channel menu -> ghost suggestion -> local folder completion
    if (name === 'tab') {
      if (this.slashOpen) {
        const completed = completeSlashCommand(this.buffer, this.slashSelected);
        if (completed) {
          this.buffer = completed;
          this.cursor = completed.length;
          this.slashSelected = 0;
        }
        return { kind: 'redraw' };
      }
      const chComp = this.channelCompletion;
      if (chComp && chComp.matches.length > 0) {
        const picked = chComp.matches[Math.min(this.channelSelected, chComp.matches.length - 1)];
        const label = picked.alias ? `@${picked.alias}` : picked.title;
        const insert = `${label} `;
        this.buffer = `${this.buffer.slice(0, chComp.token.start)}${insert}${this.buffer.slice(chComp.token.end)}`;
        this.cursor = chComp.token.start + insert.length;
        this.channelSelected = 0;
        this.channelDismissed = true;
        return { kind: 'redraw' };
      }
      if (this.buffer.length === 0) {
        const ghost = this.activeGhost;
        if (ghost) {
          this.buffer = ghost;
          this.cursor = ghost.length;
          return { kind: 'redraw' };
        }
      }
      const pathComp = completeLocalPath(this.buffer, this.cursor, this.readdirImpl);
      if (pathComp) {
        this.buffer = pathComp.nextBuffer;
        this.cursor = pathComp.nextCursor;
        if (pathComp.matches.length > 1) {
          this.hint = pathComp.matches.join('  ');
        }
        return { kind: 'redraw' };
      }
      return { kind: 'redraw' };
    }

    // Enter: `\` + Enter inserts newline; @channel / slash menus accept highlighted item
    if (name === 'return' || name === 'enter') {
      if (this.cursor > 0 && this.buffer[this.cursor - 1] === '\\') {
        this.buffer = `${this.buffer.slice(0, this.cursor - 1)}\n${this.buffer.slice(this.cursor)}`;
        return { kind: 'redraw' };
      }
      const chComp = this.channelCompletion;
      if (chComp && chComp.matches.length > 0 && chComp.token.query.length === 0) {
        const picked = chComp.matches[Math.min(this.channelSelected, chComp.matches.length - 1)];
        const label = picked.alias ? `@${picked.alias}` : picked.title;
        const insert = `${label} `;
        this.buffer = `${this.buffer.slice(0, chComp.token.start)}${insert}${this.buffer.slice(chComp.token.end)}`;
        this.cursor = chComp.token.start + insert.length;
        this.channelSelected = 0;
        this.channelDismissed = true;
        return { kind: 'redraw' };
      }
      const expanded = this.expandPasteTokens(this.buffer);
      const trimmed = expanded.trim();
      if (!trimmed) {
        return { kind: 'redraw' };
      }
      if (this.slashOpen) {
        const chosen = this.slashMatches[Math.min(this.slashSelected, this.slashMatches.length - 1)];
        if (chosen && !trimmed.includes(' ')) {
          this.recordSubmitted(chosen.command);
          this.resetForNextTurn();
          return { kind: 'slash', command: chosen.command, raw: trimmed };
        }
      }
      if (trimmed.startsWith('/')) {
        const cmdToken = trimmed.split(/\s+/)[0].toLowerCase();
        this.recordSubmitted(trimmed);
        this.resetForNextTurn();
        return { kind: 'slash', command: cmdToken, raw: trimmed };
      }
      this.recordSubmitted(trimmed);
      this.resetForNextTurn();
      return { kind: 'submit', text: trimmed };
    }

    // Navigation: Up / Down
    if (name === 'up') {
      if (this.slashOpen) {
        this.slashSelected = (this.slashSelected - 1 + this.slashMatches.length) % this.slashMatches.length;
        return { kind: 'redraw' };
      }
      if (this.channelOpen) {
        const len = this.channelMatches.length;
        this.channelSelected = (this.channelSelected - 1 + len) % len;
        return { kind: 'redraw' };
      }
      if (this.isOnFirstLine() && this.history.length > 0) {
        if (this.historyIndex === -1) {
          this.historyDraft = this.buffer;
          this.historyIndex = this.history.length - 1;
        } else if (this.historyIndex > 0) {
          this.historyIndex--;
        }
        this.buffer = this.history[this.historyIndex];
        this.cursor = this.buffer.length;
        this.slashDismissed = true;
        this.channelDismissed = true;
      }
      return { kind: 'redraw' };
    }

    if (name === 'down') {
      if (this.slashOpen) {
        this.slashSelected = (this.slashSelected + 1) % this.slashMatches.length;
        return { kind: 'redraw' };
      }
      if (this.channelOpen) {
        const len = this.channelMatches.length;
        this.channelSelected = (this.channelSelected + 1) % len;
        return { kind: 'redraw' };
      }
      if (this.isOnLastLine() && this.historyIndex !== -1) {
        if (this.historyIndex < this.history.length - 1) {
          this.historyIndex++;
          this.buffer = this.history[this.historyIndex];
        } else {
          this.historyIndex = -1;
          this.buffer = this.historyDraft;
        }
        this.cursor = this.buffer.length;
        this.slashDismissed = true;
        this.channelDismissed = true;
      }
      return { kind: 'redraw' };
    }

    // Cursor movement
    if (name === 'left') {
      if (this.cursor > 0) this.cursor--;
      return { kind: 'redraw' };
    }
    if (name === 'right') {
      if (this.cursor < this.buffer.length) this.cursor++;
      return { kind: 'redraw' };
    }
    if (name === 'home' || (key.ctrl && name === 'a')) {
      const prevNl = this.buffer.lastIndexOf('\n', Math.max(0, this.cursor - 1));
      this.cursor = prevNl === -1 ? 0 : prevNl + 1;
      return { kind: 'redraw' };
    }
    if (name === 'end' || (key.ctrl && name === 'e')) {
      const nextNl = this.buffer.indexOf('\n', this.cursor);
      this.cursor = nextNl === -1 ? this.buffer.length : nextNl;
      return { kind: 'redraw' };
    }

    // Editing
    if (name === 'backspace') {
      if (this.cursor > 0) {
        this.buffer = this.buffer.slice(0, this.cursor - 1) + this.buffer.slice(this.cursor);
        this.cursor--;
        this.slashSelected = 0;
        this.channelSelected = 0;
        this.channelDismissed = false;
        if (!this.buffer.startsWith('/')) this.slashDismissed = false;
      }
      return { kind: 'redraw' };
    }
    if (name === 'delete') {
      if (this.cursor < this.buffer.length) {
        this.buffer = this.buffer.slice(0, this.cursor) + this.buffer.slice(this.cursor + 1);
      }
      return { kind: 'redraw' };
    }
    if (key.ctrl && name === 'u') {
      this.buffer = this.buffer.slice(this.cursor);
      this.cursor = 0;
      this.slashDismissed = false;
      this.channelDismissed = false;
      return { kind: 'redraw' };
    }
    if (key.ctrl && name === 'w') {
      const before = this.buffer.slice(0, this.cursor).replace(/\S+\s*$/, '').replace(/\s+$/, '');
      this.buffer = before + this.buffer.slice(this.cursor);
      this.cursor = before.length;
      return { kind: 'redraw' };
    }

    // Printable characters
    const ch = typeof str === 'string' ? str : key.sequence;
    if (ch && !key.ctrl && !key.meta && ch.length > 0 && !/[\x00-\x08\x0b-\x1f\x7f]/.test(ch)) {
      const sanitized = ch.replace(/\r\n?/g, '\n');
      this.buffer = `${this.buffer.slice(0, this.cursor)}${sanitized}${this.buffer.slice(this.cursor)}`;
      this.cursor += sanitized.length;
      this.slashSelected = 0;
      this.channelSelected = 0;
      this.channelDismissed = false;
      if (this.buffer.startsWith('/')) {
        this.slashDismissed = false;
      }
    }
    return { kind: 'redraw' };
  }
}

/**
 * Pure, testable choice controller for inline numbered permissions/questions.
 */
export function stepInlineChoice(
  currentIndex: number,
  optionCount: number,
  str: string | undefined,
  key: KeyEventLike = {}
): { nextIndex: number; action: 'move' | 'select' | 'cancel' } {
  const name = key.name || '';
  if (name === 'escape' || (key.ctrl && name === 'c')) {
    return { nextIndex: currentIndex, action: 'cancel' };
  }
  if (name === 'up') {
    return { nextIndex: (currentIndex - 1 + optionCount) % optionCount, action: 'move' };
  }
  if (name === 'down') {
    return { nextIndex: (currentIndex + 1) % optionCount, action: 'move' };
  }
  if (name === 'return' || name === 'enter') {
    return { nextIndex: currentIndex, action: 'select' };
  }
  const digit = (typeof str === 'string' ? str : key.sequence || '').trim();
  if (/^[1-9]$/.test(digit)) {
    const idx = Number(digit) - 1;
    if (idx >= 0 && idx < optionCount) {
      return { nextIndex: idx, action: 'select' };
    }
  }
  return { nextIndex: currentIndex, action: 'move' };
}

/**
 * Open-flow Claude Code-inspired terminal chat UI built purely with TypeScript,
 * Node/Bun readline keypress events, and ANSI escapes (zero native FFI deps).
 */
export class ChatUI implements AgentChatUiAdapter {
  private readonly stdin: ChatUiInputLike;
  private readonly stdout: ChatUiStreamLike;
  private readonly version: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly getStatusMeta: () => ChatStatusMeta;
  private readonly onCycleMode?: () => string | void;
  private readonly isInteractiveTty: boolean;
  private readonly caps: TerminalCaps;
  private readonly composer: ComposerController;
  private readonly overrideCols?: number;
  private readonly overrideRows?: number;
  private readonly themeOpts: { color?: boolean; unicode?: boolean; osc?: boolean };

  private theme: ChatRenderTheme;
  private compactMode: boolean;
  private rawModeActive = false;
  private keypressInitialized = false;
  private activeBlockHeight = 0;
  private activeCursorRow = 0;
  private activeAbortController: AbortController | null = null;
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  private spinnerDrawn = false;
  private shortcutsVisible = false;
  private cleanupInstalled = false;
  private unregisterRestore: (() => void) | null = null;
  private resizeListener: (() => void) | null = null;
  private activeRedraw: (() => void) | null = null;
  private lastCollapsible: { lines: string[]; expanded: boolean } | null = null;
  private bracketedPasteOn = false;
  private kittyKbdOn = false;

  constructor(opts: ChatUiOptions) {
    this.version = opts.version;
    this.stdin = opts.stdin ?? process.stdin;
    this.stdout = opts.stdout ?? process.stdout;
    this.env = opts.env ?? process.env;
    this.now = opts.now ?? (() => Date.now());
    this.overrideCols = opts.columns;
    this.overrideRows = opts.rows;
    this.themeOpts = { color: opts.color, unicode: opts.unicode, osc: opts.osc };
    this.onCycleMode = opts.onCycleMode;
    this.getStatusMeta =
      opts.getStatusMeta ??
      (() => ({
        executionMode: 'ask',
        modelMode: 'auto',
        modelId: 'gemini',
        sessionTokens: 0,
        localSavedCount: 0,
      }));
    this.isInteractiveTty =
      Boolean(this.stdin.isTTY) &&
      Boolean(this.stdout.isTTY) &&
      this.env.TERM !== 'dumb';
    this.caps = getTerminalCaps(this.stdout, {
      env: this.env,
      color: opts.color,
      noAnim: opts.noAnim,
      isTTY: this.isInteractiveTty,
      utf8: opts.unicode,
      osc94: opts.osc,
    });
    this.theme = createChatTheme({
      mode: opts.theme ?? 'auto',
      color: opts.color,
      unicode: opts.unicode,
      osc: opts.osc,
      isTty: this.isInteractiveTty,
      env: this.env,
    });
    const rows = opts.rows ?? this.stdout.rows ?? 40;
    this.compactMode =
      typeof opts.compact === 'boolean'
        ? opts.compact
        : this.columns < 64 || rows < 28;
    this.composer = new ComposerController({
      now: this.now,
      history: opts.initialHistory,
      kittyKeyboard: this.caps.kittyKeyboard,
      getChannels: opts.getChannels,
      getGhostSuggestion: opts.getGhostSuggestion,
    });
    this.installSafetyCleanup();
  }

  get columns(): number {
    return clampCols(this.overrideCols ?? this.stdout.columns ?? 80);
  }

  get rows(): number {
    return Math.max(12, Number.isFinite(this.overrideRows ?? this.stdout.rows) ? Math.floor(this.overrideRows ?? this.stdout.rows ?? 40) : 40);
  }

  get themeMode(): ChatThemeMode {
    return this.theme.mode;
  }

  get isCompact(): boolean {
    return this.compactMode;
  }

  setTheme(mode: ChatThemeMode): void {
    this.theme = createChatTheme({
      mode,
      color: this.themeOpts.color,
      unicode: this.themeOpts.unicode,
      osc: this.themeOpts.osc,
      isTty: this.isInteractiveTty,
      env: this.env,
    });
  }

  setCompact(enabled: boolean): void {
    this.compactMode = Boolean(enabled);
  }

  clearPromptHistoryMemory(): void {
    this.composer.history = [];
    this.composer.historyIndex = -1;
    this.composer.historyDraft = '';
  }

  copyText(text: string): { ok: boolean; method: 'osc52' | 'native' | 'none' } {
    return copyToClipboard(text, this.caps, this.stdout);
  }

  clearScreen(): void {
    this.clearActiveBlock();
    if (this.isInteractiveTty) {
      this.write(`${ESC}[2J${ESC}[H`);
    }
    this.printHeader();
  }

  private write(chunk: string): void {
    this.stdout.write(chunk);
  }

  private writeOsc(state: 0 | 1 | 2 | 3, value = 0): void {
    if (!this.theme.osc) return;
    this.write(`${ESC}]9;4;${state};${Math.max(0, Math.min(100, Math.round(value)))}${BEL}`);
  }

  private showCursor(): void {
    if (this.isInteractiveTty) {
      this.write(`${ESC}[?25h`);
    }
  }

  private hideCursor(): void {
    if (this.isInteractiveTty) {
      this.write(`${ESC}[?25l`);
    }
  }

  private ensureKeypressInit(): void {
    if (this.keypressInitialized || !this.isInteractiveTty) return;
    if (this.stdin === process.stdin) {
      readline.emitKeypressEvents(process.stdin);
    }
    this.keypressInitialized = true;
  }

  private enterRawMode(): void {
    if (!this.isInteractiveTty || this.rawModeActive) return;
    this.ensureKeypressInit();
    if (typeof this.stdin.setRawMode === 'function') {
      this.stdin.setRawMode(true);
    }
    if (typeof this.stdin.resume === 'function') {
      this.stdin.resume();
    }
    this.rawModeActive = true;
    const bp = enableBracketedPaste(this.caps);
    if (bp) {
      this.write(bp);
      this.bracketedPasteOn = true;
    }
    const kk = pushKittyKeyboard(this.caps);
    if (kk) {
      this.write(kk);
      this.kittyKbdOn = true;
    }
  }

  private exitRawMode(): void {
    if (this.kittyKbdOn) {
      this.write(popKittyKeyboard(this.caps));
      this.kittyKbdOn = false;
    }
    if (this.bracketedPasteOn) {
      this.write(disableBracketedPaste(this.caps));
      this.bracketedPasteOn = false;
    }
    if (!this.rawModeActive) return;
    try {
      if (typeof this.stdin.setRawMode === 'function') {
        this.stdin.setRawMode(false);
      }
    } catch {
      // Ignore raw-mode restore failures during shutdown
    }
    this.rawModeActive = false;
  }

  private installSafetyCleanup(): void {
    if (this.cleanupInstalled) return;
    this.cleanupInstalled = true;

    const cleanup = () => {
      this.stopSpinner();
      this.clearActiveBlock();
      this.exitRawMode();
      this.showCursor();
      this.writeOsc(0, 0);
      const resetTitle = resetTabTitle(this.caps);
      if (resetTitle) this.write(resetTitle);
      this.detachResizeListener();
    };

    if (this.stdin === process.stdin) {
      this.unregisterRestore = registerGlobalRestore(cleanup);
    }
  }

  private attachResizeListener(): void {
    if (this.resizeListener || !this.isInteractiveTty || typeof this.stdout.on !== 'function') return;
    this.resizeListener = () => {
      if (this.activeRedraw) {
        this.activeRedraw();
      }
    };
    this.stdout.on('resize', this.resizeListener);
  }

  private detachResizeListener(): void {
    if (!this.resizeListener) return;
    if (typeof this.stdout.off === 'function') {
      this.stdout.off('resize', this.resizeListener);
    } else if (typeof this.stdout.removeListener === 'function') {
      this.stdout.removeListener('resize', this.resizeListener);
    }
    this.resizeListener = null;
  }

  private buildClearBlockSequence(): string {
    if (!this.isInteractiveTty || this.activeBlockHeight <= 0) {
      this.activeBlockHeight = 0;
      this.activeCursorRow = 0;
      return '';
    }
    let seq = '';
    if (this.activeCursorRow > 0) {
      seq += `${ESC}[${this.activeCursorRow}A`;
    }
    seq += '\r';
    for (let i = 0; i < this.activeBlockHeight; i++) {
      seq += `${ESC}[K`;
      if (i < this.activeBlockHeight - 1) seq += '\n';
    }
    if (this.activeBlockHeight > 1) {
      seq += `${ESC}[${this.activeBlockHeight - 1}A`;
    }
    seq += '\r';
    this.activeBlockHeight = 0;
    this.activeCursorRow = 0;
    return seq;
  }

  private clearActiveBlock(): void {
    const seq = this.buildClearBlockSequence();
    if (seq) this.write(seq);
  }

  private renderActiveBlock(lines: string[], cursorRow?: number, cursorCol?: number): void {
    if (!this.isInteractiveTty) {
      this.clearActiveBlock();
      this.write(`${lines.join('\n')}\n`);
      return;
    }
    let buf = this.buildClearBlockSequence();
    for (let i = 0; i < lines.length; i++) {
      buf += `\r${lines[i]}${ESC}[K`;
      if (i < lines.length - 1) buf += '\n';
    }
    this.activeBlockHeight = lines.length;
    const endRow = Math.max(0, lines.length - 1);
    if (typeof cursorRow === 'number' && typeof cursorCol === 'number') {
      const targetRow = Math.max(0, Math.min(endRow, cursorRow));
      if (endRow > targetRow) {
        buf += `${ESC}[${endRow - targetRow}A`;
      }
      buf += `\r${cursorCol > 0 ? `${ESC}[${cursorCol}C` : ''}${ESC}[?25h`;
      this.activeCursorRow = targetRow;
    } else {
      buf += `${ESC}[?25l`;
      this.activeCursorRow = endRow;
    }
    this.write(wrapSync(buf, this.caps));
  }

  private removeKeyListener(listener: (...args: unknown[]) => void): void {
    if (typeof this.stdin.off === 'function') {
      this.stdin.off('keypress', listener);
    } else if (typeof this.stdin.removeListener === 'function') {
      this.stdin.removeListener('keypress', listener);
    }
  }

  printHeader(): void {
    this.clearActiveBlock();
    const lines = renderHeaderLines({
      version: this.version,
      statusMeta: this.getStatusMeta(),
      columns: this.columns,
      theme: this.theme,
    });
    this.write(`${lines.join('\n')}\n`);
  }

  printShortcutsCard(): void {
    this.clearActiveBlock();
    const lines = buildShortcutsCardLines(this.columns, this.theme);
    this.write(`\n${lines.join('\n')}\n`);
  }

  onUserMessage(text: string): void {
    this.clearActiveBlock();
    const cols = this.columns;
    const t = this.theme;
    const safe = sanitizeDisplay(text);
    const prefix = `${t.gPrompt} `;
    const wrapWidth = Math.max(10, cols - prefix.length);
    const wrappedLines: string[] = [];
    for (const rawLine of safe.split('\n')) {
      for (const seg of softWrapPlainLine(rawLine, wrapWidth)) {
        wrappedLines.push(seg);
      }
    }
    this.write('\n');
    wrappedLines.forEach((seg, idx) => {
      const lead = idx === 0 ? prefix : '  ';
      const plain = `${lead}${seg}`;
      if (t.color && t.trueColor) {
        const pad = Math.max(0, cols - plain.length);
        this.write(`${t.cUserBg}${lead}${seg}${' '.repeat(pad)}${t.cReset}\n`);
      } else if (t.color) {
        this.write(`${t.cBold}${lead}${seg}${t.cReset}\n`);
      } else {
        this.write(`${plain}\n`);
      }
    });
  }

  onAssistantMessage(
    text: string,
    meta?: { localFastPath?: boolean; totalTokens?: number }
  ): void {
    this.clearActiveBlock();
    const cols = this.columns;
    const t = this.theme;
    const bullet = `${t.gBullet} `;
    const wrapWidth = Math.max(10, cols - 2);
    const rawLines = sanitizeDisplay(text).split('\n');
    const formattedLines: string[] = [];
    let firstOut = true;

    for (const rawLine of rawLines) {
      if (!rawLine.trim()) {
        formattedLines.push('');
        continue;
      }
      const wrapped = softWrapPlainLine(rawLine, wrapWidth);
      for (const w of wrapped) {
        const formatted = renderInlineMarkdown(w, t);
        if (firstOut) {
          formattedLines.push(`${t.cSky}${bullet}${t.cReset}${formatted}`);
          firstOut = false;
        } else {
          formattedLines.push(`  ${formatted}`);
        }
      }
    }

    if (!this.compactMode) this.write('\n');
    if (formattedLines.length > COLLAPSE_THRESHOLD_LINES) {
      this.lastCollapsible = { lines: formattedLines, expanded: false };
      const { shown } = formatCollapsibleLines(formattedLines, false, t);
      for (const ln of shown) {
        const isFoldHint = ln.startsWith(`${t.gEllipsis} `);
        this.write(isFoldHint ? `  ${t.cDim}${ln}${t.cReset}\n` : `${ln}\n`);
      }
    } else {
      for (const ln of formattedLines) {
        this.write(`${ln}\n`);
      }
    }

    if (meta?.localFastPath) {
      this.write(`  ${t.cDim}0 tok ${t.gSep} local${t.cReset}\n`);
    } else if (typeof meta?.totalTokens === 'number' && meta.totalTokens > 0) {
      this.write(`  ${t.cDim}~${meta.totalTokens} tok${t.cReset}\n`);
    }
  }

  onToolStart(toolName: string, args: Record<string, unknown> = {}): void {
    this.clearActiveBlock();
    const cols = this.columns;
    const t = this.theme;
    const sig = formatCompactToolCall(toolName, args);
    const line = trunc(`${t.gBullet} ${sig}`, cols, t);
    this.write(`${t.cSky}${t.gBullet}${t.cReset} ${line.slice(t.gBullet.length + 1)}\n`);
  }

  onToolEnd(toolName: string, result: unknown): void {
    this.clearActiveBlock();
    const cols = this.columns;
    const t = this.theme;
    const summary = formatCompactToolSummary(toolName, result);
    const wrapped = softWrapPlainLine(summary, Math.max(10, cols - 5)).slice(0, 2);
    wrapped.forEach((line, idx) => {
      const lead = idx === 0 ? `  ${t.gBranch} ` : '    ';
      this.write(`${t.cDim}${lead}${line}${t.cReset}\n`);
    });
  }

  onFailover(ev: AiFailoverEvent): void {
    this.clearActiveBlock();
    const cols = this.columns;
    const t = this.theme;
    const msg = sanitizeDisplay(
      `  ${t.gBranch} switched from ${ev.failedModel} (${ev.reason}) ${t.gArrow} ${ev.nextModel}`
    );
    this.write(`${t.cDim}${trunc(msg, cols, t)}${t.cReset}\n`);
  }

  onStatus(text: string): void {
    this.clearActiveBlock();
    const t = this.theme;
    this.write(`${t.cDim}  ${trunc(sanitizeDisplay(text), Math.max(10, this.columns - 2), t)}${t.cReset}\n`);
  }

  onError(text: string): void {
    this.clearActiveBlock();
    const t = this.theme;
    const wrapped = softWrapPlainLine(sanitizeDisplay(text), Math.max(10, this.columns - 2));
    wrapped.forEach((line, idx) => {
      if (idx === 0) {
        this.write(`${t.cErr}${t.gBullet}${t.cReset} ${line}\n`);
      } else {
        this.write(`  ${line}\n`);
      }
    });
  }

  /**
   * Temporarily exits raw mode and clears the composer so external `@clack/prompts`
   * flows or `Spotlight Sweep` progress bars run cleanly without collision.
   */
  async withSuspendedRawMode<T>(fn: () => Promise<T>): Promise<T> {
    const wasRaw = this.rawModeActive;
    this.stopSpinner();
    this.clearActiveBlock();
    this.detachResizeListener();
    this.exitRawMode();
    this.showCursor();
    this.writeOsc(0, 0);
    try {
      return await fn();
    } finally {
      if (wasRaw && this.isInteractiveTty) {
        this.enterRawMode();
      }
    }
  }

  private stopSpinner(): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
    if (this.spinnerDrawn && this.isInteractiveTty) {
      this.write(`\r${ESC}[K`);
      this.spinnerDrawn = false;
    }
    this.writeOsc(0, 0);
  }

  /**
   * Runs an async AI/network operation with a live Claude Code-style spinner above
   * the composer, OSC 9;4 taskbar progress, and Esc-key AbortController cancellation.
   */
  async withThinking<T>(
    label: string,
    fn: (ctx: { signal: AbortSignal; update: (nextLabel: string) => void }) => Promise<T>
  ): Promise<{ cancelled: false; value: T; elapsedMs: number } | { cancelled: true; elapsedMs: number }> {
    const startMs = this.now();
    const controller = new AbortController();
    this.activeAbortController = controller;
    let currentLabel = sanitizeDisplay(label);
    let frameIdx = 0;
    const frames = this.theme.unicode ? THINKING_FRAMES_UNICODE : THINKING_FRAMES_ASCII;

    const renderFrame = () => {
      if (!this.isInteractiveTty || this.caps.noAnim) return;
      const frame = frames[frameIdx++ % frames.length];
      const elapsed = formatElapsed(Math.max(0, this.now() - startMs));
      const hint = `(${elapsed} ${this.theme.gSep} Esc to cancel)`;
      const maxLabel = Math.max(8, this.columns - hint.length - 4);
      const shown = trunc(`${currentLabel}${this.theme.gEllipsis}`, maxLabel, this.theme);
      this.spinnerDrawn = true;
      this.write(
        wrapSync(
          `\r${this.theme.cSky}${frame}${this.theme.cReset} ${shown} ${this.theme.cDim}${hint}${this.theme.cReset}${ESC}[K`,
          this.caps
        )
      );
    };

    let ctrlCArmed = false;
    const onKey = (_str: unknown, rawKey: unknown) => {
      const key = (rawKey || {}) as KeyEventLike;
      if (key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        if (!controller.signal.aborted) {
          controller.abort();
        }
        if (key.ctrl && key.name === 'c') ctrlCArmed = true;
      }
    };

    if (this.isInteractiveTty && !this.caps.noAnim) {
      this.clearActiveBlock();
      this.enterRawMode();
      this.hideCursor();
      this.writeOsc(3, 0);
      const tt = setTabTitle(`MirrorGram · ${currentLabel}`, this.caps);
      if (tt) this.write(tt);
      this.stdin.on('keypress', onKey);
      renderFrame();
      this.spinnerTimer = setInterval(renderFrame, 120);
      if (typeof this.spinnerTimer.unref === 'function') this.spinnerTimer.unref();
    } else {
      this.write(`... ${currentLabel}\n`);
    }

    try {
      const value = await fn({
        signal: controller.signal,
        update: (next) => {
          const clean = sanitizeDisplay(next).trim();
          if (clean) {
            currentLabel = clean;
            renderFrame();
          }
        },
      });
      const elapsedMs = Math.max(0, this.now() - startMs);
      this.stopSpinner();
      const rt = resetTabTitle(this.caps);
      if (rt) this.write(rt);
      if (elapsedMs >= 20_000) {
        const n = notifyDone('MirrorGram AI', `${currentLabel} (${formatElapsed(elapsedMs)})`, this.caps, this.env);
        if (n) this.write(n);
      }
      if (controller.signal.aborted) {
        this.onStatus(`Cancelled after ${formatElapsed(elapsedMs)}${ctrlCArmed ? ' (press Ctrl+C twice at prompt to exit)' : ''}`);
        return { cancelled: true, elapsedMs };
      }
      return { cancelled: false, value, elapsedMs };
    } catch (err) {
      const elapsedMs = Math.max(0, this.now() - startMs);
      this.stopSpinner();
      const rt = resetTabTitle(this.caps);
      if (rt) this.write(rt);
      if (controller.signal.aborted) {
        this.onStatus(`Cancelled after ${formatElapsed(elapsedMs)}`);
        return { cancelled: true, elapsedMs };
      }
      throw err;
    } finally {
      if (this.isInteractiveTty && !this.caps.noAnim) {
        this.removeKeyListener(onKey);
        this.showCursor();
      }
      this.activeAbortController = null;
    }
  }

  /**
   * Reads one prompt line or slash command from the open-flow composer.
   */
  async readPrompt(): Promise<ComposerReadResult> {
    if (!this.isInteractiveTty) {
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stderr,
      });
      return await new Promise<ComposerReadResult>((resolve) => {
        let settled = false;
        const finish = (res: ComposerReadResult) => {
          if (settled) return;
          settled = true;
          rl.close();
          resolve(res);
        };
        rl.on('close', () => finish({ type: 'exit' }));
        rl.question('> ', (answer) => {
          const trimmed = String(answer || '').trim();
          if (!trimmed) return finish({ type: 'exit' });
          if (trimmed.startsWith('/')) {
            return finish({
              type: 'slash',
              command: trimmed.split(/\s+/)[0].toLowerCase(),
              raw: trimmed,
            });
          }
          finish({ type: 'submit', text: trimmed });
        });
      });
    }

    this.enterRawMode();
    this.attachResizeListener();

    const draw = () => {
      const chComp = this.composer.channelCompletion;
      const rendered = renderComposerLines(
        {
          buffer: this.composer.buffer,
          cursor: this.composer.cursor,
          focused: true,
          slashOpen: this.composer.slashOpen,
          slashMatches: this.composer.slashMatches,
          slashSelected: this.composer.slashSelected,
          channelOpen: Boolean(chComp && chComp.matches.length > 0),
          channelMatches: chComp?.matches ?? [],
          channelSelected: this.composer.channelSelected,
          ghostSuggestion: this.composer.activeGhost,
          compact: this.compactMode,
          hint: this.composer.hint,
          statusMeta: this.getStatusMeta(),
        },
        this.columns,
        this.theme
      );
      this.renderActiveBlock(rendered.lines, rendered.cursorRow, rendered.cursorCol);
    };

    this.activeRedraw = draw;
    draw();

    return await new Promise<ComposerReadResult>((resolve) => {
      const onKey = (strArg: unknown, keyArg: unknown) => {
        const str = typeof strArg === 'string' ? strArg : undefined;
        const key = (keyArg || {}) as KeyEventLike;
        const action = this.composer.handleKey(str, key);

        if (action.kind === 'cycle_mode') {
          const flash = this.onCycleMode?.();
          if (typeof flash === 'string' && flash.trim()) {
            this.composer.hint = flash.trim();
          }
          draw();
          return;
        }
        if (action.kind === 'toggle_shortcuts') {
          this.clearActiveBlock();
          this.shortcutsVisible = !this.shortcutsVisible;
          if (this.shortcutsVisible) {
            this.printShortcutsCard();
          }
          draw();
          return;
        }
        if (action.kind === 'toggle_expand') {
          this.clearActiveBlock();
          if (this.lastCollapsible) {
            this.lastCollapsible.expanded = !this.lastCollapsible.expanded;
            const { shown } = formatCollapsibleLines(
              this.lastCollapsible.lines,
              this.lastCollapsible.expanded,
              this.theme
            );
            this.write(
              `\n${this.theme.cDim}${this.lastCollapsible.expanded ? 'Expanded output (Ctrl+O to collapse):' : 'Collapsed output:'}${this.theme.cReset}\n`
            );
            for (const ln of shown) {
              const isFoldHint = ln.startsWith(`${this.theme.gEllipsis} `);
              this.write(isFoldHint ? `  ${this.theme.cDim}${ln}${this.theme.cReset}\n` : `${ln}\n`);
            }
          } else {
            this.composer.hint = 'No long output to expand yet';
          }
          draw();
          return;
        }
        if (action.kind === 'clear_screen') {
          this.clearScreen();
          draw();
          return;
        }
        if (action.kind === 'submit') {
          this.removeKeyListener(onKey);
          this.activeRedraw = null;
          this.detachResizeListener();
          this.clearActiveBlock();
          resolve({ type: 'submit', text: action.text });
          return;
        }
        if (action.kind === 'slash') {
          this.removeKeyListener(onKey);
          this.activeRedraw = null;
          this.detachResizeListener();
          this.clearActiveBlock();
          resolve({ type: 'slash', command: action.command, raw: action.raw });
          return;
        }
        if (action.kind === 'exit') {
          this.removeKeyListener(onKey);
          this.activeRedraw = null;
          this.detachResizeListener();
          this.clearActiveBlock();
          resolve({ type: 'exit' });
          return;
        }
        draw();
      };

      this.stdin.on('keypress', onKey);
    });
  }

  /**
   * Inline Claude Code-style numbered selection prompt (`↑`/`↓` + Enter, digit `1`-`9`, `Esc`).
   */
  async askChoice(params: InlineChoiceParams): Promise<InlineChoiceResult> {
    const totalCount = params.options.length + (params.allowCustom ? 1 : 0);
    if (totalCount === 0) return { type: 'cancelled' };

    if (!this.isInteractiveTty) {
      this.write(`${renderChoiceLines(params, 0, this.columns, this.theme).join('\n')}\n`);
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
      return await new Promise<InlineChoiceResult>((resolve) => {
        let settled = false;
        const done = (res: InlineChoiceResult) => {
          if (settled) return;
          settled = true;
          rl.close();
          resolve(res);
        };
        rl.on('close', () => done({ type: 'cancelled' }));
        rl.question('> ', (answer) => {
          const trimmed = String(answer || '').trim();
          if (!trimmed) return done({ type: 'cancelled' });
          const num = Number(trimmed);
          if (Number.isInteger(num) && num >= 1 && num <= params.options.length) {
            return done({ type: 'selected', index: num - 1, value: params.options[num - 1] });
          }
          if (params.allowCustom) {
            return done({ type: 'custom', value: trimmed });
          }
          done({ type: 'cancelled' });
        });
      });
    }

    this.enterRawMode();
    this.attachResizeListener();
    let selected = Math.max(0, Math.min(totalCount - 1, params.defaultIndex ?? 0));

    const draw = () => {
      const lines = renderChoiceLines(params, selected, this.columns, this.theme);
      this.renderActiveBlock(lines);
    };

    this.activeRedraw = draw;
    draw();

    const chosenIdx = await new Promise<number | null>((resolve) => {
      const onKey = (strArg: unknown, keyArg: unknown) => {
        const str = typeof strArg === 'string' ? strArg : undefined;
        const key = (keyArg || {}) as KeyEventLike;
        const step = stepInlineChoice(selected, totalCount, str, key);
        selected = step.nextIndex;
        if (step.action === 'cancel') {
          this.removeKeyListener(onKey);
          this.activeRedraw = null;
          this.detachResizeListener();
          this.clearActiveBlock();
          this.showCursor();
          resolve(null);
          return;
        }
        if (step.action === 'select') {
          this.removeKeyListener(onKey);
          this.activeRedraw = null;
          this.detachResizeListener();
          this.clearActiveBlock();
          this.showCursor();
          resolve(selected);
          return;
        }
        draw();
      };
      this.stdin.on('keypress', onKey);
    });

    if (chosenIdx === null) {
      this.onStatus(`Cancelled: ${params.title}`);
      return { type: 'cancelled' };
    }

    if (params.allowCustom && chosenIdx === params.options.length) {
      const custom = await this.readInlineCustomText(params.title);
      if (custom === null) return { type: 'cancelled' };
      return { type: 'custom', value: custom };
    }

    const pickedLabel = params.options[chosenIdx];
    this.onStatus(`${this.theme.gBranch} Selected: ${pickedLabel}`);
    return { type: 'selected', index: chosenIdx, value: pickedLabel };
  }

  private async readInlineCustomText(label: string): Promise<string | null> {
    this.onStatus(label);
    const saved = this.composer.buffer;
    const savedCursor = this.composer.cursor;
    this.composer.resetForNextTurn();
    try {
      const res = await this.readPrompt();
      if (res.type === 'exit') return null;
      if (res.type === 'submit') return res.text;
      if (res.type === 'slash') return res.raw;
      return null;
    } finally {
      this.composer.buffer = saved;
      this.composer.cursor = savedCursor;
    }
  }

  async confirmPlan(params: InlineConfirmPlanParams): Promise<'run' | 'dry_run' | 'cancel'> {
    const options = params.allowDryRun === false
      ? ['Yes, run this', 'Copy CLI command', 'No, cancel']
      : ['Yes, run this', 'Preview only (--dry-run)', 'Copy CLI command', 'No, cancel'];

    if (!this.isInteractiveTty) {
      const res = await this.askChoice({
        title: params.summary,
        details: params.details,
        command: params.command,
        warnings: params.warnings,
        options,
        allowCustom: false,
        defaultIndex: params.isDestructive ? options.length - 1 : 0,
      });
      if (res.type !== 'selected') return 'cancel';
      if (res.index === 0) return 'run';
      if (params.allowDryRun !== false && res.index === 1) return 'dry_run';
      const copyIdx = params.allowDryRun === false ? 1 : 2;
      if (res.index === copyIdx) {
        const cp = this.copyText(params.command);
        this.onStatus(cp.ok ? 'Copied command to clipboard.' : `Command: ${params.command}`);
        return 'cancel';
      }
      return 'cancel';
    }

    while (true) {
      this.enterRawMode();
      this.attachResizeListener();
      let selected = Math.max(
        0,
        Math.min(options.length - 1, params.isDestructive ? options.length - 1 : 0)
      );
      const copyIdx = params.allowDryRun === false ? 1 : 2;
      const choiceParams: InlineChoiceParams = {
        title: params.summary,
        details: params.details,
        command: params.command,
        warnings: params.warnings,
        options,
        allowCustom: false,
      };

      const draw = () => {
        const lines = renderChoiceLines(choiceParams, selected, this.columns, this.theme);
        this.renderActiveBlock(lines);
      };

      this.activeRedraw = draw;
      draw();

      const outcome = await new Promise<'select' | 'copy' | 'cancel'>((resolve) => {
        const onKey = (strArg: unknown, keyArg: unknown) => {
          const str = typeof strArg === 'string' ? strArg : undefined;
          const key = (keyArg || {}) as KeyEventLike;
          if ((str === 'c' || str === 'C') && !key.ctrl && !key.meta) {
            this.removeKeyListener(onKey);
            this.activeRedraw = null;
            this.detachResizeListener();
            this.clearActiveBlock();
            this.showCursor();
            resolve('copy');
            return;
          }
          const step = stepInlineChoice(selected, options.length, str, key);
          selected = step.nextIndex;
          if (step.action === 'cancel') {
            this.removeKeyListener(onKey);
            this.activeRedraw = null;
            this.detachResizeListener();
            this.clearActiveBlock();
            this.showCursor();
            resolve('cancel');
            return;
          }
          if (step.action === 'select') {
            this.removeKeyListener(onKey);
            this.activeRedraw = null;
            this.detachResizeListener();
            this.clearActiveBlock();
            this.showCursor();
            resolve('select');
            return;
          }
          draw();
        };
        this.stdin.on('keypress', onKey);
      });

      if (outcome === 'copy' || (outcome === 'select' && selected === copyIdx)) {
        const cp = this.copyText(params.command);
        this.onStatus(cp.ok ? 'Copied command to clipboard.' : `Command: ${params.command}`);
        continue;
      }
      if (outcome === 'cancel') {
        this.onStatus(`Cancelled: ${params.summary}`);
        return 'cancel';
      }
      if (selected === 0) return 'run';
      if (params.allowDryRun !== false && selected === 1) return 'dry_run';
      return 'cancel';
    }
  }

  close(): void {
    this.stopSpinner();
    this.clearActiveBlock();
    this.detachResizeListener();
    this.exitRawMode();
    this.showCursor();
    this.writeOsc(0, 0);
    const rt = resetTabTitle(this.caps);
    if (rt) this.write(rt);
    if (this.unregisterRestore) {
      this.unregisterRestore();
      this.unregisterRestore = null;
    }
  }
}

export { stripAnsiText, visibleLength };
