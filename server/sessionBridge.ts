import { StringSession } from 'telegram/sessions/index.js';

/**
 * Normalizes URL-safe base64 (used by Python Telethon) to standard padded base64.
 */
function normalizeBase64(input: string): string {
  let s = input.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4 !== 0) {
    s += '=';
  }
  return s;
}

/**
 * Checks whether a decoded v1 session buffer uses native GramJS structure:
 * 1 byte (dcId) + 2 bytes BE (ipLen) + ipLen bytes (ASCII IP) + 2 bytes BE (port) + 256 bytes (authKey).
 *
 * Importantly, a 14-char IPv4 address (like DC1 149.154.175.53, DC2 149.154.167.51, DC4 149.154.167.91)
 * produces a 275-byte GramJS buffer (1 + 2 + 14 + 2 + 256 = 275), which is the same total byte length
 * as a Python Telethon IPv6 buffer (1 + 16 + 2 + 256 = 275). Inspecting the embedded length prefix and
 * ASCII IP string prevents misinterpreting 14-char GramJS IPv4 sessions as Telethon IPv6.
 */
function isNativeGramJsPayload(buf: Buffer): boolean {
  if (buf.length < 265) return false;
  const dcId = buf.readUInt8(0);
  if (dcId < 1 || dcId > 10) return false;

  const ipLen = buf.readUInt16BE(1);
  if (ipLen < 4 || ipLen > 64) return false;
  if (buf.length !== 1 + 2 + ipLen + 2 + 256) return false;

  const ipSlice = buf.subarray(3, 3 + ipLen);
  for (let i = 0; i < ipSlice.length; i++) {
    const ch = ipSlice[i];
    const isDigit = ch >= 0x30 && ch <= 0x39;
    const isHexLower = ch >= 0x61 && ch <= 0x66;
    const isHexUpper = ch >= 0x41 && ch <= 0x46;
    const isDotOrColon = ch === 0x2e || ch === 0x3a;
    if (!isDigit && !isHexLower && !isHexUpper && !isDotOrColon) {
      return false;
    }
  }
  const ipStr = ipSlice.toString('utf8');
  return ipStr.includes('.') || ipStr.includes(':');
}

/**
 * Converts either a Python Telethon StringSession (v1, IPv4 or IPv6, URL-safe base64)
 * or an existing GramJS StringSession into a clean GramJS StringSession instance.
 */
export function buildGramJsSession(rawSessionString: string | null | undefined): StringSession {
  const trimmed = String(rawSessionString || '').trim();
  if (!trimmed) {
    return new StringSession('');
  }
  if (!trimmed.startsWith('1')) {
    throw new Error('Unsupported Telegram StringSession version. Expected version 1.');
  }

  const payload = normalizeBase64(trimmed.slice(1));
  const buf = Buffer.from(payload, 'base64');

  // Check native GramJS layout first so 14-char IPv4 addresses (275 bytes total) are never mistaken for Telethon IPv6
  if (isNativeGramJsPayload(buf)) {
    return new StringSession(`1${payload}`);
  }

  // Python Telethon IPv4 format: 1 (dcId) + 4 (IPv4) + 2 (port) + 256 (authKey) = 263 bytes
  if (buf.length === 263) {
    const dcId = buf.readUInt8(0);
    const ip = `${buf[1]}.${buf[2]}.${buf[3]}.${buf[4]}`;
    const port = buf.readUInt16BE(5);
    const key = buf.subarray(7, 263);

    const ipBuf = Buffer.from(ip, 'utf8');
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeInt16BE(ipBuf.length, 0);
    const portBuf = Buffer.alloc(2);
    portBuf.writeInt16BE(port, 0);

    const gramPayload = Buffer.concat([Buffer.from([dcId]), lenBuf, ipBuf, portBuf, key]).toString('base64');
    return new StringSession(`1${gramPayload}`);
  }

  // Python Telethon IPv6 format: 1 (dcId) + 16 (IPv6) + 2 (port) + 256 (authKey) = 275 bytes
  if (buf.length === 275) {
    const dcId = buf.readUInt8(0);
    const groups: string[] = [];
    for (let i = 1; i < 17; i += 2) {
      groups.push(buf.readUInt16BE(i).toString(16));
    }
    const ip = groups.join(':');
    const port = buf.readUInt16BE(17);
    const key = buf.subarray(19, 275);

    const ipBuf = Buffer.from(ip, 'utf8');
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeInt16BE(ipBuf.length, 0);
    const portBuf = Buffer.alloc(2);
    portBuf.writeInt16BE(port, 0);

    const gramPayload = Buffer.concat([Buffer.from([dcId]), lenBuf, ipBuf, portBuf, key]).toString('base64');
    return new StringSession(`1${gramPayload}`);
  }

  // Native GramJS StringSession fallback
  return new StringSession(`1${payload}`);
}

/**
 * Encodes a GramJS StringSession into Python Telethon-compatible v1 URL-safe StringSession
 * whenever the server address is IPv4, so tele_manager.db stays interoperable with Python Telethon.
 */
export function serializeTelethonCompatibleSession(session: StringSession): string {
  try {
    const dcId = session.dcId;
    const ip = session.serverAddress;
    const port = session.port;
    const authKeyObj = session.authKey;
    const keyBuf = authKeyObj?.getKey();

    if (dcId && ip && port && keyBuf && keyBuf.length === 256) {
      const ipv4Parts = ip.split('.').map((p) => Number(p));
      if (ipv4Parts.length === 4 && ipv4Parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
        const header = Buffer.alloc(7);
        header.writeUInt8(dcId, 0);
        header.writeUInt8(ipv4Parts[0], 1);
        header.writeUInt8(ipv4Parts[1], 2);
        header.writeUInt8(ipv4Parts[2], 3);
        header.writeUInt8(ipv4Parts[3], 4);
        header.writeUInt16BE(port, 5);
        const packed = Buffer.concat([header, Buffer.from(keyBuf)]);
        const b64url = packed.toString('base64').replace(/\+/g, '-').replace(/\//g, '_');
        return `1${b64url}`;
      }
    }
  } catch {
    // Fall back to standard GramJS serialization
  }
  return session.save() || '';
}
