import crypto from 'crypto';

export const VAULT_PREFIX = 'enc:v1:';
const SALT_BYTES = 16;
const IV_BYTES = 12;
const KEY_BYTES = 32;
const SCRYPT_PARAMS: crypto.ScryptOptions = {
  N: 16384,
  r: 8,
  p: 1,
};

export function isVaultEncrypted(value: string | null | undefined): boolean {
  return String(value || '').startsWith(VAULT_PREFIX);
}

export function getMasterKeyFromEnv(): string | null {
  const val = process.env.MIRRORGRAM_MASTER_KEY;
  return val && val.trim().length > 0 ? val : null;
}

/**
 * Derives a 256-bit AES key from a user passphrase and per-value random salt via scrypt.
 */
export function deriveVaultKey(passphrase: string, salt: Buffer): Buffer {
  if (!passphrase) {
    throw new Error('Vault passphrase cannot be empty.');
  }
  return crypto.scryptSync(passphrase, salt, KEY_BYTES, SCRYPT_PARAMS);
}

/**
 * Encrypts a credential string (such as `api_hash` or `session_string`) using
 * AES-256-GCM with a scrypt-derived key and outputs an `enc:v1:` envelope.
 */
export function encryptVaultValue(
  plaintext: string,
  passphrase: string,
  purpose = 'credential'
): string {
  const value = String(plaintext || '');
  if (!value) return '';
  if (isVaultEncrypted(value)) return value;

  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const key = deriveVaultKey(passphrase, salt);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`MirrorGram:vault:${purpose}:v1`, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return `${VAULT_PREFIX}${[salt, iv, tag, ciphertext]
    .map((part) => part.toString('base64url'))
    .join(':')}`;
}

/**
 * Decrypts an `enc:v1:` credential envelope using the supplied passphrase.
 * Rejects tampered ciphertexts, mismatched purposes, and wrong passphrases.
 */
export function decryptVaultValue(
  stored: string,
  passphrase: string,
  purpose = 'credential'
): string {
  const value = String(stored || '');
  if (!value || !isVaultEncrypted(value)) return value;

  if (!passphrase) {
    throw new Error(
      'Credentials are encrypted with the MirrorGram vault (enc:v1:). ' +
        'Set MIRRORGRAM_MASTER_KEY or run `mirrorgram auth vault --decrypt`.'
    );
  }

  const parts = value.slice(VAULT_PREFIX.length).split(':');
  if (parts.length !== 4) {
    throw new Error(`Stored vault ${purpose} has an invalid enc:v1: format.`);
  }

  try {
    const [salt, iv, tag, ciphertext] = parts.map((p) => Buffer.from(p, 'base64url'));
    if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES || tag.length !== 16) {
      throw new Error('Invalid vault envelope component lengths.');
    }
    const key = deriveVaultKey(passphrase, salt);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(`MirrorGram:vault:${purpose}:v1`, 'utf8'));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch {
    throw new Error(
      `Failed to decrypt vault ${purpose}: incorrect passphrase or corrupted ciphertext.`
    );
  }
}
