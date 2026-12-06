export const MAX_THUMBNAIL_BYTES = 512 * 1024;

/**
 * Telegram video cover thumbnails must be JPEG. Check the file signature rather
 * than trusting a .jpg extension, so PNG/WebP uploads are rejected.
 */
export function isJpegBuffer(buffer: Buffer): boolean {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length > 4 &&
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  );
}

export function isWithinThumbnailLimit(byteLength: number): boolean {
  return Number.isFinite(byteLength) && byteLength > 0 && byteLength <= MAX_THUMBNAIL_BYTES;
}