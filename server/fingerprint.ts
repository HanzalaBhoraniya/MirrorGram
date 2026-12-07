import crypto from 'crypto';
import { Api } from 'telegram';

type FingerprintMessage = Pick<Api.Message, 'message' | 'media' | 'document' | 'photo'>;

function normalizeTextForFingerprint(text: string | null | undefined): string {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 4000);
}

function isDocument(value: unknown): value is Api.Document {
  return value instanceof Api.Document || (value as { className?: string })?.className === 'Document';
}

function isPhoto(value: unknown): value is Api.Photo {
  return value instanceof Api.Photo || (value as { className?: string })?.className === 'Photo';
}

function isFilenameAttribute(value: unknown): value is Api.DocumentAttributeFilename {
  return (
    value instanceof Api.DocumentAttributeFilename ||
    (value as { className?: string })?.className === 'DocumentAttributeFilename'
  );
}

function isVideoAttribute(value: unknown): value is Api.DocumentAttributeVideo {
  return (
    value instanceof Api.DocumentAttributeVideo ||
    (value as { className?: string })?.className === 'DocumentAttributeVideo'
  );
}

function getPhotoDimensionSignature(photo: Api.Photo): string {
  let maxW = 0;
  let maxH = 0;
  for (const size of photo.sizes || []) {
    const w = Number((size as { w?: number }).w || 0);
    const h = Number((size as { h?: number }).h || 0);
    if (w * h > maxW * maxH) {
      maxW = w;
      maxH = h;
    }
  }
  return maxW > 0 && maxH > 0 ? `photo:${maxW}x${maxH}` : 'photo';
}

/**
 * Builds a stable identity for a Telegram message.
 *
 * Telegram's document/photo IDs are part of the fingerprint so two different
 * files with the same name, size, MIME type, dimensions, and caption cannot be
 * mistaken for one another during destination reconciliation.
 */
export function messageFingerprint(msg: FingerprintMessage, overrideText?: string): string {
  const hash = crypto.createHash('sha256');
  const text = overrideText !== undefined ? overrideText : msg.message || '';
  hash.update(normalizeTextForFingerprint(text));
  hash.update(msg.media ? msg.media.className : 'None');

  if (msg.document && isDocument(msg.document)) {
    hash.update(`document:${msg.document.id?.toString() || '0'}`);
    hash.update(String(msg.document.size?.toString() || '0'));
    hash.update(msg.document.mimeType || '');
    for (const attr of msg.document.attributes || []) {
      if (isFilenameAttribute(attr)) hash.update(attr.fileName || '');
      if (isVideoAttribute(attr)) {
        hash.update(`v:${attr.w}x${attr.h}:${attr.duration}`);
      }
    }
  } else if (msg.photo && isPhoto(msg.photo)) {
    hash.update(`photo-id:${msg.photo.id?.toString() || '0'}`);
    hash.update(getPhotoDimensionSignature(msg.photo));
  }
  return hash.digest('hex');
}

/**
 * Builds an ID-independent content signature for reconciling an uncertain/retried
 * relay upload against the destination channel (where re-uploaded media receives
 * a new Telegram document/photo ID).
 */
export function messageRelayContentFingerprint(
  msg: FingerprintMessage,
  overrideText?: string
): string {
  const hash = crypto.createHash('sha256');
  const text = overrideText !== undefined ? overrideText : msg.message || '';
  hash.update(normalizeTextForFingerprint(text));
  hash.update(msg.media ? msg.media.className : 'None');

  if (msg.document && isDocument(msg.document)) {
    hash.update(`doc-size:${msg.document.size?.toString() || '0'}`);
    hash.update(msg.document.mimeType || '');
    for (const attr of msg.document.attributes || []) {
      if (isFilenameAttribute(attr)) hash.update(attr.fileName || '');
      if (isVideoAttribute(attr)) {
        hash.update(`v:${attr.w}x${attr.h}:${attr.duration}`);
      }
    }
  } else if (msg.photo && isPhoto(msg.photo)) {
    hash.update(getPhotoDimensionSignature(msg.photo));
  }
  return hash.digest('hex');
}
