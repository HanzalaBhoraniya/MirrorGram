const { app, BrowserWindow, Menu, dialog, shell, utilityProcess } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

let mainWindow = null;
let serverProc = null;
let activeDataDir = '';
let activeDistDir = '';
let activePort = 0;
let activeApiToken = crypto.randomBytes(32).toString('hex');
let isQuitting = false;
let gracefulExitStarted = false;

function isWritableDir(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    const probe = path.join(dirPath, `.write_test_${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

/**
 * Storage location strategy:
 * - Portable .exe: stores TelegramBackup/ right next to the .exe if writable.
 * - Installed Start Menu app (or read-only folder): stores in AppData\Roaming\MirrorGram\TelegramBackup
 *   so updates never overwrite user data and no admin permissions are required.
 */
function resolveDataDirectory() {
  const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
  if (portableDir) {
    const candidate = path.join(portableDir, 'TelegramBackup');
    if (isWritableDir(candidate)) {
      return candidate;
    }
  }
  const userDataBackup = path.join(app.getPath('userData'), 'TelegramBackup');
  fs.mkdirSync(userDataBackup, { recursive: true });
  return userDataBackup;
}

function resolveDistDirectory() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'web-dist');
  }
  return path.join(__dirname, '..', 'dist');
}

function resolveServerEntry() {
  return path.join(__dirname, '..', 'dist-server', 'server.mjs');
}

function resolveIconPath() {
  const packagedIcon = path.join(process.resourcesPath || '', 'icon.png');
  if (app.isPackaged && fs.existsSync(packagedIcon)) {
    return packagedIcon;
  }
  const devIcon = path.join(__dirname, '..', 'build', 'icon.png');
  return fs.existsSync(devIcon) ? devIcon : undefined;
}

function isAllowedExternalUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function isSameAppOrigin(rawUrl) {
  if (!activePort) return false;
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin === `http://127.0.0.1:${activePort}`;
  } catch {
    return false;
  }
}

function buildAuthenticatedBootUrl(port) {
  return `http://127.0.0.1:${port}/auth/login?token=${encodeURIComponent(activeApiToken)}`;
}

function startLocalBackend(dataDir, distDir) {
  return new Promise((resolve, reject) => {
    const serverEntry = resolveServerEntry();
    if (!fs.existsSync(serverEntry)) {
      reject(new Error(`Server bundle missing at ${serverEntry}`));
      return;
    }

    activeApiToken = crypto.randomBytes(32).toString('hex');

    const child = utilityProcess.fork(serverEntry, [], {
      env: {
        ...process.env,
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: '0',
        MIRRORGRAM_API_TOKEN: activeApiToken,
        TELEGRAM_STUDIO_DATA_DIR: dataDir,
        TELEGRAM_STUDIO_DIST_DIR: distDir,
      },
      stdio: 'pipe',
    });

    serverProc = child;
    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error(`Local server timed out while starting.\n${stderrBuf.slice(-500)}`));
      }
    }, 20000);

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8');
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() || '';
        for (const line of lines) {
          const marker = 'TELEGRAM_STUDIO_READY:';
          const idx = line.indexOf(marker);
          if (idx !== -1 && !settled) {
            try {
              const info = JSON.parse(line.slice(idx + marker.length).trim());
              if (info && typeof info.port === 'number' && info.port > 0) {
                settled = true;
                clearTimeout(timer);
                resolve(info.port);
              }
            } catch {
              // continue waiting
            }
          }
        }
      });
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
        if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
      });
    }

    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`Local server exited early (code ${code}).\n${stderrBuf.slice(-500)}`));
        return;
      }
      if (!isQuitting && serverProc === child) {
        serverProc = null;
        activePort = 0;
        void handleUnexpectedBackendExit(code, stderrBuf.slice(-400));
      }
    });
  });
}

async function handleUnexpectedBackendExit(code, stderrTail) {
  if (isQuitting) return;
  const result = await dialog.showMessageBox(mainWindow || undefined, {
    type: 'error',
    title: 'Local Server Stopped Unexpectedly',
    message: `The local MirrorGram engine stopped (exit code ${code ?? 'unknown'}).`,
    detail: stderrTail || 'You can restart the local engine without losing saved data.',
    buttons: ['Restart Engine', 'Quit'],
    defaultId: 0,
    cancelId: 1,
  });

  if (result.response === 0 && !isQuitting) {
    try {
      const port = await startLocalBackend(activeDataDir, activeDistDir);
      activePort = port;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.loadURL(buildAuthenticatedBootUrl(port));
      } else {
        createMainWindow(port);
      }
    } catch (err) {
      dialog.showErrorBox(
        'Failed to Restart Local Engine',
        err instanceof Error ? err.message : String(err)
      );
      isQuitting = true;
      app.quit();
    }
  } else {
    isQuitting = true;
    app.quit();
  }
}

function requestGracefulJobStop(port, token) {
  return new Promise((resolve) => {
    if (!port) {
      resolve();
      return;
    }
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': 2,
    };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/jobs/stop',
        method: 'POST',
        headers,
        timeout: 1500,
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve());
      }
    );
    req.on('error', () => resolve());
    req.on('timeout', () => {
      req.destroy();
      resolve();
    });
    req.write('{}');
    req.end();
  });
}

function buildAppMenu() {
  const template = [
    {
      label: 'File',
      submenu: [
        {
          label: 'Open Data Folder (TelegramBackup)',
          click: () => {
            if (activeDataDir) {
              shell.openPath(activeDataDir);
            }
          },
        },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createMainWindow(port) {
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: 'MirrorGram',
    backgroundColor: '#0E1621',
    icon: resolveIconPath(),
    autoHideMenuBar: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Open external links (my.telegram.org, t.me, etc.) in the user's system browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternalUrl(url) && !isSameAppOrigin(url)) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (!isSameAppOrigin(url)) {
      event.preventDefault();
      if (isAllowedExternalUrl(url)) {
        shell.openExternal(url);
      }
    }
  });

  win.on('closed', () => {
    mainWindow = null;
  });

  win.loadURL(buildAuthenticatedBootUrl(port));
  mainWindow = win;
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      activeDataDir = resolveDataDirectory();
      activeDistDir = resolveDistDirectory();
      buildAppMenu();
      const port = await startLocalBackend(activeDataDir, activeDistDir);
      activePort = port;
      createMainWindow(port);
    } catch (err) {
      dialog.showErrorBox(
        'MirrorGram Failed to Start',
        err instanceof Error ? err.message : String(err)
      );
      app.quit();
    }
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', (event) => {
    isQuitting = true;
    if (serverProc && !gracefulExitStarted) {
      gracefulExitStarted = true;
      event.preventDefault();
      const portToStop = activePort;
      const tokenToStop = activeApiToken;
      const procToKill = serverProc;
      serverProc = null;
      activePort = 0;

      void requestGracefulJobStop(portToStop, tokenToStop)
        .then(
          () =>
            new Promise((resolve) => {
              let done = false;
              const finish = () => {
                if (!done) {
                  done = true;
                  resolve();
                }
              };
              procToKill.once('exit', finish);
              setTimeout(finish, 1800);
            })
        )
        .finally(() => {
          try {
            procToKill.kill();
          } catch {
            // ignore
          }
          app.exit(0);
        });
    }
  });
}
