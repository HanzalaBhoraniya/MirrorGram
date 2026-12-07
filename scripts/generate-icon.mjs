import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

// Generates crisp MirrorGram PNG and ICO icons using pure Node built-ins (no native imaging packages required):
// - build/icon.png (512x512 for Windows installer, Start Menu, and desktop window)
// - public/favicon-16x16.png, favicon-32x32.png, apple-touch-icon.png, icon-192.png, icon-512.png, icon-maskable-512.png, favicon.ico
// - landing/assets/favicon-16x16.png, favicon-32x32.png, apple-touch-icon.png, icon-192.png, icon-512.png, icon-maskable-512.png, favicon.ico
// - branding/exports/web/* & branding/exports/windows/mirrorgram.ico & branding/exports/android/mipmap-*
// - android/app/src/main/res/mipmap-*/ic_launcher.png & ic_launcher_round.png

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

function roundedRectSdf(x, y, left, top, right, bottom, radius) {
  const cx = Math.max(left + radius, Math.min(x, right - radius));
  const cy = Math.max(top + radius, Math.min(y, bottom - radius));
  const dx = x - cx;
  const dy = y - cy;
  const outside = Math.hypot(dx, dy);
  const insideX = Math.min(x - (left + radius), (right - radius) - x);
  const insideY = Math.min(y - (top + radius), (bottom - radius) - y);
  if (insideX >= 0 && insideY >= 0) {
    return -Math.min(insideX, insideY) - radius;
  }
  return outside - radius;
}

function pointInPolygon(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i][0], yi = pts[i][1];
    const xj = pts[j][0], yj = pts[j][1];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function distToSegment(px, py, ax, ay, bx, by) {
  const l2 = (bx - ax) * (bx - ax) + (by - ay) * (by - ay);
  if (l2 === 0) return Math.hypot(px - ax, py - ay);
  let t = ((px - ax) * (bx - ax) + (py - ay) * (by - ay)) / l2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * (bx - ax)), py - (ay + t * (by - ay)));
}

function distToPolyEdges(px, py, pts) {
  let minD = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const [ax, ay] = pts[i];
    const [bx, by] = pts[(i + 1) % pts.length];
    const d = distToSegment(px, py, ax, ay, bx, by);
    if (d < minD) minD = d;
  }
  return minD;
}

// Exact geometry from the MirrorGram dual-plane squircle SVG
const ECHO_POLY = [
  [356, 122],
  [90, 227],
  [90, 243],
  [172, 274],
  [324, 166],
  [208, 292],
  [220, 364],
  [236, 365],
  [276, 320],
];

const PRIMARY_POLY = [
  [416, 148],
  [126, 261],
  [126, 278],
  [216, 310],
  [348, 399],
  [365, 390],
  [428, 163],
];

const FOLD_POLY = [
  [216, 310],
  [392, 178],
  [258, 338],
  [244, 392],
];

const TAIL_POLY = [
  [244, 392],
  [258, 338],
  [296, 364],
];

