import { spawn } from 'child_process';
import path from 'path';

const ESC = '\x1b';
const BEL = '\x07';

export interface TerminalCaps {
  isTTY: boolean;
  utf8: boolean;
  truecolor: boolean;
  color16: boolean;
  osc94: boolean;
  osc8: boolean;
  osc2: boolean;
  osc52: boolean;
  oscNotify: boolean;
  syncOutput: boolean;
  bracketedPaste: boolean;
  kittyKeyboard: boolean;
  isLightBg: boolean;
  noAnim: boolean;
}

export interface TerminalCapsOptions {
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  platform?: NodeJS.Platform;
  color?: boolean;
  noAnim?: boolean;
  json?: boolean;
  isTTY?: boolean;
  utf8?: boolean;
  osc94?: boolean;
  osc8?: boolean;
  osc2?: boolean;
  osc52?: boolean;
  oscNotify?: boolean;
  syncOutput?: boolean;
  bracketedPaste?: boolean;
  kittyKeyboard?: boolean;
  isLightBg?: boolean;
}

export interface TerminalStreamLike {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write?: (chunk: string) => unknown;
}

const KITTY_KBD_TERM_PROGRAMS = new Set([
  'kitty',
  'ghostty',
  'WezTerm',
  'iTerm.app',
  'Alacritty',
  'vscode',
  'Warp',
  'WarpTerminal',
]);

function isTermuxEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.TERMUX_VERSION ||
      String(env.PREFIX || '').includes('com.termux') ||
      String(env.TERM_PROGRAM || '').toLowerCase() === 'termux'
  );
}

function isMultiplexerEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.TMUX || env.STY);
}

function detectLightBgFromEnv(env: NodeJS.ProcessEnv): boolean {
  const raw = String(env.COLORFGBG || '').trim();
  if (!raw) return false;
  // Format is usually "fg;bg" or "fg;extra;bg" (ANSI palette indices 0-15)
  const parts = raw.split(';').map((s) => s.trim()).filter(Boolean);
  if (parts.length < 2) return false;
  const bg = Number(parts[parts.length - 1]);
  if (!Number.isFinite(bg)) return false;
  // ANSI light backgrounds: 7 (white/light gray), 15 (bright white), or 231 (256-color white)
  return bg === 7 || bg === 15 || (bg >= 230 && bg <= 231) || (bg >= 250 && bg <= 255);
}

function detectUtf8(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): boolean {
  if (env.WT_SESSION || env.KITTY_WINDOW_ID) return true;
  if (['ghostty', 'kitty', 'iTerm.app', 'WezTerm'].includes(String(env.TERM_PROGRAM || ''))) {
    return true;
  }
  const loc = String(env.LC_ALL || env.LC_CTYPE || env.LANG || '');
  if (/utf-?8/i.test(loc)) return true;
  if (platform === 'win32') return false;
  return loc === '' ? true : false;
}

function detectTrueColor(env: NodeJS.ProcessEnv, isTTY: boolean): boolean {
  if (!isTTY) return false;
  const ct = String(env.COLORTERM || '').toLowerCase();
  if (ct.includes('truecolor') || ct.includes('24bit')) return true;
  const term = String(env.TERM || '').toLowerCase();
  if (/(256color|direct|kitty|ghostty|wezterm)/.test(term)) return true;
  if (env.WT_SESSION || env.KITTY_WINDOW_ID) return true;
  return ['ghostty', 'kitty', 'iTerm.app', 'WezTerm', 'Alacritty', 'vscode', 'Warp'].includes(
    String(env.TERM_PROGRAM || '')
  );
}

/**
 * Pure, dependency-free terminal capability detection covering Windows Terminal,
 * Kitty, Ghostty, WezTerm, iTerm2, Alacritty, VS Code, Warp, tmux/screen, and Termux.
 */
