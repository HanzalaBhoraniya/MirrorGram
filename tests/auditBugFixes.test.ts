import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import bigInt from 'big-integer';
import { Api } from 'telegram';
import { buildGramJsSession } from '../server/sessionBridge.js';
import {
  applyRebrandCaption,
  splitTelegramText,
  sliceUtf16Safe,
  normalizeRebrandRulesInput,
  DEFAULT_REBRAND_RULES,
} from '../server/rebrand.js';
import { messageFingerprint, messageRelayContentFingerprint } from '../server/fingerprint.js';
import { getMessageFileName } from '../server/backupEngine.js';
import { isForbiddenFilesystemPath } from '../server/security.js';
import { normalizePhoneNumber, redactText } from '../server/paths.js';
import { parseTelegramLocator } from '../server/telegramClient.js';

test('Bug #1: isForbiddenFilesystemPath blocks dot-files, sensitive extensions, and /TelegramBackup paths', () => {
  assert.equal(isForbiddenFilesystemPath('/TelegramBackup/tele_manager.db'), true);
  assert.equal(isForbiddenFilesystemPath('/TelegramBackup/.mirrorgram-data-key'), true);
  assert.equal(isForbiddenFilesystemPath('/TelegramBackup/backup.log'), true);
  assert.equal(isForbiddenFilesystemPath('/.env'), true);
  assert.equal(isForbiddenFilesystemPath('/server/db.ts'), true);
  assert.equal(isForbiddenFilesystemPath('/api/status'), false);
  assert.equal(isForbiddenFilesystemPath('/assets/index.js'), false);
});

test('Bug #12: 275-byte GramJS StringSession with 14-char IPv4 (149.154.175.53) is preserved, not misparsed as Telethon IPv6', () => {
  const ip = Buffer.from('149.154.175.53', 'ascii'); // 14 bytes
  const payload = Buffer.alloc(1 + 2 + ip.length + 2 + 256);
  payload.writeUInt8(1, 0); // DC 1
  payload.writeInt16BE(ip.length, 1); // 14-byte IP length prefix -> total 275 bytes
  ip.copy(payload, 3);
  payload.writeInt16BE(443, 3 + ip.length);
  crypto.randomBytes(256).copy(payload, 5 + ip.length);

  assert.equal(payload.length, 275);
  const encoded = `1${payload.toString('base64')}`;
  const session = buildGramJsSession(encoded);
  assert.equal(session.dcId, 1);
  assert.equal(session.serverAddress, '149.154.175.53');
  assert.equal(session.port, 443);
});

test('Bug #14: applyRebrandCaption enforces token boundaries on short tokens and treats $& literally in replacements', () => {
  const rules = {
    ...DEFAULT_REBRAND_RULES,
    enabled: true,
    strip_all_unlisted_links: false,
    clean_orphan_labels: false,
    custom_footer: '',
    username_replacements: {
      '@ab': '@xy',
      OLD: 'Price $& and $1',
    },
    link_replacements: {},
  };
  const out = applyRebrandCaption('Contact @abc or @ab for OLD deals', rules, false, 4096);
  assert.equal(out, 'Contact @abc or @xy for Price $& and $1 deals');
});

test('Bug #15: messageRelayContentFingerprint matches across source and re-uploaded destination media', () => {
  const sourceMsg = {
    message: 'Lesson 01',
    media: { className: 'MessageMediaDocument' },
    photo: undefined,
    document: {
      className: 'Document',
      id: '1111111',
      accessHash: '2222222',
      size: 5242880,
      mimeType: 'video/mp4',
      attributes: [{ className: 'DocumentAttributeFilename', fileName: 'lesson01.mp4' }],
    },
  } as unknown as Pick<Api.Message, 'message' | 'media' | 'document' | 'photo'>;

  const destReuploadedMsg = {
    message: 'Lesson 01',
    media: { className: 'MessageMediaDocument' },
    photo: undefined,
    document: {
      className: 'Document',
      id: '9999999',
      accessHash: '8888888',
      size: 5242880,
      mimeType: 'video/mp4',
      attributes: [{ className: 'DocumentAttributeFilename', fileName: 'lesson01.mp4' }],
    },
  } as unknown as Pick<Api.Message, 'message' | 'media' | 'document' | 'photo'>;

  assert.notEqual(messageFingerprint(sourceMsg), messageFingerprint(destReuploadedMsg));
  assert.equal(
    messageRelayContentFingerprint(sourceMsg),
    messageRelayContentFingerprint(destReuploadedMsg),
  );
});

