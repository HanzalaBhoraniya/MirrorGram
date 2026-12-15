# MirrorGram Landing Site

Static marketing site, plain-English setup guide (`/docs`), and one-line CLI installers (`/install.ps1`, `/install.sh`) for **MirrorGram CLI v1.0.0**, hosted on Vercel at `https://mirrorgram.vercel.app`.

No build step is required.

## Structure

- `index.html` — Marketing homepage with tabbed one-line installers, interactive 3-tab terminal preview, all 9 CLI command domains, direct GitHub Release binary cards, plain-English FAQ, and the `@latens0x` UPI support modal.
- `docs/index.html` — Plain-English Setup Guide served at `/docs` (5-second install, `my.telegram.org` API keys + `auth login` + encrypted vault, importing channels with fuzzy names, and a copyable commands cheat sheet).
- `how-to-use.html` — Redirects legacy `/how-to-use` links cleanly to `/docs`.
- `install.ps1` — Zero-UAC Windows PowerShell installer (`irm https://mirrorgram.vercel.app/install.ps1 | iex`).
- `install.sh` — Linux, macOS, and Android Termux installer (`curl -fsSL https://mirrorgram.vercel.app/install.sh | bash`).
- `vercel.json` — Clean URL configuration (`cleanUrls: true`, `trailingSlash: false`).
- `assets/` — MirrorGram SVG mark, lockup, and browser favicons.

## Preview locally

```bash
cd landing
python3 -m http.server 4173
```

Open `http://localhost:4173` (and `http://localhost:4173/docs/`).

## Direct GitHub Release binaries

`index.html` links directly to the latest standalone CLI binaries in `HanzalaBhoraniya/MirrorGram` GitHub Releases and verifies checksums via `SHA256SUMS.txt`:

- `mirrorgram-windows-x64.exe`
- `mirrorgram-linux-x64`
- `mirrorgram-macos-arm64`
- `mirrorgram-android-arm64`