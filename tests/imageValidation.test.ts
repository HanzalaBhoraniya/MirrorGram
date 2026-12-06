import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_THUMBNAIL_BYTES,
  isJpegBuffer,
  isWithinThumbnailLimit,
} from '../server/imageValidation.ts';

test('JPEG thumbnails are accepted by file signature', () => {
  assert.equal(isJpegBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00])), true);
  assert.equal(isJpegBuffer(Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00])), true);
});

test('PNG, WebP, empty, and tiny files are rejected even with a .jpg name', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const webp = Buffer.from('RIFFxxxxWEBP', 'ascii');
  assert.equal(isJpegBuffer(png), false);
  assert.equal(isJpegBuffer(webp), false);
  assert.equal(isJpegBuffer(Buffer.alloc(0)), false);
  assert.equal(isJpegBuffer(Buffer.from([0xff, 0xd8, 0xff])), false);
});

test('thumbnail size must be positive and no larger than 512 KiB', () => {
  assert.equal(isWithinThumbnailLimit(1), true);
  assert.equal(isWithinThumbnailLimit(MAX_THUMBNAIL_BYTES), true);
  assert.equal(isWithinThumbnailLimit(MAX_THUMBNAIL_BYTES + 1), false);
  assert.equal(isWithinThumbnailLimit(0), false);
  assert.equal(isWithinThumbnailLimit(Number.NaN), false);
});