export function getTerminalCaps(
  stream: TerminalStreamLike | undefined = process.stderr,
  opts: TerminalCapsOptions = {}
): TerminalCaps {
  const env = opts.env ?? process.env;
  const argv = opts.argv ?? process.argv;
  const platform = opts.platform ?? process.platform;
  const jsonFlag = opts.json ?? argv.includes('--json');
  const noColorFlag = opts.color === false || argv.includes('--no-color');
  const noColorEnv = env.NO_COLOR !== undefined && env.NO_COLOR !== '';
  const noAnimFlag =
    opts.noAnim === true ||
    argv.includes('--no-anim') ||
    env.MIRRORGRAM_NO_ANIM === '1' ||
    env.MIRRORGRAM_NO_ANIM === 'true';

  const term = String(env.TERM || '').trim();
  const termLower = term.toLowerCase();
  const termProgram = String(env.TERM_PROGRAM || '').trim();
  const isDumb = termLower === 'dumb';
  const isTermux = isTermuxEnv(env);
  const inMux = isMultiplexerEnv(env);
  const hasWt = Boolean(env.WT_SESSION);
  const hasKitty = Boolean(env.KITTY_WINDOW_ID) || termProgram === 'kitty';
  const hasGhostty = termProgram === 'ghostty' || termLower.includes('ghostty');
  const hasWez = termProgram === 'WezTerm' || termLower.includes('wezterm');
  const hasIterm = termProgram === 'iTerm.app';
  const hasAlacritty = termProgram === 'Alacritty' || termLower.includes('alacritty');
  const hasVsCode = termProgram === 'vscode';
  const hasWarp = termProgram === 'Warp' || termProgram === 'WarpTerminal';
  const modernTerm = hasWt || hasKitty || hasGhostty || hasWez || hasIterm || hasAlacritty || hasVsCode || hasWarp;

  const isTTY = Boolean(opts.isTTY ?? stream?.isTTY) && !jsonFlag && !isDumb;
  const color16 = isTTY && !noColorFlag && !noColorEnv;
  const truecolor = color16 && detectTrueColor(env, isTTY);
  const utf8 = opts.utf8 ?? (isTTY ? detectUtf8(env, platform) : false);

  const osc94 = opts.osc94 ?? (isTTY && !isTermux && !inMux && (hasWt || hasKitty || hasGhostty || hasIterm || hasWez));
  const osc8 = opts.osc8 ?? (isTTY && (modernTerm || isTermux || /xterm|screen|tmux|rxvt|foot/.test(termLower)));
  const osc2 = opts.osc2 ?? (isTTY && !isDumb);
  const osc52 = opts.osc52 ?? (isTTY && (modernTerm || inMux || isTermux || /xterm|foot|screen|tmux/.test(termLower)));
  // Strictly skip OSC 9/777 desktop alerts in tmux/screen (unless explicit passthrough), Termux, dumb, or non-TTY
  const muxAllowPassthrough = env.TMUX_PASSTHROUGH === '1' || env.MIRRORGRAM_NOTIFY_PASSTHROUGH === '1';
  const oscNotify =
    opts.oscNotify ??
    (isTTY &&
      !isTermux &&
      (!inMux || muxAllowPassthrough) &&
      (hasKitty || hasGhostty || hasWez || hasIterm || hasWt || hasWarp || hasVsCode));
  const syncOutput = opts.syncOutput ?? (isTTY && (modernTerm || isTermux || /tmux|foot|xterm/.test(termLower)));
  const bracketedPaste = opts.bracketedPaste ?? (isTTY && !isDumb);
  // Strictly gate Kitty keyboard protocol to known supporting desktop terminals (never Termux or unknown consoles)
  const kittyKeyboard =
    opts.kittyKeyboard ??
    (isTTY &&
      !isTermux &&
      !inMux &&
      (Boolean(env.KITTY_WINDOW_ID) || KITTY_KBD_TERM_PROGRAMS.has(termProgram)));
  const isLightBg = opts.isLightBg ?? detectLightBgFromEnv(env);

  return {
    isTTY,
    utf8,
    truecolor,
    color16,
    osc94,
    osc8,
    osc2,
    osc52,
    oscNotify,
    syncOutput,
    bracketedPaste,
    kittyKeyboard,
    isLightBg,
    noAnim: Boolean(noAnimFlag),
  };
}

/**
 * Converts a local POSIX or Windows filesystem path into a valid `file://` URI
 * (handling drive letters like `D:\My Folder\out.pdf` -> `file:///D:/My%20Folder/out.pdf`).
 */
export function buildFileUri(filePath: string): string {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  if (/^https?:\/\//i.test(raw) || /^file:\/\//i.test(raw)) {
    return raw;
  }

  // Windows drive path (works even when invoked on POSIX in tests)
  const winMatch = raw.match(/^([A-Za-z]):[\\/](.*)$/);
  if (winMatch) {
    const drive = winMatch[1].toUpperCase();
    const rest = winMatch[2]
      .replace(/\\/g, '/')
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `file:///${drive}:/${rest}`;
  }

  const normalized = path.isAbsolute(raw) ? raw : path.resolve(raw);
  const slashPath = normalized.replace(/\\/g, '/');
  const winResolved = slashPath.match(/^([A-Za-z]):\/(.*)$/);
  if (winResolved) {
    const drive = winResolved[1].toUpperCase();
    const rest = winResolved[2]
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `file:///${drive}:/${rest}`;
  }

  const encoded = slashPath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `file://${encoded.startsWith('/') ? '' : '/'}${encoded}`;
}

