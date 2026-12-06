# MirrorGram Brand Assets

The MirrorGram identity is built around **Reflected Wings**: two opposing message wings—an original and its blue reflection—split by a luminous glass seam. Their paired folds form an abstract **M**, making mirroring the first visual read while retaining the idea of message movement.

## SVG masters

| File | Purpose |
| --- | --- |
| `mirrorgram-icon.svg` | Main 1024 × 1024 app icon. Use for the website favicon, Windows icon, and standard Android launcher icon. |
| `mirrorgram-mark.svg` | Transparent blue symbol for light backgrounds, documents, and print. |
| `mirrorgram-logo.svg` | Horizontal icon + wordmark for dark website headers, presentations, and social graphics. |
| `mirrorgram-app-background.svg` | Full-bleed Android adaptive-icon background layer. |
| `mirrorgram-app-foreground.svg` | Transparent Android adaptive-icon foreground, padded for launcher masks. |

The SVG files are the editable source of truth. PNG and ICO files in `exports/` are generated from them.

## Color palette

| Role | Value |
| --- | --- |
| Sky highlight | `#48C6F7` |
| MirrorGram blue | `#27A9E1` |
| Deep blue | `#147EB8` |
| Telegram-style dark | `#0E1621` |
| White wing | `#FFFFFF` |
| Ice wing | `#C8EDFC` |

Use **Inter**, **Segoe UI**, or Arial for accompanying typography. Keep clear space around the symbol equal to at least one quarter of its width. Avoid recoloring individual wing facets, adding outlines, or placing the white symbol on a light background.

## Windows / EXE

`exports/windows/` contains:

- `mirrorgram.ico` — multi-resolution icon: 16, 24, 32, 48, 64, 96, 128, and 256 px
- `icon-512.png` — recommended Electron/electron-builder source
- `icon-16.png` through `icon-512.png` — individual sizes

The Electron project is already wired to the new design. `scripts/generate-icon.mjs` copies `branding/exports/windows/icon-512.png` to `build/icon.png` when `npm run build:win` or `npm run build:icon` runs. Electron-builder then applies it to the installer and portable executable.

For a native Windows resource or another packager, use `mirrorgram.ico` directly.

## Android / APK

`exports/android/` contains ready-to-copy resources:

```text
exports/android/
├── play-store-icon-512.png
├── mipmap-mdpi/
│   ├── ic_launcher.png
│   ├── ic_launcher_round.png
│   ├── ic_launcher_background.png
│   └── ic_launcher_foreground.png
├── mipmap-hdpi/ … mipmap-xxxhdpi/
└── mipmap-anydpi-v26/
    ├── ic_launcher.xml
    └── ic_launcher_round.xml
```

For a native Android or Capacitor project:

1. Copy the `mipmap-*` folders into `android/app/src/main/res/`, merging with existing folders.
2. Ensure `AndroidManifest.xml` references the launcher icons:

   ```xml
   <application
       android:icon="@mipmap/ic_launcher"
       android:roundIcon="@mipmap/ic_launcher_round"
       ...
   />
   ```

3. Use `play-store-icon-512.png` for the Google Play listing. This is a store-listing asset, not a replacement for the in-app launcher resources.

Android 8.0/API 26+ uses the adaptive layers automatically through `mipmap-anydpi-v26`; older versions use the standard density-specific launcher PNGs.

## Website

The landing page and app shell already use the new identity:

- Landing page: `landing/assets/`
- Vite app: `public/` and the icon links in `index.html`

For another website, copy `exports/web/` beside the HTML and add:

```html
<link rel="icon" href="favicon.svg" type="image/svg+xml" />
<link rel="icon" href="favicon.ico" sizes="any" />
<link rel="icon" href="favicon-32x32.png" type="image/png" sizes="32x32" />
<link rel="icon" href="favicon-16x16.png" type="image/png" sizes="16x16" />
<link rel="apple-touch-icon" href="apple-touch-icon.png" />
<link rel="manifest" href="site.webmanifest" />
```

Use `mirrorgram-logo.svg` for the visible header lockup. It is designed for dark backgrounds; use `mirrorgram-mark.svg` when a transparent, light-background symbol is needed.

## Regenerate exports

The export script uses CairoSVG rather than the sandbox's built-in ImageMagick SVG renderer, which can render gradients incorrectly.

```bash
cd branding
python3 -m pip install cairosvg pillow
python3 export_assets.py
```

This recreates all PNG/ICO assets from the SVG masters. After changing an SVG, rerun the script and copy the refreshed web assets into `landing/assets/` and `public/` as needed.
