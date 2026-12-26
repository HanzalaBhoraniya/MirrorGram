import qrTerminal from 'qrcode-terminal';
import { Api, TelegramClient, helpers, password as tlPassword } from 'telegram';
import { Raw } from 'telegram/events/index.js';
import { Logger, LogLevel } from 'telegram/extensions/Logger.js';
import { StringSession } from 'telegram/sessions/index.js';
import {
  appendDiagnosticLog,
  maskPhone,
  normalizePhoneNumber,
  redactText,
  registerActiveSecretForRedaction,
} from '../../server/paths.ts';
import {
  buildGramJsSession,
  serializeTelethonCompatibleSession,
} from '../../server/sessionBridge.ts';
import { getConfigString } from './config.ts';
import { db } from './db.ts';
import { CliCancelledError, CliExitError } from './output.ts';

export type AuthLoginMethod = 'qr' | 'phone' | 'session';
export type ApiCredentialSource = 'flags' | 'env' | 'config' | 'saved';

export interface ResolvedApiCredentials {
  apiId: number;
  apiHash: string;
  source: ApiCredentialSource;
}

export interface AuthLoginResult {
  accountId: string;
  phone: string;
  maskedPhone: string;
  telegramUserId: string | null;
  displayName: string;
  username: string | null;
  isPremium: boolean;
  method: AuthLoginMethod;
}

export interface SavedTelegramUser {
  id?: unknown;
  phone?: string | null;
  username?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  premium?: boolean;
}

export interface PersistAccountInput {
  phone: string;
  api_id: number;
  api_hash: string;
  session_string: string;
  username?: string | null;
  first_name?: string | null;
  premium?: boolean;
  telegram_user_id?: string | null;
}

/**
 * Minimal MTProto client interface for QR login & StringSession import.
 * Real GramJS TelegramClient instances satisfy this directly; unit tests inject mocks.
 */
export interface MtprotoAuthClient {
  connected?: boolean;
  session: StringSession | { save: () => string };
  connect: () => Promise<unknown>;
  disconnect: () => Promise<unknown>;
  invoke: (request: unknown) => Promise<unknown>;
  getMe: () => Promise<SavedTelegramUser>;
  addEventHandler?: (handler: (update: unknown) => void, event?: unknown) => void;
  removeEventHandler?: (handler: (update: unknown) => void, event?: unknown) => void;
  _switchDC: (dcId: number) => Promise<unknown>;
}

export interface QrRenderUpdate {
  qr: string;
  cycle: number;
  maxCycles: number;
  expiresAtUnix: number;
  secondsRemaining: number;
  isUnicode: boolean;
}

export const QR_DEFAULT_MAX_CYCLES = 6;
export const QR_DEFAULT_POLL_MS = 1000;
const HEX_API_HASH_RE = /^[0-9a-fA-F]{16,64}$/;

export function validateApiIdInput(raw: string | number | null | undefined): number | null {
  const s = String(raw ?? '').trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}

export function validateApiHashInput(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim();
  if (!HEX_API_HASH_RE.test(s)) return null;
  return s;
}

export function extractTelegramErrorCode(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err || '');
  const obj = err as { errorMessage?: unknown; message?: unknown };
  return String(obj.errorMessage || obj.message || '');
}

/**
 * Maps raw GramJS/MTProto auth errors to plain-English guidance with `--new-api`
 * hints where applicable. Always strips secrets via `redactText`.
 */
