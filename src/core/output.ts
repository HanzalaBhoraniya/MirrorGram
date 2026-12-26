import type { Command } from 'commander';
import pc from 'picocolors';
import {
  getConfigBool,
  loadMirrorGramConfig,
  type MirrorGramConfig,
} from './config.ts';
import { clearActiveProgress } from './progress.ts';

export interface GlobalCliOptions {
  dryRun: boolean;
  json: boolean;
  yes: boolean;
  color: boolean;
  noAnim: boolean;
  configPath?: string;
  ignoreConfig: boolean;
  config: MirrorGramConfig;
}

export interface Colorizer {
  bold: (s: string) => string;
  dim: (s: string) => string;
  cyan: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
  magenta: (s: string) => string;
  gray: (s: string) => string;
  bgCyanBlack: (s: string) => string;
}

export class CliExitError extends Error {
  public readonly exitCode: number;
  public readonly alreadyEmittedJson: boolean;
  constructor(message: string, exitCode = 1, options: { alreadyEmittedJson?: boolean } = {}) {
    super(message);
    this.name = 'CliExitError';
    this.exitCode = exitCode;
    this.alreadyEmittedJson = Boolean(options.alreadyEmittedJson);
  }
}

export class CliCancelledError extends Error {
  constructor(message = 'Operation cancelled.') {
    super(message);
    this.name = 'CliCancelledError';
  }
}

export function createColorizer(enabled: boolean): Colorizer {
  const id = (s: string) => s;
  if (!enabled) {
    return {
      bold: id,
      dim: id,
      cyan: id,
      green: id,
      yellow: id,
      red: id,
      magenta: id,
      gray: id,
      bgCyanBlack: (s: string) => `[${s.trim()}]`,
    };
  }
  return {
    bold: pc.bold,
    dim: pc.dim,
    cyan: pc.cyan,
    green: pc.green,
    yellow: pc.yellow,
    red: pc.red,
    magenta: pc.magenta,
    gray: pc.gray,
    bgCyanBlack: (s: string) => pc.bgCyan(pc.black(s)),
  };
}

export function resolveGlobalOptions(cmd: Command): GlobalCliOptions {
  const raw = cmd.optsWithGlobals<{
    dryRun?: boolean;
    json?: boolean;
    yes?: boolean;
    color?: boolean;
    anim?: boolean;
    config?: string;
    ignoreConfig?: boolean;
  }>();

  const ignoreConfig = Boolean(raw.ignoreConfig);
  const config = loadMirrorGramConfig({
    configPath: raw.config,
    ignoreConfig,
  });

  const cfgDryRun = getConfigBool(config.values, 'dry-run');
  const cfgJson = getConfigBool(config.values, 'json');
  const cfgYes = getConfigBool(config.values, 'yes');
  const cfgNoColor = getConfigBool(config.values, 'no-color');
  const cfgNoAnim = getConfigBool(config.values, 'no-anim');

  const isTty = Boolean(process.stdout.isTTY);
  const noColorEnv = process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '';
  const colorEnabled =
    raw.color === false
      ? false
      : cfgNoColor === true
        ? false
        : !noColorEnv && isTty;

  const noAnimEnv =
    process.env.MIRRORGRAM_NO_ANIM === '1' || process.env.MIRRORGRAM_NO_ANIM === 'true';
  const noAnim =
    raw.anim === false || cfgNoAnim === true || noAnimEnv || process.argv.includes('--no-anim');

  return {
    dryRun: Boolean(raw.dryRun ?? cfgDryRun ?? false),
    json: Boolean(raw.json ?? cfgJson ?? false),
    yes: Boolean(raw.yes ?? cfgYes ?? false),
    color: colorEnabled,
    noAnim,
    configPath: raw.config,
    ignoreConfig,
    config,
  };
}

export function emitJson(payload: unknown): void {
  process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
}

export function writeLog(
  opts: Pick<GlobalCliOptions, 'json' | 'color'>,
  level: 'info' | 'success' | 'warn' | 'error',
  message: string
): void {
  const c = createColorizer(opts.color && !opts.json);
  const stream = opts.json || level === 'error' || level === 'warn' ? process.stderr : process.stdout;
  const prefix =
    level === 'success'
      ? c.green('✓')
      : level === 'warn'
        ? c.yellow('!')
        : level === 'error'
          ? c.red('✗')
          : c.cyan('•');
  clearActiveProgress();
  stream.write(`${prefix} ${message}\n`);
}

const ANSI_RE = /\x1B\[[0-9;]*m/g;

export function stripAnsi(input: string): string {
  return String(input || '').replace(ANSI_RE, '');
}

function padVisible(value: string, width: number): string {
  const visibleLen = stripAnsi(value).length;
  return visibleLen >= width ? value : value + ' '.repeat(width - visibleLen);
}

export function renderTable(
  headers: string[],
  rows: string[][],
  colorizer: Colorizer
): string {
  const widths = headers.map((h, i) => {
    let max = stripAnsi(h).length;
    for (const row of rows) {
      const len = stripAnsi(row[i] ?? '').length;
      if (len > max) max = len;
    }
    return max;
  });

  const headerLine = headers
    .map((h, i) => colorizer.bold(padVisible(h, widths[i])))
    .join('  ');
  const sepLine = colorizer.dim(widths.map((w) => '─'.repeat(w)).join('──'));
  const bodyLines = rows.map((row) =>
    headers.map((_, i) => padVisible(row[i] ?? '', widths[i])).join('  ')
  );

  return [headerLine, sepLine, ...bodyLines].join('\n');
}

export function canPromptInteractively(opts: Pick<GlobalCliOptions, 'yes' | 'json'>): boolean {
  return !opts.yes && !opts.json && Boolean(process.stdin.isTTY && process.stdout.isTTY);
}
