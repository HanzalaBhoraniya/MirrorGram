import assert from 'node:assert/strict';
import test from 'node:test';
import type { Api } from 'telegram';
import { messageFingerprint } from '../server/fingerprint.ts';

function documentMessage(id: bigint, fileName = 'same.mp4'): Api.Message {
  return {
    message: 'same caption',
    media: { className: 'MessageMediaDocument' },
    document: {
      className: 'Document',
      id,
      size: 123456n,
      mimeType: 'video/mp4',
      attributes: [
        { className: 'DocumentAttributeFilename', fileName },
        { className: 'DocumentAttributeVideo', w: 1920, h: 1080, duration: 12 },
      ],
    },
  } as unknown as Api.Message;
}

function photoMessage(id: bigint): Api.Message {
  return {
    message: 'same caption',
    media: { className: 'MessageMediaPhoto' },
    photo: {
      className: 'Photo',
      id,
      sizes: [{ className: 'PhotoSize', w: 800, h: 600 }],
    },
  } as unknown as Api.Message;
}

test('documents with identical metadata but different Telegram IDs do not collide', () => {
  const a = documentMessage(111n);
  const b = documentMessage(222n);
  assert.notEqual(messageFingerprint(a), messageFingerprint(b));
});

test('the same document identity produces a stable fingerprint', () => {
  assert.equal(messageFingerprint(documentMessage(111n)), messageFingerprint(documentMessage(111n)));
});

test('photo IDs are part of the fingerprint', () => {
  assert.notEqual(messageFingerprint(photoMessage(1n)), messageFingerprint(photoMessage(2n)));
  assert.equal(messageFingerprint(photoMessage(1n)), messageFingerprint(photoMessage(1n)));
});