/**
 * Wraps an in-place terminal redraw frame in synchronized output (`Mode 2026`)
 * when supported so redraws never flicker or tear.
 */
export function wrapSync(frame: string, caps: Pick<TerminalCaps, 'isTTY' | 'syncOutput'>): string {
  if (!caps.isTTY || !caps.syncOutput || !frame) return frame;
  return `${ESC}[?2026h${frame}${ESC}[?2026l`;
}

/**
 * Wraps display text in an `OSC 8` clickable hyperlink (for URLs or local paths).
 * Returns plain `text` when unsupported, non-TTY, or piped.
 */
export function link(
  text: string,
  urlOrPath: string,
  caps: Pick<TerminalCaps, 'isTTY' | 'osc8'>
): string {
  const safeText = String(text ?? '');
  const target = String(urlOrPath ?? '').trim();
  if (!caps.isTTY || !caps.osc8 || !target) return safeText;
  const uri = /^https?:\/\//i.test(target) || /^file:\/\//i.test(target)
    ? target
    : buildFileUri(target);
  if (!uri) return safeText;
  return `${ESC}]8;;${uri}${BEL}${safeText}${ESC}]8;;${BEL}`;
}

function sanitizeOscPayload(text: string, maxLen = 120): string {
  return String(text || '')
    .replace(/[\x00-\x1f\x7f;]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/**
 * Builds an `OSC 2` terminal tab/window title escape sequence.
 */
export function setTabTitle(title: string, caps: Pick<TerminalCaps, 'isTTY' | 'osc2'>): string {
  if (!caps.isTTY || !caps.osc2) return '';
  const safe = sanitizeOscPayload(title, 96);
  return `${ESC}]2;${safe}${BEL}`;
}

export function resetTabTitle(caps: Pick<TerminalCaps, 'isTTY' | 'osc2'>): string {
  if (!caps.isTTY || !caps.osc2) return '';
  return `${ESC}]2;${BEL}`;
}

/**
 * Builds a silent terminal notification (`OSC 777` or `OSC 9`).
 * Strictly suppressed in tmux/screen, Termux, dumb, and non-TTY streams.
 */
export function notifyDone(
  title: string,
  body: string,
  caps: Pick<TerminalCaps, 'isTTY' | 'oscNotify'>,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (!caps.isTTY || !caps.oscNotify) return '';
  const safeTitle = sanitizeOscPayload(title, 60) || 'MirrorGram';
  const safeBody = sanitizeOscPayload(body, 140);
  if (!safeBody) return '';
  const termProgram = String(env.TERM_PROGRAM || '');
  // Windows Terminal & iTerm2 favor OSC 9; Ghostty/Kitty/WezTerm/etc. support OSC 777
  if (env.WT_SESSION || termProgram === 'iTerm.app') {
    return `${ESC}]9;${safeTitle}: ${safeBody}${BEL}`;
  }
  return `${ESC}]777;notify;${safeTitle};${safeBody}${BEL}`;
}

/**
 * Encodes text as an `OSC 52` clipboard write sequence.
 */
export function copyClipboardOsc52(
  text: string,
  caps: Pick<TerminalCaps, 'isTTY' | 'osc52'>
): string {
  if (!caps.isTTY || !caps.osc52 || !text) return '';
  const b64 = Buffer.from(String(text), 'utf8').toString('base64');
  return `${ESC}]52;c;${b64}${BEL}`;
}

/**
 * Copies text explicitly requested by the user via `OSC 52` (when supported) and a
 * best-effort non-blocking native clipboard helper (`clip`/`pbcopy`/`wl-copy`/`xclip`).
 */
export function copyToClipboard(
  text: string,
  caps: Pick<TerminalCaps, 'isTTY' | 'osc52'>,
  stream: TerminalStreamLike | undefined = process.stderr
): { ok: boolean; method: 'osc52' | 'native' | 'none' } {
  const clean = String(text || '');
  if (!clean) return { ok: false, method: 'none' };

  let usedOsc52 = false;
  if (caps.isTTY && caps.osc52 && typeof stream?.write === 'function') {
    stream.write(copyClipboardOsc52(clean, caps));
    usedOsc52 = true;
  }

  let triedNative = false;
  try {
    let cmd = '';
    let args: string[] = [];
    if (process.platform === 'win32') {
      cmd = 'clip';
    } else if (process.platform === 'darwin') {
      cmd = 'pbcopy';
    } else if (process.env.WAYLAND_DISPLAY) {
      cmd = 'wl-copy';
    } else if (process.env.DISPLAY) {
      cmd = 'xclip';
      args = ['-selection', 'clipboard'];
    }
    if (cmd) {
      triedNative = true;
      const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'], detached: false });
      child.on('error', () => {});
      if (child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end(clean, 'utf8');
      }
      child.unref();
    }
  } catch {
    // Best-effort native copy only
  }

  if (usedOsc52) return { ok: true, method: 'osc52' };
  if (triedNative) return { ok: true, method: 'native' };
  return { ok: false, method: 'none' };
}

export function enableBracketedPaste(
  caps: Pick<TerminalCaps, 'isTTY' | 'bracketedPaste'>
): string {
  return caps.isTTY && caps.bracketedPaste ? `${ESC}[?2004h` : '';
}

export function disableBracketedPaste(
  caps: Pick<TerminalCaps, 'isTTY' | 'bracketedPaste'>
): string {
  return caps.isTTY && caps.bracketedPaste ? `${ESC}[?2004l` : '';
}

export function pushKittyKeyboard(
  caps: Pick<TerminalCaps, 'isTTY' | 'kittyKeyboard'>
): string {
  return caps.isTTY && caps.kittyKeyboard ? `${ESC}[>1u` : '';
}

export function popKittyKeyboard(
  caps: Pick<TerminalCaps, 'isTTY' | 'kittyKeyboard'>
): string {
  return caps.isTTY && caps.kittyKeyboard ? `${ESC}[<u` : '';
}

/**
 * Throttled `OSC 2` tab-title updater (default ~1.5 Hz) with idempotent reset.
 */
export function createTabTitleUpdater(
  stream: TerminalStreamLike | undefined,
  caps: Pick<TerminalCaps, 'isTTY' | 'osc2'>,
  minIntervalMs = 650
): { update: (title: string, force?: boolean) => void; reset: () => void } {
  let lastMs = -Infinity;
  let active = false;
  return {
    update(title: string, force = false) {
      if (!caps.isTTY || !caps.osc2 || typeof stream?.write !== 'function') return;
      const now = Date.now();
      if (!force && now - lastMs < minIntervalMs) return;
      lastMs = now;
      active = true;
      stream.write(setTabTitle(title, caps));
    },
    reset() {
      if (!active || !caps.isTTY || !caps.osc2 || typeof stream?.write !== 'function') return;
      active = false;
      stream.write(resetTabTitle(caps));
    },
  };
}

// Centralized terminal restore registry shared by ChatUI and progress primitives
const globalRestores = new Set<() => void>();
let globalRestoreInstalled = false;

export function registerGlobalRestore(fn: () => void): () => void {
  globalRestores.add(fn);
  if (!globalRestoreInstalled) {
    globalRestoreInstalled = true;
    const flush = () => runGlobalRestores();
    process.once('exit', flush);
    const onSig = (sig: 'SIGINT' | 'SIGTERM') => {
      flush();
      if (process.listenerCount(sig) <= 1) {
        process.exit(sig === 'SIGINT' ? 130 : 143);
      }
    };
    process.on('SIGINT', () => onSig('SIGINT'));
    process.on('SIGTERM', () => onSig('SIGTERM'));
  }
  return () => {
    globalRestores.delete(fn);
  };
}

export function runGlobalRestores(): void {
  for (const fn of [...globalRestores]) {
    try {
      fn();
    } catch {
      // Never throw during terminal cleanup
    }
  }
}

/**
 * Formats a compact capability summary list for `mirrorgram doctor`.
 */
export function formatTerminalCapsSummary(caps: TerminalCaps): string {
  const parts: string[] = [];
  if (caps.utf8) parts.push('UTF-8');
  if (caps.truecolor) parts.push('Truecolor');
  else if (caps.color16) parts.push('16-color');
  if (caps.osc94) parts.push('OSC 9;4');
  if (caps.osc8) parts.push('OSC 8');
  if (caps.syncOutput) parts.push('Mode 2026');
  if (caps.osc52) parts.push('OSC 52');
  if (caps.bracketedPaste) parts.push('Bracketed Paste');
  if (caps.kittyKeyboard) parts.push('Kitty kbd');
  parts.push(caps.isLightBg ? 'Light bg' : 'Dark bg');
  return parts.join(' · ');
}