export function formatTelegramAuthError(err: unknown): string {
  const raw = redactText(extractTelegramErrorCode(err)).trim();
  const upper = raw.toUpperCase();

  if (upper.includes('API_ID_PUBLISHED_FLOOD')) {
    return 'This Telegram API ID is rate-limited because it appears to be a widely published/shared key. Create your own free API ID & Hash at https://my.telegram.org and retry with `--new-api`.';
  }
  if (upper.includes('API_ID_INVALID')) {
    return 'Telegram rejected your API ID or API Hash as invalid. Double-check both values at https://my.telegram.org and retry with `--new-api`.';
  }
  if (upper.includes('AUTH_TOKEN_ALREADY_ACCEPTED')) {
    return 'This QR login code was already scanned and accepted on another session. Run `mirrorgram auth login --qr` to generate a fresh QR code.';
  }
  if (upper.includes('AUTH_TOKEN_EXPIRED')) {
    return 'The QR login code expired before Telegram finished confirming it. Run `mirrorgram auth login --qr` to try again.';
  }
  if (upper.includes('AUTH_KEY_UNREGISTERED') || upper.includes('SESSION_REVOKED')) {
    return 'This StringSession is invalid, expired, or has been revoked by Telegram. Generate a fresh session or log in with `--qr` or `--phone`.';
  }
  if (upper.includes('AUTH_KEY_DUPLICATED')) {
    return 'Telegram rejected this StringSession because it is actively connected from two different IPs at once. Generate a dedicated session for this machine.';
  }
  if (upper.includes('PASSWORD_HASH_INVALID')) {
    return 'Incorrect 2FA cloud password. Please try again.';
  }
  if (upper.includes('PHONE_NUMBER_BANNED')) {
    return 'This Telegram account is restricted or banned by Telegram.';
  }
  if (upper.includes('PHONE_CODE_EXPIRED')) {
    return 'The verification code expired. Please run `mirrorgram auth login --phone` to request a new one.';
  }
  if (upper.includes('FLOOD_WAIT_')) {
    const m = upper.match(/FLOOD_WAIT_(\d+)/);
    const secs = m ? m[1] : 'a few';
    return `Telegram temporarily rate-limited login attempts. Please wait ${secs} seconds and try again.`;
  }
  if (upper.includes('UNSUPPORTED TELEGRAM STRINGSESSION') || upper.includes('INVALID STRINGSESSION')) {
    return raw || 'Invalid StringSession format. Expected a version 1 Telegram StringSession string.';
  }
  return raw || 'Telegram authentication failed.';
}

export interface ResolveApiCredsOptions {
  flagApiId?: string;
  flagApiHash?: string;
  env?: NodeJS.ProcessEnv;
  configValues?: Record<string, string>;
  ignoreConfig?: boolean;
  forceNewApi?: boolean;
  readSaved?: () => { apiId: number; apiHash: string } | null;
}

/**
 * Resolves Telegram API credentials with strict priority:
 * 1) CLI flags (`--api-id`, `--api-hash`)
 * 2) Environment (`TG_API_ID`, `TG_API_HASH`)
 * 3) `mirrorgram.conf` (`api_id`, `api_hash`, unless `--ignore-config`)
 * 4) Saved credentials in `tele_manager.db` (skipped when `--new-api`)
 * Returns `null` when none of 1-4 supply a complete pair.
 * Never embeds or falls back to any hardcoded/sample API ID or Hash.
 */
export function resolveTelegramApiCredentials(
  options: ResolveApiCredsOptions
): ResolvedApiCredentials | null {
  const env = options.env ?? process.env;

  const parsePair = (
    rawId: string | undefined,
    rawHash: string | undefined,
    source: ApiCredentialSource,
    label: string
  ): ResolvedApiCredentials | null => {
    const cleanId = String(rawId ?? '').trim();
    const cleanHash = String(rawHash ?? '').trim();
    if (!cleanId && !cleanHash) return null;
    if (!cleanId || !cleanHash) {
      throw new CliExitError(
        `Incomplete Telegram API credentials in ${label}: both API ID and API Hash are required.`,
        2
      );
    }
    const apiId = validateApiIdInput(cleanId);
    if (!apiId) {
      throw new CliExitError(
        `Invalid Telegram API ID "${cleanId}" in ${label}. Expected a positive integer.`,
        2
      );
    }
    const apiHash = validateApiHashInput(cleanHash);
    if (!apiHash) {
      throw new CliExitError(
        `Invalid Telegram API Hash in ${label}. Expected a non-empty hexadecimal string from https://my.telegram.org.`,
        2
      );
    }
    registerActiveSecretForRedaction(apiHash);
    return { apiId, apiHash, source };
  };

  // 1. CLI flags
  const fromFlags = parsePair(options.flagApiId, options.flagApiHash, 'flags', 'CLI flags (--api-id/--api-hash)');
  if (fromFlags) return fromFlags;

  // 2. Environment variables
  const fromEnv = parsePair(env.TG_API_ID, env.TG_API_HASH, 'env', 'environment (TG_API_ID/TG_API_HASH)');
  if (fromEnv) return fromEnv;

  // 3. mirrorgram.conf (unless --ignore-config)
  if (!options.ignoreConfig && options.configValues) {
    const cfgId = getConfigString(options.configValues, 'api-id');
    const cfgHash = getConfigString(options.configValues, 'api-hash');
    const fromCfg = parsePair(cfgId, cfgHash, 'config', 'mirrorgram.conf (api_id/api_hash)');
    if (fromCfg) return fromCfg;
  }

  // 4. Saved credentials in tele_manager.db (unless --new-api)
  if (!options.forceNewApi) {
    const reader = options.readSaved ?? (() => db.getSavedTelegramApiCredentials());
    const saved = reader();
    if (saved) {
      const apiId = validateApiIdInput(saved.apiId);
      const apiHash = validateApiHashInput(saved.apiHash);
      if (apiId && apiHash) {
        registerActiveSecretForRedaction(apiHash);
        return { apiId, apiHash, source: 'saved' };
      }
    }
  }

  return null;
}

