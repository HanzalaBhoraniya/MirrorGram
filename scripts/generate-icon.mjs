import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

// Generates crisp MirrorGram PNG icons using pure Node built-ins (no native imaging packages required):
// - build/icon.png (512x512 for Windows installer, Start Menu, and desktop window)
// - android/app/src/main/res/mipmap-*/ic_launcher.png & ic_launcher_round.png (Android launcher icons)

const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function insideRoundedRect(x, y, left, top, right, bottom, radius) {
  const cx = Math.max(left + radius, Math.min(x, right - radius));
  const cy = Math.max(top + radius, Math.min(y, bottom - radius));
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function pointInTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const v0x = cx - ax;
  const v0y = cy - ay;
  const v1x = bx - ax;
  const v1y = by - ay;
  const v2x = px - ax;
  const v2y = py - ay;

  const dot00 = v0x * v0x + v0y * v0y;
  const dot01 = v0x * v1x + v0y * v1y;
  const dot02 = v0x * v2x + v0y * v2y;
  const dot11 = v1x * v1x + v1y * v1y;
  const dot12 = v1x * v2x + v1y * v2y;

  const invDenom = 1 / (dot00 * dot11 - dot01 * dot01);
  const u = (dot11 * dot02 - dot01 * dot12) * invDenom;
  const v = (dot00 * dot12 - dot01 * dot02) * invDenom;
  return u >= 0 && v >= 0 && u + v <= 1;
}

function renderMirrorGramPng(size, { round = false } = {}) {
  const pixels = Buffer.alloc(size * size * 4);
  const scale = size / 512;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sx = x / scale;
      const sy = y / scale;

      const inside = round
        ? (sx - 256) * (sx - 256) + (sy - 256) * (sy - 256) <= 232 * 232
        : insideRoundedRect(sx, sy, 24, 24, 512 - 24, 512 - 24, 108);

      const idx = (y * size + x) * 4;
      if (!inside) {
        pixels[idx] = 0;
        pixels[idx + 1] = 0;
        pixels[idx + 2] = 0;
        pixels[idx + 3] = 0;
        continue;
      }

      // Telegram blue vertical gradient (#3390EC -> #2272C3)
      const t = sy / 512;
      let r = Math.round(51 + (34 - 51) * t);
      let g = Math.round(144 + (114 - 144) * t);
      let b = Math.round(236 + (195 - 236) * t);

      // Paper-plane / broadcast geometric glyph in crisp white + soft ice fold
      const upperWing = pointInTriangle(sx, sy, 104, 250, 396, 128, 224, 286);
      const lowerWing = pointInTriangle(sx, sy, 224, 286, 396, 128, 336, 388);
      const innerFold = pointInTriangle(sx, sy, 224, 286, 282, 334, 214, 372);

      if (upperWing || lowerWing) {
        r = 255;
        g = 255;
        b = 255;
      } else if (innerFold) {
        r = 204;
        g = 230;
        b = 252;
      }

      pixels[idx] = r;
      pixels[idx + 1] = g;
      pixels[idx + 2] = b;
      pixels[idx + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    const rowOffset = y * (size * 4 + 1);
    raw[rowOffset] = 0;
    pixels.copy(raw, rowOffset + 1, y * size * 4, (y + 1) * size * 4);
  }
  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

// 1. Desktop / Windows 512x512 icon
const buildDir = path.resolve(process.cwd(), 'build');
fs.mkdirSync(buildDir, { recursive: true });
const desktopIconPath = path.join(buildDir, 'icon.png');
const desktopPng = renderMirrorGramPng(512, { round: false });
fs.writeFileSync(desktopIconPath, desktopPng);
console.log(`Generated desktop icon at ${desktopIconPath} (${desktopPng.length} bytes)`);

// 2. Android launcher mipmap icons (only if android/ exists)
const androidResDir = path.resolve(process.cwd(), 'android/app/src/main/res');
if (fs.existsSync(path.resolve(process.cwd(), 'android'))) {
  const densities = [
    ['mipmap-mdpi', 48],
    ['mipmap-hdpi', 72],
    ['mipmap-xhdpi', 96],
    ['mipmap-xxhdpi', 144],
    ['mipmap-xxxhdpi', 192],
  ];
  for (const [folder, px] of densities) {
    const dir = path.join(androidResDir, folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ic_launcher.png'), renderMirrorGramPng(px, { round: false }));
    fs.writeFileSync(
      path.join(dir, 'ic_launcher_round.png'),
      renderMirrorGramPng(px, { round: true })
    );
  }
  console.log(`Generated Android mipmap launcher icons in ${androidResDir}`);
}
