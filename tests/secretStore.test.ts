import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  resolveDataKey,
} from '../server/secretStore.ts';

const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 8);

test('account secrets round-trip through authenticated encryption', () => {
  const encrypted = encryptSecret('super-secret-session', KEY, 'session_string');
  assert.equal(isEncryptedSecret(encrypted), true);
  assert.ok(!encrypted.includes('super-secret-session'));
  assert.equal(decryptSecret(encrypted, KEY, 'session_string'), 'super-secret-session');
});

test('a fresh IV is used for every encrypted value', () => {
  const first = encryptSecret('same-value', KEY, 'api_hash');
  const second = encryptSecret('same-value', KEY, 'api_hash');
  assert.notEqual(first, second);
  assert.equal(decryptSecret(first, KEY, 'api_hash'), 'same-value');
  assert.equal(decryptSecret(second, KEY, 'api_hash'), 'same-value');
});

test('wrong keys and swapped secret purposes fail instead of returning plaintext', () => {
  const encrypted = encryptSecret('hash-value', KEY, 'api_hash');
  assert.throws(() => decryptSecret(encrypted, OTHER_KEY, 'api_hash'), /could not decrypt/i);
  assert.throws(() => decryptSecret(encrypted, KEY, 'session_string'), /could not decrypt/i);
});

test('legacy plaintext remains readable so it can be migrated once', () => {
  assert.equal(decryptSecret('legacy-value', KEY, 'api_hash'), 'legacy-value');
  assert.equal(encryptSecret('', KEY, 'api_hash'), '');
});

test('an explicit environment key is decoded and validated', () => {
  const previous = process.env.MIRRORGRAM_DATA_KEY;
  process.env.MIRRORGRAM_DATA_KEY = crypto.randomBytes(32).toString('base64');
  try {
    assert.equal(resolveDataKey().length, 32);
    process.env.MIRRORGRAM_DATA_KEY = 'too-short';
    assert.throws(() => resolveDataKey(), /exactly 32 bytes/i);
  } finally {
    if (previous === undefined) delete process.env.MIRRORGRAM_DATA_KEY;
    else process.env.MIRRORGRAM_DATA_KEY = previous;
  }
});

test('a local key file is generated once and reused', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirrorgram-key-'));
  const keyPath = path.join(tempDir, 'custom.key');
  const previousKey = process.env.MIRRORGRAM_DATA_KEY;
  const previousFile = process.env.MIRRORGRAM_DATA_KEY_FILE;
  delete process.env.MIRRORGRAM_DATA_KEY;
  process.env.MIRRORGRAM_DATA_KEY_FILE = keyPath;
  try {
    const first = resolveDataKey();
    const second = resolveDataKey();
    assert.equal(first.length, 32);
    assert.deepEqual(first, second);
    assert.equal(fs.readFileSync(keyPath, 'utf8').trim(), first.toString('base64'));
  } finally {
    if (previousKey === undefined) delete process.env.MIRRORGRAM_DATA_KEY;
    else process.env.MIRRORGRAM_DATA_KEY = previousKey;
    if (previousFile === undefined) delete process.env.MIRRORGRAM_DATA_KEY_FILE;
    else process.env.MIRRORGRAM_DATA_KEY_FILE = previousFile;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});