/**
 * Encodes raw MTProto login token bytes as unpadded URL-safe Base64 (RFC 4648 §5).
 */
export function encodeLoginTokenBase64Url(token: Uint8Array | Buffer): string {
  return Buffer.from(token).toString('base64url');
}

/**
 * Builds the `tg://login?token=<base64url>` URI scanned by the Telegram mobile app.
 * Callers must NEVER write this URI or raw token bytes to logs, stderr, or JSON output.
 */
export function buildLoginTokenUri(token: Uint8Array | Buffer): string {
  if (!token || token.length === 0) {
    throw new Error('Cannot build QR login URI from an empty token.');
  }
  return `tg://login?token=${encodeLoginTokenBase64Url(token)}`;
}

/**
 * Detects whether the active terminal can render Unicode half-block QR codes cleanly.
 */
export function shouldUseUnicodeQr(options?: {
  stdoutIsTty?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const env = options?.env ?? process.env;
  const isTty = options?.stdoutIsTty ?? Boolean(process.stdout.isTTY);
  if (!isTty) return false;
  if (env.MIRRORGRAM_ASCII_QR === '1' || env.MIRRORGRAM_ASCII_QR === 'true') return false;
  const term = String(env.TERM || '').toLowerCase();
  if (term === 'dumb') return false;

  const locale = String(env.LC_ALL || env.LC_CTYPE || env.LANG || '').toLowerCase();
  if (locale && (locale === 'c' || locale === 'posix') && !locale.includes('utf')) {
    return false;
  }
  return true;
}

function halfBlockToAscii(smallQr: string, doubleWidth: boolean): string {
  const rows = smallQr.replace(/\r/g, '').split('\n').filter((r) => r.length > 0);
  const dark = doubleWidth ? '##' : '#';
  const light = doubleWidth ? '  ' : ' ';
  const out: string[] = [];

  for (const row of rows) {
    let top = '';
    let bottom = '';
    for (const ch of row) {
      if (ch === '█') {
        top += dark;
        bottom += dark;
      } else if (ch === '▀') {
        top += dark;
        bottom += light;
      } else if (ch === '▄') {
        top += light;
        bottom += dark;
      } else {
        top += light;
        bottom += light;
      }
    }
    out.push(top, bottom);
  }
  return out.join('\n');
}

/**
 * Renders a compact terminal QR code safe for 80+ col terminals and narrow 48+ col Termux screens.
 * Uses Unicode half-blocks (`small: true`, ~35 cols wide) on UTF-8 TTYs and ASCII fallback otherwise.
 */
export function renderQrTerminal(
  uri: string,
  options?: { unicode?: boolean; columns?: number }
): string {
  const unicode = options?.unicode ?? shouldUseUnicodeQr();
  const columns = options?.columns ?? (process.stdout.columns || 80);

  let rendered = '';
  qrTerminal.setErrorLevel('L');
  qrTerminal.generate(uri, { small: true }, (output) => {
    rendered = output.replace(/\r/g, '').replace(/\n+$/, '');
  });

  if (unicode) {
    return rendered;
  }

  // Use double-width ASCII modules only when they fit comfortably inside the terminal width
  const firstWidth = rendered.split('\n')[0]?.length ?? 35;
  const doubleWidth = columns >= firstWidth * 2 + 2;
  return halfBlockToAscii(rendered, doubleWidth);
}

/**
 * Converts a string or bigint user ID to the `BigInteger` type expected by GramJS TL requests.
 */
export function toGramJsExceptIds(ids: readonly (string | number | bigint)[]): ReturnType<typeof helpers.returnBigInt>[] {
  const out: ReturnType<typeof helpers.returnBigInt>[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    const clean = String(id ?? '').trim();
    if (!/^\d+$/.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(helpers.returnBigInt(clean));
  }
  return out;
}

/**
 * Validates that a user-supplied Telegram `StringSession` is non-empty and structurally valid
 * before initiating any network call. Throws a clean `CliExitError` on malformed inputs.
 */
export function validateStringSessionFormat(raw: string | null | undefined): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) {
    throw new CliExitError('StringSession is empty. Paste a valid version 1 Telegram StringSession.', 2);
  }
  if (/\s/.test(trimmed)) {
    throw new CliExitError('Invalid StringSession format: session string must not contain whitespace.', 2);
  }
  if (!trimmed.startsWith('1')) {
    throw new CliExitError('Invalid StringSession format: expected a version 1 Telegram StringSession starting with "1".', 2);
  }
  if (trimmed.length < 340) {
    throw new CliExitError('Invalid StringSession format: session string is too short or truncated.', 2);
  }
  if (!/^[A-Za-z0-9+/=_-]+$/.test(trimmed)) {
    throw new CliExitError('Invalid StringSession format: contains unexpected non-base64 characters.', 2);
  }
  // Register immediately so any downstream error/log redacts it
  registerActiveSecretForRedaction(trimmed);
  // Ensure GramJS/Telethon decoder accepts it
  try {
    buildGramJsSession(trimmed);
  } catch (err) {
    throw new CliExitError(formatTelegramAuthError(err), 2);
  }
  return trimmed;
}

