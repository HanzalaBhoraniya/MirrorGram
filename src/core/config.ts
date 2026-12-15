import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  BASE_DIR,
  DB_BACKUP_DIR,
  DB_PATH,
  DEFAULT_THUMBNAIL_PATH,
  LOG_PATH,
  PDF_DIR,
  REBRAND_RULES_FILE,
  ensureWorkspaceDirs,
} from '../../server/paths.ts';

export interface MirrorGramConfig {
  configPath: string | null;
  ignoredConfig: boolean;
  dataDir: string;
  dbPath: string;
  dbBackupDir: string;
  pdfDir: string;
  logPath: string;
  rebrandConfigPath: string;
  defaultThumbnailPath: string;
  values: Record<string, string>;
}

export interface ConfigLoadOptions {
  configPath?: string;
  ignoreConfig?: boolean;
  cwd?: string;
  execDir?: string;
  homedir?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

function stripQuotes(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function stripInlineComment(value: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(value[i - 1]))) {
      return value.slice(0, i).trim();
    }
  }
  return value.trim();
}

function normalizeConfigKey(rawKey: string): string {
  return rawKey.trim().toLowerCase().replace(/_/g, '-');
}

/**
 * Parses a yt-dlp-style `mirrorgram.conf` file supporting:
 * - `key=value` / `key = value`
 * - `key: value`
 * - `--flag value` / `--flag=value` / `--flag`
 * - `#` and `;` comments and blank lines
 */
export function parseConfigContent(raw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;

    if (trimmed.startsWith('--')) {
      const cleaned = stripInlineComment(trimmed);
      const match = cleaned.match(/^--([a-zA-Z0-9._-]+)(?:=|\s+)(.+)$/);
      if (match) {
        result[normalizeConfigKey(match[1])] = stripQuotes(match[2].trim());
      } else {
        const flagName = normalizeConfigKey(cleaned.slice(2));
        if (flagName) result[flagName] = 'true';
      }
      continue;
    }

    const eqIdx = trimmed.indexOf('=');
    const colonIdx = trimmed.indexOf(':');
    const sepIdx =
      eqIdx > 0 && (colonIdx < 0 || eqIdx < colonIdx)
        ? eqIdx
        : colonIdx > 0
          ? colonIdx
          : -1;
    if (sepIdx <= 0) continue;

    const key = normalizeConfigKey(trimmed.slice(0, sepIdx));
    const value = stripQuotes(stripInlineComment(trimmed.slice(sepIdx + 1)));
    if (key) {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Returns the platform global config candidate paths:
 * - Windows: `%APPDATA%\mirrorgram\config.txt`
 * - Linux/macOS/Termux: `~/.config/mirrorgram/config` (with fallback to `mirrorgram.conf`)
 */
export function getGlobalConfigCandidates(options?: {
  platform?: NodeJS.Platform;
  homedir?: string;
  env?: NodeJS.ProcessEnv;
}): string[] {
  const platform = options?.platform ?? process.platform;
  const home = options?.homedir ?? os.homedir();
  const env = options?.env ?? process.env;

  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return [
      path.join(appData, 'mirrorgram', 'config.txt'),
      path.join(appData, 'mirrorgram', 'mirrorgram.conf'),
    ];
  }

  const xdgConfigHome = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return [
    path.join(xdgConfigHome, 'mirrorgram', 'config'),
    path.join(xdgConfigHome, 'mirrorgram', 'mirrorgram.conf'),
  ];
}

/**
 * Resolves the active config path in portable-first precedence order:
 * 1. Explicit `--config <path>`
 * 2. `$MIRRORGRAM_CONFIG`
 * 3. Portable `./mirrorgram.conf` in working directory
 * 4. Portable `mirrorgram.conf` next to executable
 * 5. Global platform config (`%APPDATA%\mirrorgram\config.txt` or `~/.config/mirrorgram/config`)
 */
export function resolveConfigPath(options: string | ConfigLoadOptions = {}): string | null {
  const opts: ConfigLoadOptions =
    typeof options === 'string' ? { configPath: options } : options;

  if (opts.ignoreConfig) {
    return null;
  }

  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const execDir = opts.execDir ?? path.dirname(process.execPath);

  if (opts.configPath) {
    const explicit = path.resolve(cwd, opts.configPath);
    if (!fs.existsSync(explicit) || !fs.statSync(explicit).isFile()) {
      throw new Error(`Config file not found: ${explicit}`);
    }
    return explicit;
  }

  const candidates = [
    env.MIRRORGRAM_CONFIG ? path.resolve(cwd, env.MIRRORGRAM_CONFIG) : '',
    path.resolve(cwd, 'mirrorgram.conf'),
    execDir && execDir !== cwd ? path.resolve(execDir, 'mirrorgram.conf') : '',
    ...getGlobalConfigCandidates({
      platform: opts.platform,
      homedir: opts.homedir,
      env,
    }),
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // skip inaccessible candidate
    }
  }
  return null;
}

export function getConfigBool(values: Record<string, string>, key: string): boolean | undefined {
  const raw = values[normalizeConfigKey(key)];
  if (raw === undefined) return undefined;
  const lower = raw.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(lower)) return true;
  if (['0', 'false', 'no', 'off'].includes(lower)) return false;
  return undefined;
}

export function getConfigString(values: Record<string, string>, key: string): string | undefined {
  const raw = values[normalizeConfigKey(key)];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

export function loadMirrorGramConfig(options: string | ConfigLoadOptions = {}): MirrorGramConfig {
  const opts: ConfigLoadOptions =
    typeof options === 'string' ? { configPath: options } : options;

  const ignoredConfig = Boolean(opts.ignoreConfig);
  const configPath = ignoredConfig ? null : resolveConfigPath(opts);
  let values: Record<string, string> = {};

  if (configPath) {
    values = parseConfigContent(fs.readFileSync(configPath, 'utf8'));
  }

  const configuredDataDir = getConfigString(values, 'data-dir');
  const dataDir = configuredDataDir ? path.resolve(opts.cwd ?? process.cwd(), configuredDataDir) : BASE_DIR;

  return {
    configPath,
    ignoredConfig,
    dataDir,
    dbPath: configuredDataDir ? path.join(dataDir, 'tele_manager.db') : DB_PATH,
    dbBackupDir: configuredDataDir ? path.join(dataDir, 'db_backups') : DB_BACKUP_DIR,
    pdfDir: configuredDataDir ? path.join(dataDir, 'Resources', 'PDFs') : PDF_DIR,
    logPath: configuredDataDir ? path.join(dataDir, 'backup.log') : LOG_PATH,
    rebrandConfigPath: configuredDataDir
      ? path.join(dataDir, 'Resources', 'rebrand_rules.json')
      : REBRAND_RULES_FILE,
    defaultThumbnailPath: configuredDataDir
      ? path.join(dataDir, 'Resources', 'Thumbnails', 'cover.jpg')
      : DEFAULT_THUMBNAIL_PATH,
    values,
  };
}

export { ensureWorkspaceDirs };
