# Building the Windows `.exe` Installer (Start Menu Ready)

This project builds two Windows executables using Electron + Node 22 built-in SQLite (no Python or Visual Studio C++ tools required):

1. **`MirrorGram-Setup-1.0.0.exe` (Recommended for all users)**
   - Double-click to install in seconds (no Administrator password required).
   - Automatically adds **MirrorGram** to **Windows Start Menu search** and creates a **Desktop shortcut**.
   - Stores your data safely in `C:\Users\<YourName>\AppData\Roaming\MirrorGram\TelegramBackup\` so updates never wipe your accounts, channels, or progress.

2. **`MirrorGram-Portable-1.0.0.exe` (Zero-install USB / Portable version)**
   - Double-click and run directly from any folder.
   - Stores your `TelegramBackup/` folder right next to the `.exe` (falls back to `AppData` if placed in a read-only folder).

---

## Option 1: Free Cloud Build via GitHub (No Tools Needed on Your PC)

1. Push this downloaded project folder to a GitHub repository (public or private).
2. Open the **Actions** tab in your GitHub repository.
3. Click **Build Windows Installer (.exe)** → **Run workflow**.
4. Wait ~3 minutes, then download **MirrorGram-Windows-Installer** (or grab it directly from the **Releases** page) to get both `.exe` files.

## Option 2: Build Locally on Any Windows PC

1. Install **Node.js 22.13.0 or newer** from [nodejs.org](https://nodejs.org).
2. Open Command Prompt inside the project folder and run:
   ```bat
   npm ci --legacy-peer-deps
   npm run build:win
   ```
3. Your `.exe` files will appear inside the `release/` folder.


For network exposure, API authentication, and credential-encryption details, see [SECURITY.md](SECURITY.md).