function createDefaultGramJsClient(
  session: StringSession,
  apiId: number,
  apiHash: string
): MtprotoAuthClient {
  const client = new TelegramClient(session, apiId, apiHash, {
    connectionRetries: 5,
    baseLogger: new Logger(LogLevel.NONE),
  });
  client.floodSleepThreshold = 0;
  client.setParseMode(undefined);
  return client as unknown as MtprotoAuthClient;
}

function buildPersistRecord(
  user: SavedTelegramUser,
  apiId: number,
  apiHash: string,
  sessionString: string
): PersistAccountInput {
  const rawUid = user.id !== undefined && user.id !== null ? String(user.id).trim() : '';
  const telegramUserId = /^\d+$/.test(rawUid) ? rawUid : null;
  const rawPhone = String(user.phone || '').trim();
  const phone = rawPhone
    ? normalizePhoneNumber(rawPhone)
    : telegramUserId
      ? `tg:${telegramUserId}`
      : 'tg:unknown';
  const fullName = [user.firstName, user.lastName].filter(Boolean).join(' ').trim();
  const username = user.username ? user.username.replace(/^@+/, '').trim() || null : null;
  const displayName = fullName || (username ? `@${username}` : maskPhone(phone));

  return {
    phone,
    api_id: apiId,
    api_hash: apiHash,
    session_string: sessionString,
    username,
    first_name: displayName,
    premium: Boolean(user.premium),
    telegram_user_id: telegramUserId,
  };
}

function toAuthLoginResult(
  saved: PersistAccountInput,
  method: AuthLoginMethod
): AuthLoginResult {
  const displayName =
    saved.first_name && saved.username
      ? `${saved.first_name} (@${saved.username})`
      : saved.first_name || (saved.username ? `@${saved.username}` : maskPhone(saved.phone));
  return {
    accountId: saved.telegram_user_id || saved.phone,
    phone: saved.phone,
    maskedPhone: maskPhone(saved.phone),
    telegramUserId: saved.telegram_user_id || null,
    displayName,
    username: saved.username || null,
    isPremium: Boolean(saved.premium),
    method,
  };
}

