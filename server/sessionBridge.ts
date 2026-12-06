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

  // Native GramJS StringSession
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
