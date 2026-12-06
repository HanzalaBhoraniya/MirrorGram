# MirrorGram Landing Page

A self-contained, responsive landing page for MirrorGram. It uses Telegram's dark color palette and has **no external dependencies** — all CSS, JavaScript, icons, and the favicon are embedded in `index.html`.

## Preview locally

```bash
cd landing
python3 -m http.server 4173
```

Open `http://localhost:4173`. You can also open `index.html` directly in a browser.

## Set the real download links

Near the top of `index.html`, update the two URLs in this block:

```html
<script>
  window.MIRRORGRAM_DOWNLOADS = {
    windows: "https://github.com/HanzalaBhoraniya/MirrorGram/releases/latest",
    android: "https://github.com/HanzalaBhoraniya/MirrorGram/releases"
  };
</script>
```

Every Windows and Android button on the page uses these values. Point them at your published `.exe` and `.apk` files (or their release pages). The visible filenames under the buttons — for example `MirrorGram-Android-1.0.0.apk` — should then be changed to match the real files.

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