function serializeSessionSafe(session: StringSession | { save: () => string }, fallback?: string): string {
  try {
    if (session instanceof StringSession) {
      const out = serializeTelethonCompatibleSession(session);
      if (out) return out;
    }
    const saved = session.save();
    if (saved) return saved;
  } catch {
    // Fallback below
  }
  return fallback || '';
}

function isLoginToken(obj: unknown): obj is Api.auth.LoginToken {
  return (
    obj instanceof Api.auth.LoginToken ||
    (Boolean(obj) && typeof obj === 'object' && (obj as { className?: string }).className === 'auth.LoginToken')
  );
}

function isLoginTokenMigrateTo(obj: unknown): obj is Api.auth.LoginTokenMigrateTo {
  return (
    obj instanceof Api.auth.LoginTokenMigrateTo ||
    (Boolean(obj) &&
      typeof obj === 'object' &&
      (obj as { className?: string }).className === 'auth.LoginTokenMigrateTo')
  );
}

function isLoginTokenSuccess(obj: unknown): obj is Api.auth.LoginTokenSuccess {
  return (
    obj instanceof Api.auth.LoginTokenSuccess ||
    (Boolean(obj) &&
      typeof obj === 'object' &&
      (obj as { className?: string }).className === 'auth.LoginTokenSuccess')
  );
}

function isUpdateLoginToken(update: unknown): boolean {
  return (
    update instanceof Api.UpdateLoginToken ||
    (Boolean(update) &&
      typeof update === 'object' &&
      (update as { className?: string }).className === 'UpdateLoginToken')
  );
}

function extractUserFromLoginSuccess(result: Api.auth.LoginTokenSuccess): SavedTelegramUser | null {
  const auth = result.authorization as { user?: SavedTelegramUser } | undefined;
  return auth?.user ?? null;
}

export interface QrLoginOptions {
  apiId: number;
  apiHash: string;
  exceptIds?: readonly (string | number | bigint)[];
  maxCycles?: number;
  pollIntervalMs?: number;
  unicode?: boolean;
  columns?: number;
  signal?: AbortSignal;
  nowMs?: () => number;
  onQrUpdate?: (update: QrRenderUpdate) => void;
  onPasswordRequired?: (hint: string | null) => Promise<string>;
  onClearQr?: () => void;
  createClient?: (session: StringSession, apiId: number, apiHash: string) => MtprotoAuthClient;
  computeSrpCheck?: (
    pwdInfo: Api.account.Password,
    password: string
  ) => Promise<Api.InputCheckPasswordSRP>;
  listSavedUserIds?: () => string[];
  saveAccount?: (record: PersistAccountInput) => void;
}

/**
 * Authenticates a Telegram account via raw MTProto QR login (`Api.auth.ExportLoginToken` /
 * `Api.auth.ImportLoginToken`). Does NOT call GramJS's `client.signInUserWithQrCode()`.
 *
 * Security invariants:
 * - Never writes QR URI, raw token bytes, `apiHash`, `StringSession`, or 2FA password to logs.
 * - Always detaches the temporary `UpdateLoginToken` listener and disconnects the temp client.
 * - Re-registers `apiHash` and exported `StringSession` with the active redaction list.
 */
