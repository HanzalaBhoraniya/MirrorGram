import fs from 'fs';
import path from 'path';

// MirrorGram's selected Mirror Wing identity is the source of truth for all
// desktop builds. Raster exports are generated from branding/*.svg by
// branding/export_assets.py, so the Electron build only needs to stage the
// already-reviewed 512px asset instead of redrawing a different icon.
const source = path.resolve(process.cwd(), 'branding/exports/windows/icon-512.png');
const outDir = path.resolve(process.cwd(), 'build');
const outPath = path.join(outDir, 'icon.png');

if (!fs.existsSync(source)) {
  console.error(`MirrorGram brand icon is missing: ${source}`);
  console.error('Restore branding/exports/windows/icon-512.png or regenerate it from branding/mirrorgram-icon.svg.');
  process.exit(1);
}

fs.mkdirSync(outDir, { recursive: true });
fs.copyFileSync(source, outPath);
console.log(`Staged selected MirrorGram brand icon at ${outPath}`);
