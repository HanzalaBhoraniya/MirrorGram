import { useMemo } from 'react';

export const UPI_ID = 'sohailbhoraniya98-3@okicici';
export const UPI_QR_PAYLOAD =
  'upi://pay?pa=sohailbhoraniya98-3@okicici&pn=Sohail%20Bhoraniya&aid=uGICAgICj0cGlDQ';
export const UPI_DEEP_LINK =
  'upi://pay?pa=sohailbhoraniya98-3@okicici&pn=latens0x&cu=INR';

export function AppLogo({ className = 'w-9 h-9' }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 512 512"
      fill="none"
      className={className}
      aria-hidden="true"
    >
      <defs>
        <linearGradient
          id="mg-bg-grad"
          x1="64"
          y1="32"
          x2="448"
          y2="480"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#1D2027" />
          <stop offset="100%" stopColor="#0B0E15" />
        </linearGradient>
        <linearGradient
          id="mg-primary-plane"
          x1="120"
          y1="120"
          x2="400"
          y2="400"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#8ED5FF" />
          <stop offset="100%" stopColor="#38BDF8" />
        </linearGradient>
        <linearGradient
          id="mg-plane-fold"
          x1="200"
          y1="240"
          x2="310"
          y2="370"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0%" stopColor="#00668A" />
          <stop offset="100%" stopColor="#00354A" />
        </linearGradient>
      </defs>

      <rect
        x="24"
        y="24"
        width="464"
        height="464"
        rx="108"
        fill="url(#mg-bg-grad)"
        stroke="#2E3440"
        strokeWidth="6"
      />

      <path
        d="M356 122L94 224C84 228 84 242 94 246L172 274L324 166L208 292L218 358C220 368 232 372 238 364L276 320"
        fill="#192836"
        stroke="#2E4A62"
        strokeWidth="6"
        strokeLinejoin="round"
      />

      <path
        d="M412 150L132 258C121 262 121 277 132 281L216 310L342 396C351 402 363 397 366 386L428 166C431 154 422 146 412 150Z"
        fill="url(#mg-primary-plane)"
      />

      <path
        d="M216 310L392 178L258 338L244 392L216 310Z"
        fill="url(#mg-plane-fold)"
      />

      <path
        d="M244 392L258 338L296 364L244 392Z"
        fill="#38BDF8"
        opacity="0.85"
      />

      <circle cx="388" cy="388" r="24" fill="#0B0E15" />
      <circle cx="388" cy="388" r="14" fill="#6EE7B7" />
    </svg>
  );
}

/**
 * Generates the bit-perfect 37x37 QR Version 5-M matrix for UPI_QR_PAYLOAD
 * using GF(256) Reed-Solomon error correction (primitive poly 0x11d, 2 blocks of 43 data + 24 EC bytes, mask pattern 2).
 */