export async function loginWithQrCode(options: QrLoginOptions): Promise<AuthLoginResult> {
  const apiId = validateApiIdInput(options.apiId);
  const apiHash = validateApiHashInput(options.apiHash);
  if (!apiId || !apiHash) {
    throw new CliExitError('Valid Telegram API ID and API Hash are required for QR login.', 2);
  }
  registerActiveSecretForRedaction(apiHash);

  const maxCycles = Math.max(1, options.maxCycles ?? QR_DEFAULT_MAX_CYCLES);
  const pollIntervalMs = Math.max(20, options.pollIntervalMs ?? QR_DEFAULT_POLL_MS);
  const nowMs = options.nowMs ?? (() => Date.now());
  const unicode = options.unicode ?? shouldUseUnicodeQr();
  const columns = options.columns ?? (process.stdout.columns || 80);

  const rawExceptIds =
    options.exceptIds ??
    (options.listSavedUserIds ? options.listSavedUserIds() : db.listSavedTelegramUserIds());
  const exceptIds = toGramJsExceptIds(rawExceptIds);

  const clientFactory = options.createClient ?? createDefaultGramJsClient;
  const computeSrp =
    options.computeSrpCheck ??
    ((pwdInfo: Api.account.Password, pwd: string) => tlPassword.computeCheck(pwdInfo, pwd));
  const saveAccount = options.saveAccount ?? ((rec: PersistAccountInput) => db.upsertAccount(rec));

  const client = clientFactory(new StringSession(''), apiId, apiHash);
  let notifyTokenUpdate: (() => void) | null = null;

  const updateHandler = (update: unknown) => {
    if (isUpdateLoginToken(update) && notifyTokenUpdate) {
      notifyTokenUpdate();
    }
  };

  let handlerAttached = false;
  let qrWasShown = false;
  const loginTokenEvent = new Raw({ types: [Api.UpdateLoginToken] });

  const waitForScanOrExpiry = (expiresAtUnix: number): Promise<'scanned' | 'expired' | 'aborted'> => {
    return new Promise((resolve) => {
      if (options.signal?.aborted) {
        resolve('aborted');
        return;
      }
      let settled = false;
      let timer: ReturnType<typeof setInterval> | null = null;

      const finish = (outcome: 'scanned' | 'expired' | 'aborted') => {
        if (settled) return;
        settled = true;
        if (timer) clearInterval(timer);
        if (notifyTokenUpdate === onScan) notifyTokenUpdate = null;
        options.signal?.removeEventListener('abort', onAbort);
        resolve(outcome);
      };

      const onScan = () => finish('scanned');
      const onAbort = () => finish('aborted');

      notifyTokenUpdate = onScan;
      options.signal?.addEventListener('abort', onAbort, { once: true });

      const check = () => {
        const remaining = expiresAtUnix - Math.floor(nowMs() / 1000);
        if (remaining <= 0) {
          finish('expired');
        }
      };

      check();
      if (!settled) {
        timer = setInterval(check, pollIntervalMs);
        timer.unref?.();
      }
    });
  };

  const completeAuthenticated = async (userHint: SavedTelegramUser | null): Promise<AuthLoginResult> => {
    const user = userHint ?? (await client.getMe());
    const sessionStr = serializeSessionSafe(client.session);
    if (!sessionStr) {
      throw new CliExitError('Telegram authorized the login, but no StringSession could be exported.', 1);
    }
    registerActiveSecretForRedaction(sessionStr);
    const record = buildPersistRecord(user, apiId, apiHash, sessionStr);
    saveAccount(record);
    appendDiagnosticLog('INFO', 'account_auth_completed', {
      method: 'qr',
      phone: record.phone,
      username: record.username || null,
    });
    return toAuthLoginResult(record, 'qr');
  };

  const handleTwoFactor = async (): Promise<AuthLoginResult> => {
    if (!options.onPasswordRequired) {
      throw new CliExitError(
        'Two-step verification (2FA) password is required, but no interactive prompt is available.',
        2
      );
    }
    const pwdInfo = (await client.invoke(new Api.account.GetPassword())) as Api.account.Password;
    const hint = pwdInfo?.hint ? String(pwdInfo.hint) : null;
    const password = await options.onPasswordRequired(hint);
    if (!password) {
      throw new CliCancelledError('2FA password entry cancelled.');
    }
    registerActiveSecretForRedaction(password);
    const srpCheck = await computeSrp(pwdInfo, password);
    await client.invoke(new Api.auth.CheckPassword({ password: srpCheck }));
    const me = await client.getMe();
    return completeAuthenticated(me);
  };

  const handleResponse = async (res: unknown): Promise<AuthLoginResult | { retryToken: Api.auth.LoginToken }> => {
    if (isLoginTokenSuccess(res)) {
      return completeAuthenticated(extractUserFromLoginSuccess(res));
    }
    if (isLoginTokenMigrateTo(res)) {
      await client._switchDC(res.dcId);
      const migrated = await client.invoke(
        new Api.auth.ImportLoginToken({ token: Buffer.from(res.token) })
      );
      if (isLoginTokenSuccess(migrated)) {
        return completeAuthenticated(extractUserFromLoginSuccess(migrated));
      }
      if (isLoginToken(migrated)) {
        return { retryToken: migrated };
      }
      throw new CliExitError('Unexpected response from Telegram after DC migration.', 1);
    }
    if (isLoginToken(res)) {
      return { retryToken: res };
    }
    throw new CliExitError('Unexpected response from Telegram QR login endpoint.', 1);
  };

  try {
    await client.connect();
    if (client.addEventHandler) {
      client.addEventHandler(updateHandler, loginTokenEvent);
      handlerAttached = true;
    }

    for (let cycle = 1; cycle <= maxCycles; cycle++) {
      if (options.signal?.aborted) {
        throw new CliCancelledError('QR login cancelled.');
      }

      let exported: unknown;
      try {
        exported = await client.invoke(
          new Api.auth.ExportLoginToken({
            apiId,
            apiHash,
            exceptIds,
          })
        );
      } catch (err) {
        const code = extractTelegramErrorCode(err).toUpperCase();
        if (code.includes('SESSION_PASSWORD_NEEDED')) {
          return await handleTwoFactor();
        }
        if (code.includes('AUTH_TOKEN_EXPIRED') && cycle < maxCycles) {
          continue;
        }
        throw new CliExitError(formatTelegramAuthError(err), 1);
      }

      let handled: AuthLoginResult | { retryToken: Api.auth.LoginToken };
      try {
        handled = await handleResponse(exported);
      } catch (err) {
        const code = extractTelegramErrorCode(err).toUpperCase();
        if (code.includes('SESSION_PASSWORD_NEEDED')) {
          return await handleTwoFactor();
        }
        if (code.includes('AUTH_TOKEN_EXPIRED') && cycle < maxCycles) {
          continue;
        }
        throw err instanceof CliExitError || err instanceof CliCancelledError
          ? err
          : new CliExitError(formatTelegramAuthError(err), 1);
      }

      if (!('retryToken' in handled)) {
        return handled;
      }

      const tokenResult = handled.retryToken;
      const tokenBuf = Buffer.from(tokenResult.token);
      const uri = buildLoginTokenUri(tokenBuf);
      // Register exact URI and base64url token for active redaction so no error can ever print them
      registerActiveSecretForRedaction(uri);
      registerActiveSecretForRedaction(encodeLoginTokenBase64Url(tokenBuf));

      const expiresAtUnix = Number(tokenResult.expires || Math.floor(nowMs() / 1000) + 30);
      const secondsRemaining = Math.max(1, expiresAtUnix - Math.floor(nowMs() / 1000));
      const qr = renderQrTerminal(uri, { unicode, columns });

      qrWasShown = true;
      options.onQrUpdate?.({
        qr,
        cycle,
        maxCycles,
        expiresAtUnix,
        secondsRemaining,
        isUnicode: unicode,
      });

      const outcome = await waitForScanOrExpiry(expiresAtUnix);
      if (outcome === 'aborted') {
        throw new CliCancelledError('QR login cancelled.');
      }
      if (outcome === 'expired') {
        if (cycle >= maxCycles) {
          throw new CliExitError(
            `QR login timed out after ${maxCycles} refresh cycles (~${Math.ceil((maxCycles * 30) / 60)} min). Run \`mirrorgram auth login --qr\` to try again.`,
            1
          );
        }
        continue;
      }

      // UpdateLoginToken received -> confirm authorization via ExportLoginToken (handles Migration & 2FA)
      try {
        const confirmed = await client.invoke(
          new Api.auth.ExportLoginToken({
            apiId,
            apiHash,
            exceptIds,
          })
        );
        const confirmResult = await handleResponse(confirmed);
        if (!('retryToken' in confirmResult)) {
          return confirmResult;
        }
        // Rarely Telegram emits a spurious update before scan completes; loop to show refreshed QR
      } catch (err) {
        const code = extractTelegramErrorCode(err).toUpperCase();
        if (code.includes('SESSION_PASSWORD_NEEDED')) {
          return await handleTwoFactor();
        }
        if (code.includes('AUTH_TOKEN_EXPIRED') && cycle < maxCycles) {
          continue;
        }
        throw err instanceof CliExitError || err instanceof CliCancelledError
          ? err
          : new CliExitError(formatTelegramAuthError(err), 1);
      }
    }

    throw new CliExitError(
      `QR login timed out after ${maxCycles} refresh cycles. Run \`mirrorgram auth login --qr\` to try again.`,
      1
    );
  } finally {
    if (handlerAttached && client.removeEventHandler) {
      try {
        client.removeEventHandler(updateHandler, loginTokenEvent);
      } catch {
        // Ignore listener detach errors during shutdown
      }
    }
    if (qrWasShown) {
      try {
        options.onClearQr?.();
      } catch {
        // Ignore terminal clear errors
      }
    }
    await client.disconnect().catch(() => {});
  }
}