export function renderMirrorGramPng(size, { round = false, fullBleed = false } = {}) {
  const pixels = Buffer.alloc(size * size * 4);
  const scale = size / 512;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sx = (x + 0.5) / scale;
      const sy = (y + 0.5) / scale;

      let sdf = -100;
      if (!fullBleed) {
        if (round) {
          sdf = Math.hypot(sx - 256, sy - 256) - 232;
        } else {
          sdf = roundedRectSdf(sx, sy, 24, 24, 512 - 24, 512 - 24, 108);
        }
      }

      const idx = (y * size + x) * 4;
      if (sdf > 0) {
        pixels[idx] = 0;
        pixels[idx + 1] = 0;
        pixels[idx + 2] = 0;
        pixels[idx + 3] = 0;
        continue;
      }

      // Base Dark Slate Surface Gradient (#1D2027 -> #0B0E15)
      const tBg = Math.max(0, Math.min(1, ((sx - 64) * 384 + (sy - 32) * 448) / (384 * 384 + 448 * 448)));
      let r = Math.round(29 + (11 - 29) * tBg);
      let g = Math.round(32 + (14 - 32) * tBg);
      let b = Math.round(39 + (21 - 39) * tBg);

      // Squircle stroke (#2E3440, 6px)
      if (!fullBleed && sdf >= -6) {
        r = 46;
        g = 52;
        b = 64;
      }

      // 1. Secondary Echo Plane (#192836 fill, #2E4A62 stroke)
      const inEcho = pointInPolygon(sx, sy, ECHO_POLY);
      const echoEdgeDist = distToPolyEdges(sx, sy, ECHO_POLY);
      if (inEcho) {
        r = 25;
        g = 40;
        b = 54;
      }
      if (echoEdgeDist <= 3.2) {
        r = 46;
        g = 74;
        b = 98;
      }

      // 2. Primary Paper Plane Body (#8ED5FF -> #38BDF8)
      if (pointInPolygon(sx, sy, PRIMARY_POLY)) {
        const tPlane = Math.max(0, Math.min(1, ((sx - 120) + (sy - 120)) / 560));
        r = Math.round(142 + (56 - 142) * tPlane);
        g = Math.round(213 + (189 - 213) * tPlane);
        b = Math.round(255 + (248 - 255) * tPlane);
      }

      // 3. Paper Plane Inner Folded Spine (#00668A -> #00354A)
      if (pointInPolygon(sx, sy, FOLD_POLY)) {
        const tFold = Math.max(0, Math.min(1, ((sx - 200) * 110 + (sy - 240) * 130) / (110 * 110 + 130 * 130)));
        r = 0;
        g = Math.round(102 + (53 - 102) * tFold);
        b = Math.round(138 + (74 - 138) * tFold);
      }

      // 4. Lower Tail Fold Highlight (#38BDF8)
      if (pointInPolygon(sx, sy, TAIL_POLY)) {
        r = 56;
        g = 189;
        b = 248;
      }

      // 5. Local-First Ready Dot at (388, 388)
      const dotDist = Math.hypot(sx - 388, sy - 388);
      if (dotDist <= 14) {
        r = 110;
        g = 231;
        b = 183;
      } else if (dotDist <= 24) {
        r = 11;
        g = 14;
        b = 21;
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

function buildIcoFile(pngEntries) {
  const count = pngEntries.length;
  const header = Buffer.alloc(6 + count * 16);
  header.writeUInt16LE(0, 0); // Reserved
  header.writeUInt16LE(1, 2); // ICO type
  header.writeUInt16LE(count, 4);

  let offset = header.length;
  const buffers = [header];

  pngEntries.forEach(({ size, png }, idx) => {
    const entryOffset = 6 + idx * 16;
    header[entryOffset] = size >= 256 ? 0 : size;
    header[entryOffset + 1] = size >= 256 ? 0 : size;
    header[entryOffset + 2] = 0;
    header[entryOffset + 3] = 0;
    header.writeUInt16LE(1, entryOffset + 4); // Color planes
    header.writeUInt16LE(32, entryOffset + 6); // Bits per pixel
    header.writeUInt32LE(png.length, entryOffset + 8);
    header.writeUInt32LE(offset, entryOffset + 12);
    offset += png.length;
    buffers.push(png);
  });

  return Buffer.concat(buffers);
}

// 1. Desktop / Windows 512x512 icon
const buildDir = path.resolve(process.cwd(), 'build');
fs.mkdirSync(buildDir, { recursive: true });
const png512 = renderMirrorGramPng(512, { round: false });
const png256 = renderMirrorGramPng(256, { round: false });
const png192 = renderMirrorGramPng(192, { round: false });
const png180 = renderMirrorGramPng(180, { round: false });
const png128 = renderMirrorGramPng(128, { round: false });
const png64 = renderMirrorGramPng(64, { round: false });
const png48 = renderMirrorGramPng(48, { round: false });
const png32 = renderMirrorGramPng(32, { round: false });
const png16 = renderMirrorGramPng(16, { round: false });
const pngMaskable512 = renderMirrorGramPng(512, { round: false, fullBleed: true });

const desktopIconPath = path.join(buildDir, 'icon.png');
fs.writeFileSync(desktopIconPath, png512);
console.log(`Generated desktop icon at ${desktopIconPath} (${png512.length} bytes)`);

// 2. Web & Landing assets
const webTargets = [
  path.resolve(process.cwd(), 'public'),
  path.resolve(process.cwd(), 'landing/assets'),
  path.resolve(process.cwd(), 'branding/exports/web'),
];

const webIco = buildIcoFile([
  { size: 16, png: png16 },
  { size: 32, png: png32 },
  { size: 48, png: png48 },
]);

for (const dir of webTargets) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'favicon-16x16.png'), png16);
  fs.writeFileSync(path.join(dir, 'favicon-32x32.png'), png32);
  fs.writeFileSync(path.join(dir, 'apple-touch-icon.png'), png180);
  fs.writeFileSync(path.join(dir, 'icon-192.png'), png192);
  fs.writeFileSync(path.join(dir, 'icon-512.png'), png512);
  fs.writeFileSync(path.join(dir, 'icon-maskable-512.png'), pngMaskable512);
  fs.writeFileSync(path.join(dir, 'favicon.ico'), webIco);
}

// 3. Windows ICO export
const winExportDir = path.resolve(process.cwd(), 'branding/exports/windows');
fs.mkdirSync(winExportDir, { recursive: true });
const winIco = buildIcoFile([
  { size: 16, png: png16 },
  { size: 32, png: png32 },
  { size: 48, png: png48 },
  { size: 64, png: png64 },
  { size: 128, png: png128 },
  { size: 256, png: png256 },
]);
fs.writeFileSync(path.join(winExportDir, 'mirrorgram.ico'), winIco);
fs.writeFileSync(path.join(winExportDir, 'icon-256.png'), png256);
fs.writeFileSync(path.join(winExportDir, 'icon-512.png'), png512);
fs.writeFileSync(path.join(buildDir, 'icon.ico'), winIco);

// 4. Android launcher mipmap icons
const densities = [
  ['mipmap-mdpi', 48],
  ['mipmap-hdpi', 72],
  ['mipmap-xhdpi', 96],
  ['mipmap-xxhdpi', 144],
  ['mipmap-xxxhdpi', 192],
];

const androidTargets = [path.resolve(process.cwd(), 'branding/exports/android')];
if (fs.existsSync(path.resolve(process.cwd(), 'android'))) {
  androidTargets.push(path.resolve(process.cwd(), 'android/app/src/main/res'));
}

for (const baseDir of androidTargets) {
  for (const [folder, px] of densities) {
    const dir = path.join(baseDir, folder);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ic_launcher.png'), renderMirrorGramPng(px, { round: false }));
    fs.writeFileSync(
      path.join(dir, 'ic_launcher_round.png'),
      renderMirrorGramPng(px, { round: true })
    );
  }
}
console.log('Generated all web, landing, Windows, and Android MirrorGram icon assets.');
