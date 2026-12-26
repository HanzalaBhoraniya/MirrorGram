export type TelegramErrorKind =
  | 'flood_wait'
  | 'permission'
  | 'fatal_auth'
  | 'transient'
  | 'unknown';

const FATAL_PATTERNS = [
  'AUTH_KEY_UNREGISTERED',
  'AUTH_KEY_INVALID',
  'AUTH_KEY_DUPLICATED',
  'SESSION_REVOKED',
  'SESSION_EXPIRED',
  'USER_DEACTIVATED',
  'PHONE_NUMBER_BANNED',
];

const PERMISSION_PATTERNS = [
  'CHAT_WRITE_FORBIDDEN',
  'CHAT_ADMIN_REQUIRED',
  'CHANNEL_PRIVATE',
  'CHANNEL_INVALID',
  'CHAT_SEND_PHOTOS_FORBIDDEN',
  'CHAT_SEND_VIDEOS_FORBIDDEN',
  'CHAT_SEND_DOCS_FORBIDDEN',
  'CHAT_SEND_MEDIA_FORBIDDEN',
  'CHAT_SEND_STICKERS_FORBIDDEN',
  'CHAT_SEND_GIFS_FORBIDDEN',
  'CHAT_SEND_VOICES_FORBIDDEN',
  'CHAT_SEND_ROUNDS_FORBIDDEN',
  'CHAT_SEND_PLAIN_FORBIDDEN',
  'USER_BANNED_IN_CHANNEL',
  'USER_NOT_PARTICIPANT',
  'CHAT_RESTRICTED',
  'CHAT_GUEST_SEND_FORBIDDEN',
  'RIGHTS_NOT_MODIFIED',
];

const TRANSIENT_PATTERNS = [
  'TIMEOUT',
  'TIMED OUT',
  'NETWORK',
  'CONNECTION',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'SOCKET',
  'DISCONNECT',
  'RPC_CALL_FAIL',
  'RPC_MCDS_GET_ERROR',
  'SERVER_ERROR',
  'INTERNAL',
  'WORKER_BUSY',
  'FLOOD_WAIT',
];

export function telegramErrorMessage(err: unknown): string {
  return String(
    (err as { errorMessage?: string; message?: string })?.errorMessage ||
      (err as Error)?.message ||
      err ||
      ''
  );
}

export function extractFloodSeconds(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const anyErr = err as { seconds?: number; errorMessage?: string; message?: string };
  if (typeof anyErr.seconds === 'number' && anyErr.seconds > 0) {
    return Math.ceil(anyErr.seconds);
  }
  const msg = telegramErrorMessage(err);
  const match = msg.match(/FLOOD_(?:PREMIUM_)?WAIT_(\d+)/i) || msg.match(/wait of (\d+) seconds/i);
  if (match) {
    return Math.max(1, Number(match[1]));
  }
  return null;
}

export function isFatalTelegramError(err: unknown): boolean {
  const msg = telegramErrorMessage(err);
  return FATAL_PATTERNS.some((pattern) => msg.includes(pattern));
}

export function isForwardsRestrictedError(err: unknown): boolean {
  const msg = telegramErrorMessage(err);
  return (
    msg.includes('CHAT_FORWARDS_RESTRICTED') ||
    (!msg.includes('MESSAGE_ID_INVALID') && msg.toLowerCase().includes('restricted'))
  );
}

export function isChannelInvalidError(err: unknown): boolean {
  const msg = telegramErrorMessage(err).toUpperCase();
  return msg.includes('CHANNEL_INVALID');
}

export function isTelegramPermissionError(err: unknown): boolean {
  const msg = telegramErrorMessage(err);
  return PERMISSION_PATTERNS.some((pattern) => msg.includes(pattern));
}

export function classifyTelegramError(err: unknown): TelegramErrorKind {
  if (extractFloodSeconds(err) !== null) return 'flood_wait';
  if (isTelegramPermissionError(err)) return 'permission';
  if (isFatalTelegramError(err)) return 'fatal_auth';
  const msg = telegramErrorMessage(err).toUpperCase();
  if (TRANSIENT_PATTERNS.some((pattern) => msg.includes(pattern))) return 'transient';
  return 'unknown';
}