export interface ImportSessionOptions {
  sessionString: string;
  apiId: number;
  apiHash: string;
  dryRun?: boolean;
  createClient?: (session: StringSession, apiId: number, apiHash: string) => MtprotoAuthClient;
  saveAccount?: (record: PersistAccountInput) => void;
}

/**
 * Validates, verifies (`getMe()`), and upserts an existing Telegram `StringSession`.
 * On `--dry-run`, validates format locally with zero network calls and zero DB writes.
 * On invalid/revoked sessions, fails cleanly without writing any row to `tele_manager.db`.
 */
export async function importStringSession(
  options: ImportSessionOptions
): Promise<{ dryRun: true; validFormat: true } | AuthLoginResult> {
  const apiId = validateApiIdInput(options.apiId);
  const apiHash = validateApiHashInput(options.apiHash);
  if (!apiId || !apiHash) {
    throw new CliExitError('Valid Telegram API ID and API Hash are required to import a StringSession.', 2);
  }
  registerActiveSecretForRedaction(apiHash);

  const cleanSession = validateStringSessionFormat(options.sessionString);

  if (options.dryRun) {
    return { dryRun: true, validFormat: true };
  }

  const clientFactory = options.createClient ?? createDefaultGramJsClient;
  const saveAccount = options.saveAccount ?? ((rec: PersistAccountInput) => db.upsertAccount(rec));

  let gramSession: StringSession;
  try {
    gramSession = buildGramJsSession(cleanSession);
  } catch (err) {
    throw new CliExitError(formatTelegramAuthError(err), 2);
  }

  const client = clientFactory(gramSession, apiId, apiHash);
  try {
    await client.connect();
    const me = await client.getMe();
    if (!me || (!me.id && !me.phone && !me.username)) {
      throw new CliExitError('Telegram did not return an authenticated user profile for this StringSession.', 1);
    }

    const exportedSession = serializeSessionSafe(client.session, cleanSession) || cleanSession;
    registerActiveSecretForRedaction(exportedSession);

    const record = buildPersistRecord(me, apiId, apiHash, exportedSession);
    saveAccount(record);
    appendDiagnosticLog('INFO', 'account_auth_completed', {
      method: 'session',
      phone: record.phone,
      username: record.username || null,
    });
    return toAuthLoginResult(record, 'session');
  } catch (err) {
    if (err instanceof CliExitError || err instanceof CliCancelledError) {
      throw err;
    }
    throw new CliExitError(formatTelegramAuthError(err), 1);
  } finally {
    await client.disconnect().catch(() => {});
  }
}

/**
 * Reads a StringSession from stdin (for `--session-stdin`), trimming trailing newlines.
 */
export async function readSessionFromStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    throw new CliExitError(
      'No piped input detected for `--session-stdin`. Pipe a session string (e.g. `echo "$TG_SESSION" | mirrorgram auth login --session-stdin`) or omit the flag to paste interactively.',
      2
    );
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}
