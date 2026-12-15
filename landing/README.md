# MirrorGram Landing Page

A static, responsive landing page for MirrorGram with **no build step required**. It uses Telegram's dark color palette, loads Tailwind CSS via the Tailwind Play CDN (`cdn.tailwindcss.com`) along with Google Fonts (`Space Grotesk`, `DM Sans`, `IBM Plex Mono`, and `Material Symbols Outlined`), and embeds its interactive JavaScript and SVG icons directly inside `index.html`.

## Preview locally

```bash
cd landing
python3 -m http.server 4173
```

Open `http://localhost:4173`. You can also open `index.html` directly in a browser.

## Download links

Near the top of `index.html`, the direct GitHub Releases URLs are configured in:

```html
<script>
  window.MIRRORGRAM_DOWNLOADS = {
    windows: 'https://github.com/HanzalaBhoraniya/MirrorGram/releases/latest/download/MirrorGram-Setup.exe',
    android: 'https://github.com/HanzalaBhoraniya/MirrorGram/releases/latest/download/MirrorGram.apk',
  };
</script>
```

Every Windows and Android button on the page uses these values so users download `MirrorGram-Setup.exe` and `MirrorGram.apk` directly without navigating GitHub's release UI.

The main navigation Download button automatically favors Android on Android devices and Windows elsewhere.

## Branding

The landing page uses the MirrorGram **Mirror Wing** identity from `../branding/`:

- `assets/mirrorgram-icon.svg` — the visible header/footer icon and SVG favicon
- `assets/mirrorgram-logo.svg` — horizontal website lockup for dark backgrounds
- `assets/favicon.ico`, PNG favicons, and `apple-touch-icon.png` — browser fallbacks

The editable SVG masters and APK/EXE exports are documented in `../branding/README.md`.

## Publish

Deploy the contents of this `landing/` directory to any static host (GitHub Pages, Netlify, Vercel, Cloudflare Pages, or a normal web server). No build step is required.

## What is included

- Telegram-inspired dark UI with responsive desktop, tablet, and mobile layouts
- Windows and Android download sections with version and install details
- Feature copy based on the actual MirrorGram source: resumable backups, protected-content relay, multi-account permissions, role discovery, rebranding, PDF catalogs, image-list tools, live monitoring, and local SQLite storage
- CSS dashboard mockup with live-job animation
- Mobile navigation, scroll reveals, accessible FAQ accordions, reduced-motion support, and SEO/social metadata
- A visible disclaimer that MirrorGram is not affiliated with Telegram

## Before announcing the APK

Confirm the Android build is published, replace the Android URL above, and test the APK installation flow on a physical phone. Android may ask users to allow **Install unknown apps** for their browser or file manager.