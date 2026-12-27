import { redactText } from '../../server/paths.ts';
import {
  getTerminalCaps,
  link,
  notifyDone,
  registerGlobalRestore,
  resetTabTitle,
  setTabTitle,
  wrapSync,
  type TerminalCaps,
} from './terminal_caps.ts';

export const SPINNER_FRAMES_UNICODE = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;
export const SPINNER_FRAMES_ASCII = ['-', '\\', '|', '/'] as const;

export const DEFAULT_THROTTLE_MS = 100;
export const DEFAULT_SLOW_AFTER_MS = 8000;

export const CREATOR_NAME = 'Hanzala Bhoraniya';
export const CREATOR_HANDLE = '@HanzalaBhoraniya';
export const REPO_URL = 'https://github.com/HanzalaBhoraniya/MirrorGram';
export const REPO_SHORT_URL = 'github.com/HanzalaBhoraniya/MirrorGram';
export const CREDIT_UTF8 = 'MirrorGram — crafted by Hanzala Bhoraniya';
export const CREDIT_COMPACT = 'MirrorGram · Hanzala Bhoraniya';
export const CREDIT_ASCII = 'MirrorGram - crafted by Hanzala Bhoraniya';

const ESC = '\x1b';
const BEL = '\x07';
const ANSI_RE = /\x1B(?:\[[0-9;?]*[A-Za-z]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

export interface ProgressStreamLike {
  isTTY?: boolean;
  columns?: number;
  write: (chunk: string) => unknown;
}

export interface ProgressBaseOptions {
  /** Override output stream (defaults to process.stderr). Never writes to stdout. */
  stream?: ProgressStreamLike;
  /** Silence all output (e.g. when --json is active). */
  json?: boolean;
  /** Disable ANSI color/cursor escapes (auto-disabled when non-TTY or NO_COLOR). */
  color?: boolean;
  /** Disable 10 FPS redraws, spinners, and Spotlight wave animation (--no-anim). */
  noAnim?: boolean;
  /** Optional OSC 2 tab title label while active (e.g. "MirrorGram download"). */
  tabTitle?: string;
  /** Emit silent OSC 9/777 alert when task takes >= N ms (default 20_000 on interactive TTY). */
  notifyOnLongMs?: number;
  /** Override environment variables (for tests). */
  env?: NodeJS.ProcessEnv;
  /** Override terminal column width (for tests). */
  columns?: number;
  /** Override Unicode glyph support (for tests). */
  unicode?: boolean;
  /** Override OSC 9;4 gating (for tests). */
  osc?: boolean;
  /** Override clock function (for deterministic tests). */
  now?: () => number;
  /** Minimum redraw interval in ms (default 100 ms). */
  throttleMs?: number;
  /** Print a trailing plain milestone line when non-TTY. Default true. */
  plainMilestones?: boolean;
}

export interface SpinnerOptions extends ProgressBaseOptions {
  /** Show calm "still waiting (Ctrl+C to cancel)" hint after this many ms (default 8000). */
  slowAfterMs?: number;
  /** Delay before showing initial spinner frame to avoid flicker on instant ops (default 0). */
  delayMs?: number;
  /** Tick interval in ms (default 100). */
  intervalMs?: number;
}

export interface ByteProgressOptions extends ProgressBaseOptions {
  /** Render the 2-line Spotlight Sweep style (credit line illuminated left-to-right + hairline track). */
  spotlight?: boolean;
  /** Optional short header line printed once above the 2-line sweep (e.g. full update asset filename). */
  headerLine?: string;
  /** Optional override for the Spotlight credit line text. */
  creditText?: string;
}

export interface ByteProgressHandle {
  update: (bytes: number, detail?: string) => void;
  add: (deltaBytes: number, detail?: string) => void;
  setTotal: (totalBytes: number) => void;
  finish: (summaryText?: string) => void;
  fail: (reason: string) => void;
  clear: () => void;
}

export interface ItemProgressHandle {
  tick: (delta?: number, detail?: string) => void;
  set: (done: number, detail?: string) => void;
  skip: (reason?: string, delta?: number) => void;
  fail: (reason?: string, delta?: number) => void;
  /** Show a live 1-second ticking pause/FloodWait countdown. */
  pause: (message: string, remainingSec: number) => Promise<void>;
  /** Update pause display without sleeping (for external countdown loops). */
  renderPause: (message: string, remainingSec: number) => void;
  finish: (summaryText?: string) => void;
  abort: (reason?: string) => void;
  clear: () => void;
}

export interface StepTrackerHandle {
  startStep: (index: number, labelOverride?: string) => void;
  completeStep: (summary?: string) => void;
  failStep: (reason: string) => void;
  runSpinnerStep: <T>(
    index: number,
    label: string,
    fn: (update: (newLabel: string) => void) => Promise<T>,
    opts?: SpinnerOptions
  ) => Promise<T>;
  createByteStep: (
    index: number,
    label: string,
    totalBytes: number,
    opts?: ByteProgressOptions
  ) => ByteProgressHandle;
  createItemStep: (
    index: number,
    label: string,
    totalItems: number,
    opts?: ProgressBaseOptions
  ) => ItemProgressHandle;
  finish: (summary?: string) => void;
}

interface ActiveProgressEntry {
  clearLine: () => void;
  cleanup: () => void;
}

const activeEntries = new Set<ActiveProgressEntry>();
let signalHandlersInstalled = false;

function ensureCleanupHandlersInstalled(): void {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;

  registerGlobalRestore(() => {
    for (const entry of [...activeEntries]) {
      try {
        entry.cleanup();
      } catch {
        // Ignore cleanup errors during process shutdown
      }
    }
    activeEntries.clear();
  });
}

/**
 * Clears any currently rendered in-place progress line on stderr so `@clack/prompts`
 * questions or warning logs never overlap or collide with live progress output.
 */
export function clearActiveProgress(): void {
  for (const entry of activeEntries) {
    try {
      entry.clearLine();
    } catch {
      // Ignore stream errors
    }
  }
}

export function stripAnsiText(text: string): string {
  return String(text || '').replace(ANSI_RE, '');
}

export function visibleLength(text: string): number {
  return stripAnsiText(text).length;
}

/**
 * Truncates a plain-text string (no ANSI escapes inside) to fit `maxCols` cleanly.
 */
export function truncatePlain(text: string, maxCols: number): string {
  const clean = String(text || '').replace(/[\r\n]+/g, ' ');
  if (maxCols <= 0) return '';
  if (clean.length <= maxCols) return clean;
  if (maxCols <= 3) return clean.slice(0, maxCols);
  return `${clean.slice(0, maxCols - 1)}…`;
}

export function truncatePlainAscii(text: string, maxCols: number): string {
  const clean = String(text || '').replace(/[\r\n]+/g, ' ');
  if (maxCols <= 0) return '';
  if (clean.length <= maxCols) return clean;
  if (maxCols <= 3) return clean.slice(0, maxCols);
  return `${clean.slice(0, maxCols - 3)}...`;
}

export function formatBytes(bytes: number): string {
  const n = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatSpeed(bytesPerSec: number): string {
  const v = Math.max(0, Number.isFinite(bytesPerSec) ? bytesPerSec : 0);
  if (v < 1024 * 1024 && v >= 1024) return `${(v / 1024).toFixed(1)} KB/s`;
  return `${(v / (1024 * 1024)).toFixed(1)} MB/s`;
}

export function formatElapsed(ms: number): string {
  const clamped = Math.max(0, Number.isFinite(ms) ? ms : 0);
  if (clamped < 60_000) {
    return `${(clamped / 1000).toFixed(1)}s`;
  }
  const totalSec = Math.floor(clamped / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return `${mins}m ${String(secs).padStart(2, '0')}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${String(remMins).padStart(2, '0')}m`;
}

export function formatEta(remainingBytesOrItems: number, ratePerSec: number): string {
  if (!Number.isFinite(remainingBytesOrItems) || remainingBytesOrItems <= 0) return '0s';
  if (!Number.isFinite(ratePerSec) || ratePerSec <= 0) return '--';
  const totalSec = Math.ceil(remainingBytesOrItems / ratePerSec);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}m${String(secs).padStart(2, '0')}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h${String(remMins).padStart(2, '0')}m`;
}

export function shouldUseUnicode(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.WT_SESSION || env.KITTY_WINDOW_ID) return true;
  if (['ghostty', 'kitty', 'iTerm.app', 'WezTerm'].includes(String(env.TERM_PROGRAM || ''))) {
    return true;
  }
  const loc = String(env.LC_ALL || env.LC_CTYPE || env.LANG || '');
  if (/utf-?8/i.test(loc)) return true;
  if (process.platform === 'win32') return false;
  return loc === '' ? true : false;
}

export function supportsTrueColor(
  env: NodeJS.ProcessEnv = process.env,
  isTty: boolean = Boolean(process.stderr.isTTY)
): boolean {
  if (!isTty) return false;
  const ct = String(env.COLORTERM || '').toLowerCase();
  if (ct.includes('truecolor') || ct.includes('24bit')) return true;
  const term = String(env.TERM || '').toLowerCase();
  if (/(256color|direct|kitty|ghostty|wezterm)/.test(term)) return true;
  if (env.WT_SESSION) return true;
  if (['ghostty', 'kitty', 'iTerm.app', 'WezTerm'].includes(String(env.TERM_PROGRAM || ''))) {
    return true;
  }
  return false;
}

/**
 * Strictly gates native terminal tab/taskbar progress (`OSC 9;4`) to supporting
 * interactive terminals only (never Termux, `dumb`, or non-TTY streams).
 */
export function supportsOscProgress(
  env: NodeJS.ProcessEnv = process.env,
  isTty: boolean = Boolean(process.stderr.isTTY)
): boolean {
  if (!isTty) return false;
  if (env.TERM === 'dumb') return false;
  if (env.TERMUX_VERSION || String(env.PREFIX || '').includes('com.termux')) return false;
  if (env.WT_SESSION || env.KITTY_WINDOW_ID) return true;
  return ['ghostty', 'kitty', 'iTerm.app', 'WezTerm'].includes(String(env.TERM_PROGRAM || ''));
}

interface ResolvedRenderEnv {
  stream: ProgressStreamLike;
  env: NodeJS.ProcessEnv;
  caps: TerminalCaps;
  json: boolean;
  interactive: boolean;
  noAnim: boolean;
  color: boolean;
  trueColor: boolean;
  unicode: boolean;
  osc: boolean;
  tabTitle?: string;
  notifyOnLongMs: number;
  columns: number;
  now: () => number;
  throttleMs: number;
  plainMilestones: boolean;
  cSky: string;
  cEdge: string;
  cUnlit: string;
  cDim: string;
  cWire: string;
  cOk: string;
  cWarn: string;
  cErr: string;
  cReset: string;
  gFill: string;
  gDot: string;
  gWire: string;
  gCheck: string;
  gCross: string;
  gPause: string;
  gSep: string;
}

function resolveRenderEnv(opts: ProgressBaseOptions = {}): ResolvedRenderEnv {
  const env = opts.env ?? process.env;
  const stream = opts.stream ?? process.stderr;
  const json = Boolean(opts.json);
  const isTty = Boolean(stream.isTTY);
  const caps = getTerminalCaps(stream, {
    env,
    color: opts.color,
    noAnim: opts.noAnim,
    json,
    isTTY: isTty,
    utf8: opts.unicode,
    osc94: opts.osc,
  });
  const noColorEnv = env.NO_COLOR !== undefined && env.NO_COLOR !== '';
  const noAnim = caps.noAnim;
  const color =
    !json &&
    isTty &&
    env.TERM !== 'dumb' &&
    opts.color !== false &&
    !noColorEnv;
  const interactive = !json && isTty && env.TERM !== 'dumb' && opts.color !== false && !noAnim;
  const trueColor = color && supportsTrueColor(env, isTty);
  const unicode = opts.unicode ?? (isTty && env.TERM !== 'dumb' && opts.color !== false ? shouldUseUnicode(env) : false);
  const osc = !json && (opts.osc ?? supportsOscProgress(env, isTty));
  const rawCols = opts.columns ?? stream.columns ?? 80;
  const columns = Math.max(24, Number.isFinite(rawCols) ? Math.floor(rawCols) : 80);

  return {
    stream,
    env,
    caps,
    json,
    interactive,
    noAnim,
    color,
    trueColor,
    unicode,
    osc,
    tabTitle: opts.tabTitle,
    notifyOnLongMs: opts.notifyOnLongMs ?? 20_000,
    columns,
    now: opts.now ?? (() => Date.now()),
    throttleMs: Math.max(16, opts.throttleMs ?? DEFAULT_THROTTLE_MS),
    plainMilestones: opts.plainMilestones !== false,
    cSky: color ? (trueColor ? `${ESC}[38;2;42;171;238m` : `${ESC}[36m`) : '',
    cEdge: color ? (trueColor ? `${ESC}[1;38;2;244;244;245m` : `${ESC}[1;37m`) : '',
    cUnlit: color ? (trueColor ? `${ESC}[38;2;90;94;102m` : `${ESC}[90m`) : '',
    cDim: color ? (trueColor ? `${ESC}[38;2;113;113;122m` : `${ESC}[90m`) : '',
    cWire: color ? (trueColor ? `${ESC}[38;2;63;63;70m` : `${ESC}[90m`) : '',
    cOk: color ? (trueColor ? `${ESC}[38;2;34;197;94m` : `${ESC}[32m`) : '',
    cWarn: color ? `${ESC}[33m` : '',
    cErr: color ? `${ESC}[31m` : '',
    cReset: color ? `${ESC}[0m` : '',
    gFill: unicode ? '━' : '=',
    gDot: unicode ? '●' : '>',
    gWire: unicode ? '─' : '-',
    gCheck: unicode ? '✓' : 'OK',
    gCross: unicode ? '✗' : 'ERR',
    gPause: unicode ? '⏸' : '||',
    gSep: unicode ? '·' : '-',
  };
}

function writeOsc(r: ResolvedRenderEnv, state: 0 | 1 | 2 | 3, value: number): void {
  if (!r.osc) return;
  const clamped = Math.max(0, Math.min(100, Math.round(value)));
  r.stream.write(`${ESC}]9;4;${state};${clamped}${BEL}`);
}

function writeFrameSync(r: ResolvedRenderEnv, frame: string): void {
  r.stream.write(wrapSync(frame, r.caps));
}

function emitTabTitle(r: ResolvedRenderEnv, title: string): void {
  const seq = setTabTitle(title, r.caps);
  if (seq && !r.json) r.stream.write(seq);
}

function clearTabTitle(r: ResolvedRenderEnv): void {
  const seq = resetTabTitle(r.caps);
  if (seq && !r.json) r.stream.write(seq);
}

function maybeNotifyLongTask(
  r: ResolvedRenderEnv,
  elapsedMs: number,
  title: string,
  body: string
): void {
  if (r.json || elapsedMs < r.notifyOnLongMs) return;
  const seq = notifyDone(title, body, r.caps, r.env);
  if (seq) r.stream.write(seq);
}

function hideCursor(r: ResolvedRenderEnv): boolean {
  if (!r.interactive) return false;
  r.stream.write(`${ESC}[?25l`);
  return true;
}

function showCursor(r: ResolvedRenderEnv, wasHidden: boolean): void {
  if (wasHidden && r.interactive) {
    r.stream.write(`${ESC}[?25h`);
  }
}

function sanitizeReason(reason: unknown): string {
  const raw = reason instanceof Error ? reason.message : String(reason ?? 'Failed');
  return redactText(raw).replace(/[\r\n]+/g, ' ').trim().slice(0, 140);
}

function buildHairlineBar(
  r: ResolvedRenderEnv,
  width: number,
  ratio: number,
  indeterminateFrame?: number
): string {
  const w = Math.max(6, Math.floor(width));
  if (indeterminateFrame !== undefined) {
    const seg = Math.max(2, Math.min(6, Math.floor(w / 4)));
    const travel = Math.max(0, w - seg);
    let pos = 0;
    if (travel > 0) {
      const period = travel * 2;
      const phase = indeterminateFrame % period;
      pos = phase <= travel ? phase : period - phase;
    }
    const after = Math.max(0, w - pos - seg);
    return `${r.cWire}${r.gWire.repeat(pos)}${r.cSky}${r.gFill.repeat(seg)}${r.cWire}${r.gWire.repeat(after)}${r.cReset}`;
  }

  const clamped = Math.max(0, Math.min(1, ratio));
  const filled = Math.round(clamped * w);
  if (filled <= 0) {
    return `${r.cEdge}${r.gDot}${r.cWire}${r.gWire.repeat(Math.max(0, w - 1))}${r.cReset}`;
  }
  if (filled >= w) {
    return `${r.cSky}${r.gFill.repeat(w)}${r.cReset}`;
  }
  return `${r.cSky}${r.gFill.repeat(filled - 1)}${r.cEdge}${r.gDot}${r.cWire}${r.gWire.repeat(w - filled)}${r.cReset}`;
}

function pickCreditText(r: ResolvedRenderEnv, override?: string): string {
  if (override && override.trim()) return override.trim();
  if (!r.unicode) return CREDIT_ASCII;
  if (r.columns < 64) return CREDIT_COMPACT;
  return CREDIT_UTF8;
}

function renderSpotlightCredit(
  r: ResolvedRenderEnv,
  text: string,
  ratio: number,
  indeterminateFrame?: number,
  done?: boolean
): string {
  if (!text) return '';
  if (!r.color) return text;
  if (done) {
    return `${r.cSky}${text}${r.cReset}`;
  }
  if (indeterminateFrame !== undefined) {
    const waveLen = Math.min(7, Math.max(3, text.length));
    const travel = Math.max(0, text.length - waveLen);
    let pos = 0;
    if (travel > 0) {
      const period = travel * 2;
      const phase = indeterminateFrame % period;
      pos = phase <= travel ? phase : period - phase;
    }
    const end = Math.min(text.length, pos + waveLen);
    const center = Math.floor((pos + end - 1) / 2);
    const pre = text.slice(0, pos);
    const leftLit = text.slice(pos, center);
    const mid = text.slice(center, center + 1);
    const rightLit = text.slice(center + 1, end);
    const post = text.slice(end);
    return `${r.cUnlit}${pre}${r.cSky}${leftLit}${r.cEdge}${mid}${r.cSky}${rightLit}${r.cUnlit}${post}${r.cReset}`;
  }

  const clamped = Math.max(0, Math.min(1, ratio));
  const litCount = Math.round(clamped * text.length);
  if (litCount <= 0) {
    return `${r.cEdge}${text.slice(0, 1)}${r.cUnlit}${text.slice(1)}${r.cReset}`;
  }
  if (litCount >= text.length) {
    return `${r.cSky}${text}${r.cReset}`;
  }
  const lit = text.slice(0, litCount - 1);
  const edge = text.slice(litCount - 1, litCount);
  const unlit = text.slice(litCount);
  return `${r.cSky}${lit}${r.cEdge}${edge}${r.cUnlit}${unlit}${r.cReset}`;
}

/**
 * Wraps an indeterminate async operation with a smooth Braille spinner, live ticking
 * elapsed timer, optional multi-phase `update(label)` callback, slow-task hint after
 * `slowAfterMs`, and guaranteed cursor + `OSC 9;4` cleanup.
 */
export async function withSpinner<T>(
  initialLabel: string,
  fn: (update: (newLabel: string) => void) => Promise<T>,
  opts: SpinnerOptions = {}
): Promise<T> {
  const r = resolveRenderEnv(opts);
  const startMs = r.now();
  const slowAfterMs = opts.slowAfterMs ?? DEFAULT_SLOW_AFTER_MS;
  const delayMs = Math.max(0, opts.delayMs ?? 0);
  const intervalMs = Math.max(25, opts.intervalMs ?? DEFAULT_THROTTLE_MS);

  let label = initialLabel;
  let frameIdx = 0;
  let cursorHidden = false;
  let active = true;
  let hasDrawn = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let delayTimer: ReturnType<typeof setTimeout> | null = null;

  const frames = r.unicode ? SPINNER_FRAMES_UNICODE : SPINNER_FRAMES_ASCII;

  const clearLine = () => {
    if (r.interactive && hasDrawn) {
      r.stream.write(`\r${ESC}[K`);
    }
  };

  const renderFrame = () => {
    if (!active || !r.interactive) return;
    const elapsedMs = Math.max(0, r.now() - startMs);
    const frame = frames[frameIdx % frames.length];
    frameIdx++;
    const slowHint =
      elapsedMs >= slowAfterMs ? ` ${r.gSep} still waiting (Ctrl+C to cancel)` : '';
    const suffix = ` (${formatElapsed(elapsedMs)})${slowHint}`;
    const maxLabel = Math.max(6, r.columns - suffix.length - 4);
    const shownLabel = r.unicode ? truncatePlain(label, maxLabel) : truncatePlainAscii(label, maxLabel);
    const line = `${r.cSky}${frame}${r.cReset} ${shownLabel}${r.cDim}${suffix}${r.cReset}`;
    hasDrawn = true;
    writeFrameSync(r, `\r${line}${ESC}[K`);
  };

  const cleanup = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (delayTimer) {
      clearTimeout(delayTimer);
      delayTimer = null;
    }
    if (active) {
      active = false;
      clearLine();
      showCursor(r, cursorHidden);
      cursorHidden = false;
      writeOsc(r, 0, 0);
      if (r.tabTitle) clearTabTitle(r);
    }
    activeEntries.delete(entry);
  };

  const entry: ActiveProgressEntry = { clearLine, cleanup };
  ensureCleanupHandlersInstalled();
  activeEntries.add(entry);

  if (!r.json && !r.interactive && r.plainMilestones) {
    r.stream.write(`... ${label}\n`);
  }

  const startSpinnerVisuals = () => {
    if (!active || !r.interactive) return;
    cursorHidden = hideCursor(r);
    writeOsc(r, 3, 0);
    if (r.tabTitle) emitTabTitle(r, r.tabTitle);
    renderFrame();
    timer = setInterval(renderFrame, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  };

  if (r.interactive) {
    if (delayMs > 0) {
      delayTimer = setTimeout(startSpinnerVisuals, delayMs);
      if (typeof delayTimer.unref === 'function') delayTimer.unref();
    } else {
      startSpinnerVisuals();
    }
  }

  const update = (newLabel: string) => {
    const clean = String(newLabel || '').trim();
    if (!clean) return;
    label = clean;
    if (r.interactive && hasDrawn) {
      renderFrame();
    }
  };

  try {
    const result = await fn(update);
    const elapsed = formatElapsed(Math.max(0, r.now() - startMs));
    if (timer) { clearInterval(timer); timer = null; }
    if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
    active = false;
    activeEntries.delete(entry);

    if (!r.json) {
      if (r.interactive) {
        const suffix = ` (${elapsed})`;
        const maxLabel = Math.max(6, r.columns - suffix.length - r.gCheck.length - 3);
        const shownLabel = r.unicode ? truncatePlain(label, maxLabel) : truncatePlainAscii(label, maxLabel);
        r.stream.write(`\r${r.cOk}${r.gCheck}${r.cReset} ${shownLabel}${r.cDim}${suffix}${r.cReset}${ESC}[K\n`);
        showCursor(r, cursorHidden);
        cursorHidden = false;
        writeOsc(r, 0, 0);
        if (r.tabTitle) clearTabTitle(r);
      } else if (r.plainMilestones) {
        r.stream.write(`${r.gCheck} ${label} (${elapsed})\n`);
      }
      maybeNotifyLongTask(r, Math.max(0, r.now() - startMs), r.tabTitle || 'MirrorGram', `${label} (${elapsed})`);
    }
    return result;
  } catch (err) {
    const elapsed = formatElapsed(Math.max(0, r.now() - startMs));
    const reason = sanitizeReason(err);
    if (timer) { clearInterval(timer); timer = null; }
    if (delayTimer) { clearTimeout(delayTimer); delayTimer = null; }
    active = false;
    activeEntries.delete(entry);

    if (!r.json) {
      if (r.interactive) {
        writeOsc(r, 2, 100);
        const suffix = ` (${elapsed})`;
        const prefix = `${r.gCross} `;
        const maxBody = Math.max(10, r.columns - prefix.length - suffix.length - 1);
        const rawBody = `${label} — ${reason}`;
        const body = r.unicode ? truncatePlain(rawBody, maxBody) : truncatePlainAscii(`${label} - ${reason}`, maxBody);
        r.stream.write(`\r${r.cErr}${r.gCross}${r.cReset} ${body}${r.cDim}${suffix}${r.cReset}${ESC}[K\n`);
        showCursor(r, cursorHidden);
        cursorHidden = false;
        writeOsc(r, 0, 0);
        if (r.tabTitle) clearTabTitle(r);
      } else if (r.plainMilestones) {
        r.stream.write(`${r.gCross} ${label} - ${reason} (${elapsed})\n`);
      }
      maybeNotifyLongTask(r, Math.max(0, r.now() - startMs), r.tabTitle || 'MirrorGram', `Failed: ${label}`);
    }
    throw err;
  }
}

/**
 * Live throttled byte-transfer progress bar with Spotlight Sweep hairline styling,
 * rolling MB/s speed, ETA, elapsed timer, unknown-total bounce wave, and narrow-width safety.
 */
export function createByteProgress(
  label: string,
  initialTotalBytes: number,
  opts: ByteProgressOptions = {}
): ByteProgressHandle {
  const r = resolveRenderEnv(opts);
  const useSpotlight = Boolean(opts.spotlight);
  const headerLine = opts.headerLine ? opts.headerLine.replace(/[\r\n]+/g, ' ').trim() : '';
  const startMs = r.now();
  let totalBytes = Math.max(0, Number.isFinite(initialTotalBytes) ? initialTotalBytes : 0);
  let currentBytes = 0;
  let lastDrawMs = -Infinity;
  let lastSampleMs = startMs;
  let lastSampleBytes = 0;
  let smoothSpeed = 0;
  let frameIdx = 0;
  let lastMilestonePct = -1;
  let startedPlain = false;
  let closed = false;
  let cursorHidden = false;
  let hasDrawn = false;
  let hasDrawnTwoLines = false;
  let hasPrintedHeader = false;

  const truncate = (text: string, maxCols: number) =>
    r.unicode ? truncatePlain(text, maxCols) : truncatePlainAscii(text, maxCols);

  const clearLine = () => {
    if (r.interactive && hasDrawn) {
      if (hasDrawnTwoLines) {
        r.stream.write(`\r${ESC}[K${ESC}[1A\r${ESC}[K`);
        hasDrawnTwoLines = false;
      } else {
        r.stream.write(`\r${ESC}[K`);
      }
      hasDrawn = false;
    }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearLine();
    showCursor(r, cursorHidden);
    cursorHidden = false;
    writeOsc(r, 0, 0);
    if (r.tabTitle) clearTabTitle(r);
    activeEntries.delete(entry);
  };

  const entry: ActiveProgressEntry = { clearLine, cleanup };
  ensureCleanupHandlersInstalled();
  activeEntries.add(entry);

  const renderSpotlightFrame = (
    pct: number,
    speedStr: string,
    elapsedStr: string,
    detail?: string
  ) => {
    const maxCols = Math.max(20, r.columns - 1);
    const compact = r.columns < 64;
    const isIndet = totalBytes <= 0;
    const ratio = isIndet ? 0 : Math.max(0, Math.min(1, currentBytes / totalBytes));
    const currentFrame = isIndet ? frameIdx++ : undefined;

    if (headerLine && !hasPrintedHeader) {
      hasPrintedHeader = true;
      const shownHdr = truncate(headerLine, Math.max(8, maxCols));
      r.stream.write(`\r${r.cEdge}${shownHdr}${r.cReset}${ESC}[K\n`);
    }

    // Line 1: Spotlight-swept credit text on left, percent/speed (or downloaded) on right
    let right1 = isIndet
      ? `${formatBytes(currentBytes)} downloaded`
      : `${pct}% ${r.gSep} ${speedStr}`;
    if (visibleLength(right1) > Math.max(8, maxCols - 7)) {
      right1 = isIndet ? formatBytes(currentBytes) : `${pct}%`;
    }
    if (visibleLength(right1) > Math.max(4, maxCols - 7)) {
      right1 = truncate(right1, Math.max(4, maxCols - 7));
    }
    const right1Len = visibleLength(right1);
    const rawCredit = pickCreditText(r, opts.creditText);
    const maxCreditCols = Math.max(1, maxCols - right1Len - 1);
    const shownCredit = truncate(rawCredit, maxCreditCols);
    const creditLen = visibleLength(shownCredit);
    const gap1 = Math.max(1, maxCols - creditLen - right1Len);
    const line1 = `${renderSpotlightCredit(r, shownCredit, ratio, currentFrame)}${' '.repeat(gap1)}${r.cDim}${right1}${r.cReset}`;

    // Line 2: Step/filename label + razor-thin hairline track + byte details
    // Pick the richest metrics string that preserves elapsed/ETA cleanly without clipping at maxCols.
    const curStr = formatBytes(currentBytes);
    const totStr = formatBytes(totalBytes);
    const etaStr = isIndet ? '' : formatEta(totalBytes - currentBytes, smoothSpeed);
    const minReserveForBar = 6;
    let metrics2 = '';
    if (isIndet) {
      const full = `${curStr} downloaded ${r.gSep} ${speedStr} ${r.gSep} ${elapsedStr}`;
      const med = `${curStr} ${r.gSep} ${speedStr} ${r.gSep} ${elapsedStr}`;
      const short = `${curStr} downloaded`;
      if (!compact && visibleLength(full) + minReserveForBar + 1 <= maxCols) {
        metrics2 = full;
      } else if (!compact && visibleLength(med) + minReserveForBar + 1 <= maxCols) {
        metrics2 = med;
      } else if (visibleLength(short) + minReserveForBar + 1 <= maxCols) {
        metrics2 = short;
      } else {
        metrics2 = curStr;
      }
    } else {
      const full = `${curStr} / ${totStr} ${r.gSep} ETA ${etaStr} ${r.gSep} ${elapsedStr}`;
      const noEta = `${curStr} / ${totStr} ${r.gSep} ${elapsedStr}`;
      const noElapsed = `${curStr} / ${totStr} ${r.gSep} ETA ${etaStr}`;
      const tight = `${curStr}/${totStr}`;
      if (!compact && visibleLength(full) + minReserveForBar + 1 <= maxCols) {
        metrics2 = full;
      } else if (!compact && visibleLength(noEta) + minReserveForBar + 1 <= maxCols) {
        metrics2 = noEta;
      } else if (!compact && visibleLength(noElapsed) + minReserveForBar + 1 <= maxCols) {
        metrics2 = noElapsed;
      } else {
        metrics2 = tight;
      }
    }

    if (visibleLength(metrics2) > maxCols) {
      metrics2 = truncate(metrics2, maxCols);
    }
    const metrics2Len = visibleLength(metrics2);

    // Shrink label first, then shrink hairline track, never overflowing maxCols.
    const labelRaw = detail && !compact ? `${label} (${detail})` : label;
    const minTrackW = compact ? 6 : 8;
    const maxLabelW = compact ? 10 : Math.min(24, Math.floor(maxCols * 0.28));
    let labelBudget = Math.max(0, maxCols - metrics2Len - minTrackW - 2);
    if (labelBudget < 6) {
      labelBudget = 0;
    } else {
      labelBudget = Math.min(maxLabelW, labelBudget);
    }
    const shownLabel = labelBudget > 0 ? truncate(labelRaw, labelBudget) : '';
    const labelPartLen = shownLabel ? visibleLength(shownLabel) + 1 : 0;
    const rawTrackW = maxCols - labelPartLen - metrics2Len - 1;
    const trackW = rawTrackW >= 4 ? rawTrackW : 0;
    let line2 = '';
    if (trackW > 0) {
      const bar2 = buildHairlineBar(r, trackW, ratio, currentFrame);
      line2 = shownLabel
        ? `${shownLabel} ${bar2} ${r.cDim}${metrics2}${r.cReset}`
        : `${bar2} ${r.cDim}${metrics2}${r.cReset}`;
    } else if (shownLabel && labelPartLen + metrics2Len <= maxCols) {
      line2 = `${shownLabel} ${r.cDim}${metrics2}${r.cReset}`;
    } else {
      line2 = `${r.cDim}${metrics2}${r.cReset}`;
    }

    if (!hasDrawnTwoLines) {
      writeFrameSync(r, `${ESC}[2K\r${line1}${ESC}[K\n${ESC}[2K\r${line2}${ESC}[K`);
      hasDrawnTwoLines = true;
    } else {
      writeFrameSync(r, `${ESC}[1A${ESC}[2K\r${line1}${ESC}[K\n${ESC}[2K\r${line2}${ESC}[K`);
    }
    hasDrawn = true;
  };

  const render = (force: boolean, detail?: string) => {
    if (closed || r.json) return;
    const nowMs = r.now();
    if (!force && nowMs - lastDrawMs < r.throttleMs) return;

    const dtMs = nowMs - lastSampleMs;
    if (dtMs >= 50 || smoothSpeed === 0) {
      if (dtMs > 0 && currentBytes >= lastSampleBytes) {
        const inst = ((currentBytes - lastSampleBytes) * 1000) / dtMs;
        smoothSpeed = smoothSpeed === 0 ? inst : smoothSpeed * 0.65 + inst * 0.35;
      }
      lastSampleMs = nowMs;
      lastSampleBytes = currentBytes;
    }

    lastDrawMs = nowMs;
    const elapsedMs = Math.max(0, nowMs - startMs);
    const pct = totalBytes > 0 ? Math.min(99, Math.max(0, Math.floor((currentBytes * 100) / totalBytes))) : -1;

    if (!r.interactive) {
      if (!r.plainMilestones) return;
      if (!startedPlain) {
        startedPlain = true;
        const plainHdr = headerLine || label;
        r.stream.write(
          totalBytes > 0
            ? `... ${plainHdr} (${formatBytes(totalBytes)})\n`
            : `... ${plainHdr}\n`
        );
      }
      if (totalBytes > 0 && pct >= 0) {
        const step = r.noAnim ? 25 : 20;
        const bucket = Math.floor(pct / step) * step;
        if (bucket >= step && bucket > lastMilestonePct) {
          lastMilestonePct = bucket;
          r.stream.write(
            `  ${label}: ${bucket}% (${formatBytes(currentBytes)} / ${formatBytes(totalBytes)} at ${formatSpeed(smoothSpeed)})\n`
          );
        }
      }
      return;
    }

    if (!cursorHidden) cursorHidden = hideCursor(r);

    const speedStr = formatSpeed(smoothSpeed);
    const elapsedStr = formatElapsed(elapsedMs);

    if (totalBytes > 0) {
      writeOsc(r, 1, pct);
      if (r.tabTitle) emitTabTitle(r, `${r.tabTitle} ${pct}%`);
    } else {
      writeOsc(r, 3, 0);
      if (r.tabTitle) emitTabTitle(r, r.tabTitle);
    }

    if (useSpotlight) {
      renderSpotlightFrame(pct, speedStr, elapsedStr, detail);
      return;
    }

    const cols = r.columns;
    const compact = cols < 64;
    let metrics = '';
    let bar = '';
    let shownLabel = '';

    if (totalBytes > 0) {
      const etaStr = formatEta(totalBytes - currentBytes, smoothSpeed);
      if (compact) {
        metrics = `${pct}% ${formatBytes(currentBytes)}/${formatBytes(totalBytes)}`;
      } else {
        metrics = `${String(pct).padStart(3)}% ${r.gSep} ${formatBytes(currentBytes)} / ${formatBytes(totalBytes)} ${r.gSep} ${speedStr} ${r.gSep} ETA ${etaStr} ${r.gSep} ${elapsedStr}`;
      }
      const labelBudget = compact ? Math.min(12, Math.max(6, cols - metrics.length - 12)) : Math.min(26, Math.max(10, Math.floor(cols * 0.25)));
      const labelRaw = detail ? `${label} (${detail})` : label;
      shownLabel = truncate(labelRaw, labelBudget);

      const usedCols = shownLabel.length + metrics.length + 3;
      const trackW = Math.max(6, Math.min(compact ? 14 : 26, cols - usedCols));
      if (cols - (metrics.length + trackW + 3) < 6) {
        bar = '';
        const rem = Math.max(6, cols - metrics.length - 2);
        shownLabel = truncate(labelRaw, rem);
      } else {
        bar = `${buildHairlineBar(r, trackW, currentBytes / totalBytes)} `;
      }
    } else {
      metrics = compact
        ? `${formatBytes(currentBytes)} ${r.gSep} ${speedStr}`
        : `${formatBytes(currentBytes)} ${r.gSep} ${speedStr} ${r.gSep} ${elapsedStr}`;
      const labelRaw = detail ? `${label} (${detail})` : label;
      const labelBudget = compact ? Math.min(12, Math.max(6, cols - metrics.length - 12)) : Math.min(26, Math.max(10, Math.floor(cols * 0.28)));
      shownLabel = truncate(labelRaw, labelBudget);
      const trackW = Math.max(6, Math.min(compact ? 12 : 20, cols - shownLabel.length - metrics.length - 3));
      bar = `${buildHairlineBar(r, trackW, 0, frameIdx++)} `;
    }

    const line = `${shownLabel} ${bar}${r.cDim}${metrics}${r.cReset}`;
    hasDrawn = true;
    writeFrameSync(r, `\r${line}${ESC}[K`);
  };

  return {
    update(bytes: number, detail?: string) {
      currentBytes = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
      render(false, detail);
    },
    add(deltaBytes: number, detail?: string) {
      if (Number.isFinite(deltaBytes) && deltaBytes > 0) {
        currentBytes += deltaBytes;
      }
      render(false, detail);
    },
    setTotal(newTotal: number) {
      totalBytes = Math.max(0, Number.isFinite(newTotal) ? newTotal : 0);
    },
    finish(summaryText?: string) {
      if (closed) return;
      closed = true;
      activeEntries.delete(entry);
      const elapsed = formatElapsed(Math.max(0, r.now() - startMs));
      const finalSize = formatBytes(Math.max(currentBytes, totalBytes));
      const summary = summaryText || `${label} (${finalSize} in ${elapsed})`;

      if (!r.json) {
        if (r.interactive) {
          if (useSpotlight) {
            const maxCols = Math.max(20, r.columns - 1);
            if (headerLine && !hasPrintedHeader) {
              hasPrintedHeader = true;
              r.stream.write(`\r${r.cEdge}${truncate(headerLine, Math.max(8, maxCols))}${r.cReset}${ESC}[K\n`);
            }
            // Snap Line 1 to full illuminated credit + green ✓ (OK ASCII fallback)
            const rawCredit = pickCreditText(r, opts.creditText);
            const checkLen = visibleLength(r.gCheck);
            const maxCreditCols = Math.max(1, maxCols - checkLen - 1);
            const shownCredit = truncate(rawCredit, maxCreditCols);
            const gap1 = Math.max(1, maxCols - visibleLength(shownCredit) - checkLen);
            const doneLine1 = `${renderSpotlightCredit(r, shownCredit, 1, undefined, true)}${' '.repeat(gap1)}${r.cOk}${r.gCheck}${r.cReset}`;

            // Snap Line 2 to full cyan track + final size & total time (strictly within maxCols)
            let doneLine2 = '';
            if (summaryText) {
              const tail = elapsed;
              const summaryLen = visibleLength(summaryText);
              const tailLen = visibleLength(tail);
              const minBar = 4;
              if (summaryLen + tailLen + minBar + 2 <= maxCols) {
                const trackW = Math.min(28, maxCols - summaryLen - tailLen - 2);
                const fullBar = buildHairlineBar(r, trackW, 1);
                doneLine2 = `${summaryText} ${fullBar} ${r.cDim}${tail}${r.cReset}`;
              } else if (summaryLen + 1 + tailLen <= maxCols) {
                doneLine2 = `${summaryText} ${r.cDim}${tail}${r.cReset}`;
              } else {
                doneLine2 = truncate(summaryText, maxCols);
              }
            } else {
              const compactDone = r.columns < 64;
              const fullRight = `${finalSize} ${r.gSep} ${elapsed}`;
              const right2 =
                compactDone && visibleLength(fullRight) + 6 + 1 > maxCols ? finalSize : fullRight;
              const right2Len = visibleLength(right2);
              const maxLbl = Math.max(0, maxCols - right2Len - 6);
              const shownLbl = maxLbl >= 6 ? truncate(label, Math.min(24, maxLbl)) : '';
              const lblLen = shownLbl ? visibleLength(shownLbl) + 1 : 0;
              const rawTrackW = maxCols - lblLen - right2Len - 1;
              if (rawTrackW >= 4) {
                const fullBar = buildHairlineBar(r, rawTrackW, 1);
                doneLine2 = shownLbl
                  ? `${shownLbl} ${fullBar} ${r.cDim}${right2}${r.cReset}`
                  : `${fullBar} ${r.cDim}${right2}${r.cReset}`;
              } else if (shownLbl && lblLen + right2Len <= maxCols) {
                doneLine2 = `${shownLbl} ${r.cDim}${right2}${r.cReset}`;
              } else {
                doneLine2 = `${r.cDim}${truncate(right2, maxCols)}${r.cReset}`;
              }
            }

            if (hasDrawnTwoLines) {
              r.stream.write(`${ESC}[1A${ESC}[2K\r${doneLine1}${ESC}[K\n${ESC}[2K\r${doneLine2}${ESC}[K\n`);
              hasDrawnTwoLines = false;
            } else {
              r.stream.write(`${ESC}[2K\r${doneLine1}${ESC}[K\n${ESC}[2K\r${doneLine2}${ESC}[K\n`);
            }
          } else {
            const maxLen = Math.max(8, r.columns - r.gCheck.length - 2);
            const shown = truncate(summary, maxLen);
            r.stream.write(`\r${r.cOk}${r.gCheck}${r.cReset} ${shown}${ESC}[K\n`);
          }
          showCursor(r, cursorHidden);
          cursorHidden = false;
          writeOsc(r, 0, 0);
          if (r.tabTitle) clearTabTitle(r);
        } else if (r.plainMilestones) {
          r.stream.write(`${r.gCheck} ${summary}\n`);
        }
        maybeNotifyLongTask(r, Math.max(0, r.now() - startMs), r.tabTitle || 'MirrorGram', summary);
      }
    },
    fail(reason: string) {
      if (closed) return;
      closed = true;
      activeEntries.delete(entry);
      const elapsed = formatElapsed(Math.max(0, r.now() - startMs));
      const safeReason = sanitizeReason(reason);

      if (!r.json) {
        if (r.interactive) {
          clearLine();
          writeOsc(r, 2, 100);
          const msg = `${label} ${r.unicode ? '—' : '-'} ${safeReason} (${elapsed})`;
          const maxLen = Math.max(8, r.columns - r.gCross.length - 2);
          const shown = truncate(msg, maxLen);
          r.stream.write(`\r${r.cErr}${r.gCross}${r.cReset} ${shown}${ESC}[K\n`);
          showCursor(r, cursorHidden);
          cursorHidden = false;
          writeOsc(r, 0, 0);
          if (r.tabTitle) clearTabTitle(r);
        } else if (r.plainMilestones) {
          r.stream.write(`${r.gCross} ${label} - ${safeReason} (${elapsed})\n`);
        }
      }
    },
    clear: cleanup,
  };
}

/**
 * Live throttled item-loop progress bar (`[done/total] · pct% · elapsed · ETA · detail`)
 * with skip/fail counters and ticking `pause(message, remainingSec)` for FloodWait sleeps.
 */
export function createItemProgress(
  label: string,
  totalItems: number,
  opts: ProgressBaseOptions = {}
): ItemProgressHandle {
  const r = resolveRenderEnv(opts);
  const startMs = r.now();
  const total = Math.max(0, Math.floor(totalItems));
  let done = 0;
  let skipped = 0;
  let failed = 0;
  let lastDrawMs = -Infinity;
  let lastDetail = '';
  let lastMilestonePct = -1;
  let startedPlain = false;
  let closed = false;
  let cursorHidden = false;
  let hasDrawn = false;

  const clearLine = () => {
    if (r.interactive && hasDrawn) {
      r.stream.write(`\r${ESC}[K`);
    }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearLine();
    showCursor(r, cursorHidden);
    cursorHidden = false;
    writeOsc(r, 0, 0);
    if (r.tabTitle) clearTabTitle(r);
    activeEntries.delete(entry);
  };

  const entry: ActiveProgressEntry = { clearLine, cleanup };
  ensureCleanupHandlersInstalled();
  activeEntries.add(entry);

  const render = (force: boolean) => {
    if (closed || r.json) return;
    const nowMs = r.now();
    if (!force && nowMs - lastDrawMs < r.throttleMs) return;
    lastDrawMs = nowMs;

    const elapsedMs = Math.max(0, nowMs - startMs);
    const pct = total > 0 ? Math.min(100, Math.max(0, Math.floor((done * 100) / total))) : 0;

    if (!r.interactive) {
      if (!r.plainMilestones) return;
      if (!startedPlain) {
        startedPlain = true;
        r.stream.write(`... ${label}${total > 0 ? ` (${total} items)` : ''}\n`);
      }
      if (total > 0) {
        const step = r.noAnim ? 25 : 20;
        const bucket = Math.floor(pct / step) * step;
        if (bucket >= step && bucket > lastMilestonePct) {
          lastMilestonePct = bucket;
          r.stream.write(`  ${label}: [${done}/${total}] ${bucket}%\n`);
        }
      }
      return;
    }

    if (!cursorHidden) cursorHidden = hideCursor(r);
    if (total > 0) {
      writeOsc(r, 1, pct);
      if (r.tabTitle) emitTabTitle(r, `${r.tabTitle} ${pct}%`);
    } else {
      writeOsc(r, 3, 0);
      if (r.tabTitle) emitTabTitle(r, r.tabTitle);
    }

    const cols = r.columns;
    const compact = cols < 64;
    const ratePerSec = elapsedMs > 0 && done > 0 ? (done * 1000) / elapsedMs : 0;
    const eta = total > 0 ? formatEta(total - done, ratePerSec) : '--';
    const elapsed = formatElapsed(elapsedMs);
    const counter = total > 0 ? `[${done}/${total}]` : `[${done}]`;
    const meta = compact
      ? `${counter} ${total > 0 ? `${pct}%` : elapsed}`
      : `${counter} ${r.gSep} ${pct}% ${r.gSep} ${elapsed} ${r.gSep} ETA ${eta}`;

    const labelMax = compact ? Math.min(12, Math.max(6, cols - meta.length - 12)) : Math.min(22, Math.floor(cols * 0.24));
    const shownLabel = r.unicode ? truncatePlain(label, labelMax) : truncatePlainAscii(label, labelMax);
    const trackW = compact ? 0 : Math.max(8, Math.min(18, cols - shownLabel.length - meta.length - 6));
    const barPart = trackW > 0 && total > 0 ? `${buildHairlineBar(r, trackW, done / total)} ` : '';
    const baseLen = shownLabel.length + (trackW > 0 && total > 0 ? trackW + 1 : 0) + meta.length + 2;
    const detailSpace = cols - baseLen - 3;
    const detailPart =
      lastDetail && detailSpace >= 6
        ? ` ${r.gSep} ${r.unicode ? truncatePlain(lastDetail, detailSpace) : truncatePlainAscii(lastDetail, detailSpace)}`
        : '';

    const line = `${shownLabel} ${barPart}${r.cDim}${meta}${detailPart}${r.cReset}`;
    hasDrawn = true;
    writeFrameSync(r, `\r${line}${ESC}[K`);
  };

  const renderPauseLine = (message: string, remainingSec: number) => {
    if (closed || r.json) return;
    const sec = Math.max(0, Math.ceil(remainingSec));
    if (!r.interactive) {
      if (r.plainMilestones) {
        r.stream.write(`  ${r.gPause} ${message}: resuming in ${sec}s...\n`);
      }
      return;
    }
    if (!cursorHidden) cursorHidden = hideCursor(r);
    const raw = `${message}: resuming in ${sec}s...`;
    const maxLen = Math.max(8, r.columns - r.gPause.length - 2);
    const shown = r.unicode ? truncatePlain(raw, maxLen) : truncatePlainAscii(raw, maxLen);
    hasDrawn = true;
    r.stream.write(`\r${r.cWarn}${r.gPause}${r.cReset} ${shown}${ESC}[K`);
  };

  return {
    tick(delta = 1, detail?: string) {
      done += Math.max(0, Math.floor(delta));
      if (detail !== undefined) lastDetail = detail;
      render(false);
    },
    set(newDone: number, detail?: string) {
      done = Math.max(0, Math.floor(newDone));
      if (detail !== undefined) lastDetail = detail;
      render(false);
    },
    skip(_reason?: string, delta = 1) {
      skipped += Math.max(0, Math.floor(delta));
      done += Math.max(0, Math.floor(delta));
      render(false);
    },
    fail(reason?: string, delta = 1) {
      failed += Math.max(0, Math.floor(delta));
      done += Math.max(0, Math.floor(delta));
      if (reason) lastDetail = sanitizeReason(reason);
      render(false);
    },
    renderPause: renderPauseLine,
    async pause(message: string, remainingSec: number) {
      let rem = Math.max(0, Math.ceil(remainingSec));
      while (rem > 0 && !closed) {
        renderPauseLine(message, rem);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        rem--;
      }
      if (!closed) render(true);
    },
    finish(summaryText?: string) {
      if (closed) return;
      closed = true;
      activeEntries.delete(entry);
      const elapsed = formatElapsed(Math.max(0, r.now() - startMs));
      const extras: string[] = [];
      if (skipped > 0) extras.push(`${skipped} skipped`);
      if (failed > 0) extras.push(`${failed} failed`);
      const extraStr = extras.length > 0 ? `, ${extras.join(', ')}` : '';
      const summary = summaryText || `${label} (${done}${total > 0 ? `/${total}` : ''}${extraStr} in ${elapsed})`;

      if (!r.json) {
        if (r.interactive) {
          const maxLen = Math.max(8, r.columns - r.gCheck.length - 2);
          const shown = r.unicode ? truncatePlain(summary, maxLen) : truncatePlainAscii(summary, maxLen);
          r.stream.write(`\r${r.cOk}${r.gCheck}${r.cReset} ${shown}${ESC}[K\n`);
          showCursor(r, cursorHidden);
          cursorHidden = false;
          writeOsc(r, 0, 0);
          if (r.tabTitle) clearTabTitle(r);
        } else if (r.plainMilestones) {
          r.stream.write(`${r.gCheck} ${summary}\n`);
        }
        maybeNotifyLongTask(r, Math.max(0, r.now() - startMs), r.tabTitle || 'MirrorGram', summary);
      }
    },
    abort(reason?: string) {
      if (closed) return;
      closed = true;
      activeEntries.delete(entry);
      const elapsed = formatElapsed(Math.max(0, r.now() - startMs));
      const safe = sanitizeReason(reason || 'Cancelled');
      if (!r.json) {
        if (r.interactive) {
          writeOsc(r, 2, 100);
          const raw = `${label} ${r.unicode ? '—' : '-'} ${safe} (${elapsed})`;
          const shown = r.unicode ? truncatePlain(raw, r.columns - 3) : truncatePlainAscii(raw, r.columns - 4);
          r.stream.write(`\r${r.cErr}${r.gCross}${r.cReset} ${shown}${ESC}[K\n`);
          showCursor(r, cursorHidden);
          cursorHidden = false;
          writeOsc(r, 0, 0);
          if (r.tabTitle) clearTabTitle(r);
        } else if (r.plainMilestones) {
          r.stream.write(`${r.gCross} ${label} - ${safe} (${elapsed})\n`);
        }
      }
    },
    clear: cleanup,
  };
}

/**
 * Coordinates multi-step workflows (e.g. `[1/3] Checking release`, `[2/3] Downloading`,
 * `[3/3] Verifying SHA-256 & installing`), rendering each step cleanly with `✓` on completion.
 */
export function createStepTracker(
  steps: readonly string[],
  opts: ProgressBaseOptions = {}
): StepTrackerHandle {
  const r = resolveRenderEnv(opts);
  const totalSteps = Math.max(1, steps.length);
  let activeIndex = -1;
  let activeLabel = '';
  let stepStartedAt = 0;

  const formatPrefix = (index: number) => `[${index + 1}/${totalSteps}]`;

  return {
    startStep(index: number, labelOverride?: string) {
      activeIndex = Math.max(0, Math.min(totalSteps - 1, index));
      activeLabel = labelOverride || steps[activeIndex] || `Step ${activeIndex + 1}`;
      stepStartedAt = r.now();
      if (!r.json && r.plainMilestones && !r.interactive) {
        r.stream.write(`${formatPrefix(activeIndex)} ${activeLabel}\n`);
      }
    },
    completeStep(summary?: string) {
      if (activeIndex < 0) return;
      const elapsed = formatElapsed(Math.max(0, r.now() - stepStartedAt));
      const text = summary || `${activeLabel} (${elapsed})`;
      if (!r.json) {
        if (r.interactive) {
          r.stream.write(`\r${r.cOk}${r.gCheck}${r.cReset} ${formatPrefix(activeIndex)} ${text}${ESC}[K\n`);
        } else if (r.plainMilestones) {
          r.stream.write(`${r.gCheck} ${formatPrefix(activeIndex)} ${text}\n`);
        }
      }
      activeIndex = -1;
    },
    failStep(reason: string) {
      if (activeIndex < 0) return;
      const safe = sanitizeReason(reason);
      if (!r.json) {
        if (r.interactive) {
          writeOsc(r, 2, 100);
          r.stream.write(
            `\r${r.cErr}${r.gCross}${r.cReset} ${formatPrefix(activeIndex)} ${activeLabel} ${r.unicode ? '—' : '-'} ${safe}${ESC}[K\n`
          );
          writeOsc(r, 0, 0);
        } else if (r.plainMilestones) {
          r.stream.write(`${r.gCross} ${formatPrefix(activeIndex)} ${activeLabel} - ${safe}\n`);
        }
      }
      activeIndex = -1;
    },
    async runSpinnerStep<T>(
      index: number,
      label: string,
      fn: (update: (newLabel: string) => void) => Promise<T>,
      stepOpts: SpinnerOptions = {}
    ): Promise<T> {
      const idx = Math.max(0, Math.min(totalSteps - 1, index));
      activeIndex = idx;
      activeLabel = label;
      stepStartedAt = r.now();
      return withSpinner(
        `${formatPrefix(idx)} ${label}`,
        (update) => fn((next) => update(`${formatPrefix(idx)} ${next}`)),
        { ...opts, ...stepOpts }
      );
    },
    createByteStep(
      index: number,
      label: string,
      totalBytes: number,
      stepOpts: ByteProgressOptions = {}
    ): ByteProgressHandle {
      const idx = Math.max(0, Math.min(totalSteps - 1, index));
      activeIndex = idx;
      activeLabel = label;
      stepStartedAt = r.now();
      return createByteProgress(`${formatPrefix(idx)} ${label}`, totalBytes, {
        ...opts,
        ...stepOpts,
      });
    },
    createItemStep(
      index: number,
      label: string,
      totalItems: number,
      stepOpts: ProgressBaseOptions = {}
    ): ItemProgressHandle {
      const idx = Math.max(0, Math.min(totalSteps - 1, index));
      activeIndex = idx;
      activeLabel = label;
      stepStartedAt = r.now();
      return createItemProgress(`${formatPrefix(idx)} ${label}`, totalItems, {
        ...opts,
        ...stepOpts,
      });
    },
    finish(summary?: string) {
      if (!summary || r.json) return;
      if (r.interactive) {
        r.stream.write(`${r.cOk}${r.gCheck}${r.cReset} ${summary}\n`);
      } else if (r.plainMilestones) {
        r.stream.write(`${r.gCheck} ${summary}\n`);
      }
    },
  };
}

export interface ScorecardOptions {
  title: string;
  saved?: number;
  skipped?: number;
  failed?: number;
  totalBytes?: number;
  elapsedMs?: number;
  outputPath?: string | null;
  stream?: ProgressStreamLike;
  json?: boolean;
  color?: boolean;
  env?: NodeJS.ProcessEnv;
  unicode?: boolean;
}

/**
 * Formats the standardized 2–3 line MirrorGram completion scorecard.
 */
export function formatScorecardLines(opts: ScorecardOptions): string[] {
  const r = resolveRenderEnv({
    stream: opts.stream ?? process.stdout,
    json: opts.json,
    color: opts.color,
    env: opts.env,
    unicode: opts.unicode,
  });

  const saved = Math.max(0, Math.floor(opts.saved ?? 0));
  const skipped = Math.max(0, Math.floor(opts.skipped ?? 0));
  const failed = Math.max(0, Math.floor(opts.failed ?? 0));
  const elapsedMs = Math.max(0, opts.elapsedMs ?? 0);
  const totalBytes = typeof opts.totalBytes === 'number' && opts.totalBytes >= 0 ? opts.totalBytes : null;

  const badge = failed > 0 ? `${r.cWarn}!${r.cReset}` : `${r.cOk}${r.gCheck}${r.cReset}`;
  const line1 = `${badge} ${opts.title} complete`;

  const metrics: string[] = [
    `${saved} saved`,
    `${skipped} skipped`,
    `${failed} failed`,
  ];
  if (totalBytes !== null) {
    metrics.push(formatBytes(totalBytes));
    if (totalBytes > 0 && elapsedMs > 0) {
      metrics.push(formatSpeed((totalBytes * 1000) / elapsedMs));
    }
  }
  if (elapsedMs > 0) {
    metrics.push(formatElapsed(elapsedMs));
  }
  const line2 = `${r.cDim}  ${metrics.join(` ${r.gSep} `)}${r.cReset}`;

  const lines = [line1, line2];
  if (opts.outputPath && String(opts.outputPath).trim()) {
    const out = String(opts.outputPath).trim();
    const displayPath = link(out, out, r.caps);
    lines.push(`  Output: ${r.cSky}${displayPath}${r.cReset}`);
  }
  return lines;
}

/**
 * Prints the standardized completion scorecard (skipped in `--json` mode).
 * Also emits a single silent `OSC 9`/`777` alert when elapsed >= 20s.
 */
export function printScorecard(opts: ScorecardOptions): void {
  if (opts.json) return;
  const targetStream = opts.stream ?? process.stdout;
  const lines = formatScorecardLines({ ...opts, stream: targetStream });
  targetStream.write(`\n${lines.join('\n')}\n`);

  const r = resolveRenderEnv({
    stream: process.stderr,
    json: opts.json,
    color: opts.color,
    env: opts.env,
    unicode: opts.unicode,
  });
  const elapsedMs = Math.max(0, opts.elapsedMs ?? 0);
  if (elapsedMs >= 20_000) {
    const saved = Math.max(0, Math.floor(opts.saved ?? 0));
    const failed = Math.max(0, Math.floor(opts.failed ?? 0));
    const body = `${saved} saved${failed > 0 ? `, ${failed} failed` : ''} in ${formatElapsed(elapsedMs)}`;
    maybeNotifyLongTask(r, elapsedMs, `MirrorGram ${opts.title}`, body);
  }
  clearTabTitle(r);
}

export { emitTabTitle, clearTabTitle, maybeNotifyLongTask };