function buildUpiQrMatrix(): { grid: number[][]; isFinder: (r: number, c: number) => boolean } {
  const N = 37;
  const grid: number[][] = Array.from({ length: N }, () => Array(N).fill(0));
  const reserved: boolean[][] = Array.from({ length: N }, () => Array(N).fill(false));

  const markFinder = (r0: number, c0: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr;
        const c = c0 + dc;
        if (r >= 0 && r < N && c >= 0 && c < N) {
          reserved[r][c] = true;
          if (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) {
            if (
              dr === 0 ||
              dr === 6 ||
              dc === 0 ||
              dc === 6 ||
              (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
            ) {
              grid[r][c] = 1;
            }
          }
        }
      }
    }
  };

  markFinder(0, 0);
  markFinder(0, N - 7);
  markFinder(N - 7, 0);

  // Alignment pattern at (30, 30)
  for (let dr = -2; dr <= 2; dr++) {
    for (let dc = -2; dc <= 2; dc++) {
      const r = 30 + dr;
      const c = 30 + dc;
      reserved[r][c] = true;
      if (Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0)) {
        grid[r][c] = 1;
      }
    }
  }

  // Timing patterns
  for (let i = 8; i < N - 8; i++) {
    reserved[6][i] = true;
    reserved[i][6] = true;
    grid[6][i] = i % 2 === 0 ? 1 : 0;
    grid[i][6] = i % 2 === 0 ? 1 : 0;
  }

  // Dark module and format info reservation
  reserved[N - 8][8] = true;
  grid[N - 8][8] = 1;
  for (let i = 0; i < 9; i++) {
    reserved[8][i] = true;
    reserved[i][8] = true;
  }
  for (let i = N - 8; i < N; i++) {
    reserved[8][i] = true;
    reserved[i][8] = true;
  }

  // Format information bits for EC Level M (00) + Mask 2 (010) => 0b101111001111100
  const formatBits = 0b101111001111100;
  const fCoords1: Array<[number, number]> = [
    [8, 0],
    [8, 1],
    [8, 2],
    [8, 3],
    [8, 4],
    [8, 5],
    [8, 7],
    [8, 8],
    [7, 8],
    [5, 8],
    [4, 8],
    [3, 8],
    [2, 8],
    [1, 8],
    [0, 8],
  ];
  const fCoords2: Array<[number, number]> = [
    [N - 1, 8],
    [N - 2, 8],
    [N - 3, 8],
    [N - 4, 8],
    [N - 5, 8],
    [N - 6, 8],
    [N - 7, 8],
    [8, N - 8],
    [8, N - 7],
    [8, N - 6],
    [8, N - 5],
    [8, N - 4],
    [8, N - 3],
    [8, N - 2],
    [8, N - 1],
  ];
  for (let i = 0; i < 15; i++) {
    const bit = (formatBits >> (14 - i)) & 1;
    grid[fCoords1[i][0]][fCoords1[i][1]] = bit;
    grid[fCoords2[i][0]][fCoords2[i][1]] = bit;
  }

  // GF(256) tables with primitive polynomial 0x11d
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  const gfMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

  // Generator polynomial of degree 24
  let gen = [1];
  for (let i = 0; i < 24; i++) {
    const next = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j];
      next[j + 1] ^= gfMul(gen[j], EXP[i]);
    }
    gen = next;
  }

  const rsEncode = (data: number[]) => {
    const rem = new Array(24).fill(0);
    for (const b of data) {
      const factor = b ^ rem[0];
      rem.shift();
      rem.push(0);
      for (let j = 0; j < 24; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
    return rem;
  };

  // Encode byte-mode stream for UPI_QR_PAYLOAD (82 bytes -> 86 total data codewords across 2 blocks of 43)
  const bitStream: number[] = [0, 1, 0, 0]; // Mode 0100 (Byte)
  const len = UPI_QR_PAYLOAD.length;
  for (let i = 7; i >= 0; i--) bitStream.push((len >> i) & 1);
  for (let idx = 0; idx < len; idx++) {
    const code = UPI_QR_PAYLOAD.charCodeAt(idx);
    for (let i = 7; i >= 0; i--) bitStream.push((code >> i) & 1);
  }
  // 4-bit terminator + pad bytes (0xEC, 0x11)
  bitStream.push(0, 0, 0, 0);
  const codewords: number[] = [];
  for (let i = 0; i < bitStream.length; i += 8) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bitStream[i + j];
    codewords.push(b);
  }
  const pads = [0xec, 0x11];
  while (codewords.length < 86) {
    codewords.push(pads[codewords.length % 2]);
  }

  const block1 = codewords.slice(0, 43);
  const block2 = codewords.slice(43, 86);
  const ec1 = rsEncode(block1);
  const ec2 = rsEncode(block2);

  const interleaved: number[] = [];
  for (let i = 0; i < 43; i++) {
    interleaved.push(block1[i], block2[i]);
  }
  for (let i = 0; i < 24; i++) {
    interleaved.push(ec1[i], ec2[i]);
  }

  const allBits: number[] = [];
  for (const byte of interleaved) {
    for (let i = 7; i >= 0; i--) allBits.push((byte >> i) & 1);
  }

  // Place bits in standard QR zig-zag upward/downward 2-column sweep and unmask with Mask 2 (c % 3 === 0)
  let bitIdx = 0;
  let upward = true;
  for (let rightCol = N - 1; rightCol > 0; rightCol -= 2) {
    if (rightCol === 6) rightCol = 5;
    for (let step = 0; step < N; step++) {
      const r = upward ? N - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = rightCol - dc;
        if (!reserved[r][c]) {
          const dataBit = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
          const maskedBit = c % 3 === 0 ? dataBit ^ 1 : dataBit;
          grid[r][c] = maskedBit;
        }
      }
    }
    upward = !upward;
  }

  const isFinder = (r: number, c: number) =>
    (r <= 6 && c <= 6) || (r <= 6 && c >= N - 7) || (r >= N - 7 && c <= 6);

  return { grid, isFinder };
}

export function getUpiQrSvgMarkup(): string {
  const { grid, isFinder } = buildUpiQrMatrix();
  const rects: string[] = [];
  for (let r = 0; r < 37; r++) {
    for (let c = 0; c < 37; c++) {
      if (grid[r][c] === 1) {
        const x = 40 + c * 10;
        const y = 40 + r * 10;
        const fill = isFinder(r, c) ? '#00354A' : '#10131A';
        rects.push(`<rect x="${x}" y="${y}" width="10" height="10" rx="2" fill="${fill}" />`);
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 450 450" shape-rendering="geometricPrecision"><rect width="450" height="450" rx="32" fill="#E0E2EC" />${rects.join('')}</svg>`;
}

export function UpiQrCodeSvg({ className = 'w-full h-full' }: { className?: string }) {
  const { grid, isFinder } = useMemo(() => buildUpiQrMatrix(), []);

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 450 450"
      shapeRendering="geometricPrecision"
      className={className}
      role="img"
      aria-label={`UPI QR Code for ${UPI_ID}`}
    >
      <rect width="450" height="450" rx="32" fill="#E0E2EC" />
      {grid.map((row, r) =>
        row.map((val, c) =>
          val === 1 ? (
            <rect
              key={`${r}-${c}`}
              x={40 + c * 10}
              y={40 + r * 10}
              width="10"
              height="10"
              rx="2"
              fill={isFinder(r, c) ? '#00354A' : '#10131A'}
            />
          ) : null
        )
      )}
    </svg>
  );
}