test('Bug #30: getMessageFileName sanitizes traversal, Windows reserved names, and overlong filenames', () => {
  const traversalMsg = {
    id: 42,
    document: new Api.Document({
      id: bigInt(1),
      accessHash: bigInt(1),
      fileReference: Buffer.alloc(0),
      date: 0,
      mimeType: 'application/pdf',
      size: bigInt(100),
      dcId: 1,
      attributes: [new Api.DocumentAttributeFilename({ fileName: '../../CON.pdf' })],
    }),
  } as unknown as Api.Message;
  const safeCon = getMessageFileName(traversalMsg);
  assert.ok(!safeCon.includes('..'));
  assert.notEqual(safeCon.toUpperCase(), 'CON.PDF');
  assert.equal(safeCon, 'msg_42.pdf');

  const longMsg = {
    id: 43,
    document: new Api.Document({
      id: bigInt(2),
      accessHash: bigInt(2),
      fileReference: Buffer.alloc(0),
      date: 0,
      mimeType: 'video/mp4',
      size: bigInt(100),
      dcId: 1,
      attributes: [new Api.DocumentAttributeFilename({ fileName: `${'a'.repeat(300)}.mp4` })],
    }),
  } as unknown as Api.Message;
  const safeLong = getMessageFileName(longMsg);
  assert.ok(safeLong.length <= 180);
  assert.ok(safeLong.endsWith('.mp4'));
});

test('Bug #31: sliceUtf16Safe and splitTelegramText never leave lone UTF-16 surrogates', () => {
  const emojiText = `Hello ${'🔥'.repeat(600)}`; // '🔥' is a 2-unit surrogate pair
  const sliced = sliceUtf16Safe(emojiText, 7); // index 7 lands inside the first surrogate pair (6 & 7)
  assert.equal(sliced, 'Hello ');

  const parts = splitTelegramText(emojiText, 25);
  for (const part of parts) {
    assert.ok(part.length <= 25);
    for (let i = 0; i < part.length; i++) {
      const code = part.charCodeAt(i);
      if (code >= 0xd800 && code <= 0xdbff) {
        const next = part.charCodeAt(i + 1);
        assert.ok(next >= 0xdc00 && next <= 0xdfff, 'High surrogate must be followed by low surrogate');
        i++;
      } else {
        assert.ok(!(code >= 0xdc00 && code <= 0xdfff), 'Unexpected lone low surrogate');
      }
    }
  }
});

test('Bug #40: clean_orphan_labels defaults to true when omitted', () => {
  const normalized = normalizeRebrandRulesInput({ enabled: true });
  assert.equal(normalized.clean_orphan_labels, true);
});

test('Bug #45, #47, #54: parseTelegramLocator strips /s/, normalizePhoneNumber adds +, redactText hides base64 sessions', () => {
  assert.deepEqual(parseTelegramLocator('https://t.me/s/my_channel/123'), {
    kind: 'username',
    username: '@my_channel',
  });
  assert.equal(normalizePhoneNumber('91 98765-43210'), '+919876543210');

  const fakeSession = `1${Buffer.alloc(275, 0xff).toString('base64')}`; // contains + / =
  const redacted = redactText(`Session=${fakeSession}`);
  assert.ok(!redacted.includes(fakeSession));
  assert.ok(redacted.includes('<SESSION_REDACTED>'));
});
