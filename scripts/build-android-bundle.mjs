import crypto from 'crypto';
import esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';

const rootDir = process.cwd();
const outDir = path.resolve(rootDir, 'android/app/src/main/assets/nodejs-project');
const distDir = path.resolve(rootDir, 'dist');

if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  throw new Error('Frontend build missing at dist/index.html. Run "npm run build" first.');
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

// Bundle the entire Node.js backend + pure JS deps into one standalone CommonJS file for nodejs-mobile (Node 18)
await esbuild.build({
  entryPoints: [path.resolve(rootDir, 'server.ts')],
  outfile: path.join(outDir, 'server.cjs'),
  bundle: true,
  platform: 'node',
  target: 'node18',
  format: 'cjs',
  banner: {
    js: "const __importMetaUrl = require('url').pathToFileURL(__filename).href;",
  },
  alias: {
    bufferutil: path.resolve(rootDir, 'node_modules/bufferutil/fallback.js'),
    'utf-8-validate': path.resolve(rootDir, 'node_modules/utf-8-validate/fallback.js'),
  },
  external: ['vite', 'fsevents', 'node:sqlite'],
  define: {
    'process.env.NODE_ENV': '"production"',
    'import.meta.url': '__importMetaUrl',
  },
  sourcemap: false,
  logLevel: 'info',
});

// Copy sql.js WebAssembly binary next to server.cjs
const wasmSrc = path.resolve(rootDir, 'node_modules/sql.js/dist/sql-wasm.wasm');
if (!fs.existsSync(wasmSrc)) {
  throw new Error(`Missing sql.js WASM file at ${wasmSrc}`);
}
fs.copyFileSync(wasmSrc, path.join(outDir, 'sql-wasm.wasm'));

// Copy unicode-properties trie binary used by pdfkit/fontkit next to server.cjs
const unicodeTrieSrc = path.resolve(rootDir, 'node_modules/unicode-properties/data.trie');
if (fs.existsSync(unicodeTrieSrc)) {
  fs.copyFileSync(unicodeTrieSrc, path.join(outDir, 'data.trie'));
}

// Copy PDFKit built-in font metrics & ICC profile data next to server.cjs
for (const sub of ['data', 'standard-fonts']) {
  const srcSub = path.resolve(rootDir, 'node_modules/pdfkit/js', sub);
  if (fs.existsSync(srcSub)) {
    fs.cpSync(srcSub, path.join(outDir, sub), { recursive: true });
  }
}

// Copy Vite production frontend bundle into nodejs-project/dist
fs.cpSync(distDir, path.join(outDir, 'dist'), { recursive: true });

// Write deterministic bundle hash so the Android app refreshes extracted assets on APK upgrade
const hash = crypto.createHash('sha256');
hash.update(fs.readFileSync(path.join(outDir, 'server.cjs')));
hash.update(fs.readFileSync(path.join(outDir, 'dist/index.html')));
const bundleVersion = hash.digest('hex').slice(0, 16);
fs.writeFileSync(path.join(outDir, 'bundle-version.txt'), `${bundleVersion}\n`, 'utf8');

const serverSizeKb = (fs.statSync(path.join(outDir, 'server.cjs')).size / 1024).toFixed(1);
console.log(
  `Prepared Android nodejs-project bundle in ${outDir} (server.cjs: ${serverSizeKb} KB, version: ${bundleVersion})`
);
