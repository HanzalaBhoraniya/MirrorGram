import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { BASE_DIR, restrictPathMode } from './paths.ts';

const ENCRYPTED_PREFIX = 'mgenc:v1:';
const KEY_BYTES = 32;
export const KEY_FILE_NAME = '.mirrorgram-data-key';

export type SecretPurpose = 'api_hash' | 'session_string';

function decodeKey(rawValue: string, source: string): Buffer {
  const value = rawValue.trim();
  if (!value) throw new Error(`MirrorGram data key from ${source} is empty.`);
  let key: Buffer;
  try {
    key = Buffer.from(value, 'base64');
  } catch {
    throw new Error(`MirrorGram data key from ${source} is not valid base64.`);
  }
  if (key.length !== KEY_BYTES) {
    throw new Error(
      `MirrorGram data key from ${source} must decode to exactly ${KEY_BYTES} bytes. ` +
        'Generate one with: openssl rand -base64 32'
    );
  }
  return key;
}

export function resolveKeyFilePath(): string {
  const configuredPath = String(process.env.MIRRORGRAM_DATA_KEY_FILE || '').trim();
  return configuredPath ? path.resolve(configuredPath) : path.join(BASE_DIR, KEY_FILE_NAME);
}

export function hasConfiguredDataKey(): boolean {
  const envKey = String(process.env.MIRRORGRAM_DATA_KEY || '').trim();
  if (envKey) return true;
  return fs.existsSync(resolveKeyFilePath());
}

function readOrCreateKeyFile(keyPath: string, allowCreate = true): Buffer {
  try {
    return decodeKey(fs.readFileSync(keyPath, 'utf8'), keyPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') throw err;
  }

  if (!allowCreate) {
    throw new Error(
      `MirrorGram encryption key file (${keyPath}) is missing while encrypted account credentials exist. ` +
        'Restore the original .mirrorgram-data-key file or set MIRRORGRAM_DATA_KEY.'
    );
  }

  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  const generated = crypto.randomBytes(KEY_BYTES);
  try {
    fs.writeFileSync(keyPath, `${generated.toString('base64')}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
  } catch (err) {
    // Another process may have created the key first. Never overwrite it.
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
  }
  restrictPathMode(keyPath, 0o600);
  return decodeKey(fs.readFileSync(keyPath, 'utf8'), keyPath);
}

/**
 * Resolves the account-encryption key. Keeping the key outside the SQLite file
 * means a copied/exported database does not by itself reveal Telegram sessions.
 */
export function resolveDataKey(options?: { allowCreate?: boolean }): Buffer {
  const envKey = String(process.env.MIRRORGRAM_DATA_KEY || '').trim();
  if (envKey) return decodeKey(envKey, 'MIRRORGRAM_DATA_KEY');

  const keyPath = resolveKeyFilePath();
  const allowCreate = options?.allowCreate !== false;
  return readOrCreateKeyFile(keyPath, allowCreate);
}

export function isEncryptedSecret(value: string | null | undefined): boolean {
  return String(value || '').startsWith(ENCRYPTED_PREFIX);
}

export function encryptSecret(
  plaintext: string | null | undefined,
  key: Buffer,
  purpose: SecretPurpose
): string {
  const value = String(plaintext || '');
  if (!value || isEncryptedSecret(value)) return value;

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`MirrorGram:${purpose}:v1`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENCRYPTED_PREFIX}${[iv, tag, ciphertext]
    .map((part) => part.toString('base64url'))
    .join(':')}`;
}

export function decryptSecret(
  storedValue: string | null | undefined,
  key: Buffer,
  purpose: SecretPurpose
): string {
  const value = String(storedValue || '');
  if (!value || !isEncryptedSecret(value)) return value;

  const parts = value.slice(ENCRYPTED_PREFIX.length).split(':');
  if (parts.length !== 3) {
    throw new Error(`Stored ${purpose} is not a valid encrypted MirrorGram secret.`);
  }

  try {
    const [iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, 'base64url'));
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(`MirrorGram:${purpose}:v1`, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new Error(
      `Could not decrypt stored Telegram ${purpose}. ` +
        'Restore the matching .mirrorgram-data-key file or set MIRRORGRAM_DATA_KEY; ' +
        'the account cannot be used without its original encryption key.'
    );
  }
}