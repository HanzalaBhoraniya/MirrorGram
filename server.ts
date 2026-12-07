import 'dotenv/config';
import express, { type NextFunction, type Request, type Response } from 'express';
import fs from 'fs';
import http from 'http';
import multer from 'multer';
import path from 'path';
import { WebSocket, WebSocketServer } from 'ws';
import type { DashboardSnapshot } from './src/types.ts';
import { checkCatchUpStatus, runBackupJob } from './server/backupEngine.ts';
import {
  listGeneratedPdfs,
  runChannelMultiplierJob,
  runCreateImageListChannelJob,
  runPdfCatalogJob,
  runPinImagesJob,
} from './server/catalogEngine.ts';
import { db, normalizeChannelId } from './server/db.ts';
import { initSqliteEngine } from './server/sqliteAdapter.ts';
import { jobManager } from './server/jobManager.ts';
import {
  DB_BACKUP_DIR,
  DB_PATH,
  DEFAULT_THUMBNAIL_PATH,
  LOG_PATH,
  PDF_DIR,
  UPLOAD_TEMP_FOLDER,
  appendDiagnosticLog,
  cleanupTempDir,
  ensureWorkspaceDirs,
  normalizePhoneNumber,
  readRecentLogs,
  resolveSafePath,
} from './server/paths.ts';
import {
  applyRebrandCaption,
  loadRebrandRules,
  normalizeRebrandRulesInput,
  resolveThumbnailPath,
  saveRebrandRules,
} from './server/rebrand.ts';
import {
  cancelAccountAuth,
  checkAllAccountsHealth,
  discoverRolesForPair,
  listAccountChannelDialogs,
  logoutAccountSession,
  registerChannelManual,
  repairSavedChannelEntity,
  runPermissionMatrixRefresh,
  startAccountAuth,
  verifyAccountAuth,
} from './server/telegramClient.ts';
import {
  createSecurityMiddleware,
  hasValidAuthHeaders,
  isLoopbackHostHeader,
  registerAuthRoutes,
  resolveSecurityConfig,
} from './server/security.ts';
import {
  isJpegBuffer,
  isWithinThumbnailLimit,
  MAX_THUMBNAIL_BYTES,
} from './server/imageValidation.ts';

ensureWorkspaceDirs();

function loadSecurityConfig() {
  try {
    const isDev = process.env.NODE_ENV !== 'production';
    const rawHost = String(process.env.HOST || '').trim();
    const isWildcardDevHost =
      isDev &&
      (rawHost === '0.0.0.0' || rawHost === '::') &&
      !process.env.MIRRORGRAM_ALLOW_REMOTE &&
      !process.env.MIRRORGRAM_API_TOKEN;
    return resolveSecurityConfig(
      isWildcardDevHost ? { ...process.env, HOST: '127.0.0.1' } : process.env
    );
  } catch (err) {
    console.error(`MirrorGram security configuration error: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}

const security = loadSecurityConfig();
const isHostedDevPreview =
  process.env.NODE_ENV !== 'production' &&
  /\.run\.app$/i.test(String(process.env.APP_URL || '').replace(/^https?:\/\//, '').split('/')[0]);
const app = express();
app.disable('x-powered-by');
app.use(createSecurityMiddleware(security, { allowPreviewFrame: isHostedDevPreview }));
registerAuthRoutes(app, security);
app.use(express.json({ limit: '2mb' }));

function isSameHostOrigin(originHeader: string | undefined, hostHeader: string | undefined): boolean {
  if (!originHeader || !hostHeader) return true;
  try {
    const originHost = new URL(originHeader).host.toLowerCase();
    const expectedHosts = hostHeader
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean);
    return expectedHosts.includes(originHost);
  } catch {
    return false;
  }
}

// Same-origin CSRF guard for local API mutations and sensitive exports
app.use('/api', (req, res, next) => {
  const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase());
  const requestPath = req.path.toLowerCase();
  const isSensitiveExport =
    req.method.toUpperCase() === 'GET' &&
    (requestPath === '/database/export' ||
      requestPath.startsWith('/database/backups/') ||
      requestPath === '/logs/download');

  if (!isMutation && !isSensitiveExport) {
    next();
    return;
  }

  const expectedHost = (req.get('host') || '').trim();
  const origin = req.get('origin');
  const referer = req.get('referer');

  if (origin && !isSameHostOrigin(origin, expectedHost)) {
    res.status(403).json({ error: 'Cross-origin request blocked.' });
    return;
  }
  if (!origin && referer && !isSameHostOrigin(referer, expectedHost)) {
    res.status(403).json({ error: 'Cross-origin request blocked.' });
    return;
  }
  next();
});

const uploadDb = multer({
  dest: UPLOAD_TEMP_FOLDER,
  limits: { fileSize: 250 * 1024 * 1024 },
});

const uploadThumb = multer({
  dest: UPLOAD_TEMP_FOLDER,
  limits: { fileSize: 10 * 1024 * 1024 },
});

function buildSnapshot(): DashboardSnapshot {
  const rebrand = loadRebrandRules();
  return {
    accounts: db.listAccountsDTO(),
    channels: db.listChannelsDTO(),
    access: db.listChannelAccessDTO(),
    uncertain: db.getUncertainRecordsDTO(),
    pairs: db.listBackupPairsDTO(),
    pdfs: listGeneratedPdfs(),
    backups: db.listBackups(),
    rebrand,
    thumbnail_exists: Boolean(resolveThumbnailPath(rebrand)),
    db_stats: db.getStats(),
    job: jobManager.getState(),
  };
}

function asyncHandler(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    void fn(req, res).catch(next);
  };
}

// ---------------- SNAPSHOT & JOBS ----------------

app.get('/api/snapshot', (_req, res) => {
  res.json(buildSnapshot());
});

app.post('/api/jobs/stop', (_req, res) => {
  const stopped = jobManager.requestStop();
  res.json({ ok: true, stopped, job: jobManager.getState() });
});

// ---------------- ACCOUNTS & AUTH WIZARD ----------------

app.post(
  '/api/accounts/auth/start',
  asyncHandler(async (req, res) => {
    const { phone, api_id, api_hash } = req.body || {};
    const result = await startAccountAuth({
      phone: String(phone || ''),
      api_id: Number(api_id),
      api_hash: String(api_hash || ''),
    });
    res.json({ ok: true, ...result });
  })
);

app.post(
  '/api/accounts/auth/verify',
  asyncHandler(async (req, res) => {
    const { authId, phoneCode, password2fa } = req.body || {};
    if (!authId || typeof authId !== 'string') {
      res.status(400).json({ error: 'Missing authId.' });
      return;
    }
    const result = await verifyAccountAuth({
      authId,
      phoneCode: phoneCode ? String(phoneCode) : undefined,
      password2fa: password2fa ? String(password2fa) : undefined,
    });
    res.json({ ok: true, ...result, snapshot: result.account ? buildSnapshot() : undefined });
  })
);

app.post(
  '/api/accounts/auth/cancel',
  asyncHandler(async (req, res) => {
    const { authId } = req.body || {};
    if (authId && typeof authId === 'string') {
      await cancelAccountAuth(authId);
    }
    res.json({ ok: true });
  })
);

app.post(
  '/api/accounts/check',
  asyncHandler(async (req, res) => {
    const phone = req.body?.phone ? String(req.body.phone) : undefined;
    await checkAllAccountsHealth(phone);
    const snapshot = buildSnapshot();
    const checkedAccounts = phone
      ? snapshot.accounts.filter((a) => a.phone === (normalizePhoneNumber(phone) || phone.trim()))
      : snapshot.accounts;
    const summary = {
      active_count: checkedAccounts.filter((a) => a.account_status === 'active').length,
      logged_out_count: checkedAccounts.filter((a) => a.account_status === 'logged_out').length,
      unreachable_count: checkedAccounts.filter((a) => a.account_status === 'unreachable').length,
    };
    res.json({ ok: true, summary, snapshot });
  })
);

app.delete(
  '/api/accounts/:phone',
  asyncHandler(async (req, res) => {
    const phone = String(req.params.phone || '').trim();
    if (!phone) {
      res.status(400).json({ error: 'Phone is required.' });
      return;
    }
    await logoutAccountSession(phone);
    db.deleteAccount(phone);
    appendDiagnosticLog('INFO', 'account_deleted', { phone });
    res.json({ ok: true, snapshot: buildSnapshot() });
  })
);

app.get(
  '/api/accounts/:phone/dialogs',
  asyncHandler(async (req, res) => {
    const phone = String(req.params.phone || '').trim();
    const dialogs = await listAccountChannelDialogs(phone);
    res.json({ ok: true, dialogs });
  })
);

// ---------------- CHANNELS & PERMISSIONS ----------------

app.post(
  '/api/channels/import',
  asyncHandler(async (req, res) => {
    const { account_phone, items } = req.body || {};
    const normalizedPhone = normalizePhoneNumber(String(account_phone || '')) || String(account_phone || '').trim();
    if (!normalizedPhone || !Array.isArray(items) || items.length === 0) {
      res.status(400).json({ error: 'Select at least one channel to import.' });
      return;
    }
    const account = db.getAccountRaw(normalizedPhone);
    if (!account) {
      res.status(404).json({ error: `Account ${normalizedPhone} was not found.` });
      return;
    }

    let imported = 0;
    db.runInTransaction(() => {
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        const channelId = normalizeChannelId(item.channel_id);
        const ctype = item.channel_type === 'source' ? 'source' : 'destination';
        if (channelId === null) continue;
        const rawAccessHash = String(item.access_hash ?? '0').trim();
        const safeAccessHash = /^-?\d+$/.test(rawAccessHash) ? rawAccessHash : '0';
        db.addChannel(channelId, String(item.title || `Channel ${channelId}`), ctype, item.username || null);
        db.saveChannelAccess({
          account_phone: account.phone,
          channel_id: channelId,
          channel_type: ctype,
          access_hash: safeAccessHash,
          title: String(item.title || ''),
          username: item.username || null,
          can_read: Boolean(item.can_read ?? true),
          can_post: Boolean(item.can_post ?? false),
          is_admin: Boolean(item.is_admin ?? false),
          is_owner: Boolean(item.is_owner ?? false),
          access_state: 'verified',
        });
        imported++;
      }
    });
    res.json({ ok: true, imported, snapshot: buildSnapshot() });
  })
);

app.post(
  '/api/channels/manual',
  asyncHandler(async (req, res) => {
    const { locator, channel_type } = req.body || {};
    const ctype = channel_type === 'destination' ? 'destination' : 'source';
    if (!locator || typeof locator !== 'string' || !locator.trim()) {
      res.status(400).json({ error: 'Enter a channel @username, t.me link, or Channel ID.' });
      return;
    }
    const channel = await registerChannelManual(locator.trim(), ctype);
    res.json({ ok: true, channel, snapshot: buildSnapshot() });
  })
);

app.post(
  '/api/channels/toggle-type',
  asyncHandler(async (req, res) => {
    const channelId = normalizeChannelId(req.body?.channel_id);
    const oldType = req.body?.channel_type === 'source' ? 'source' : 'destination';
    const newType = oldType === 'source' ? 'destination' : 'source';
    if (channelId === null) {
      res.status(400).json({ error: 'Invalid channel ID.' });
      return;
    }
    db.changeChannelType(channelId, oldType, newType);
    res.json({ ok: true, snapshot: buildSnapshot() });
  })
);

app.post(
  '/api/channels/repair',
  asyncHandler(async (req, res) => {
    const channelId = normalizeChannelId(req.body?.channel_id);
    const channelType = req.body?.channel_type === 'source' ? 'source' : 'destination';
    if (channelId === null) {
      res.status(400).json({ error: 'Invalid channel ID.' });
      return;
    }
    const result = await repairSavedChannelEntity(channelId, channelType);
    res.json({ ok: true, ...result, snapshot: buildSnapshot() });
  })
);

app.delete(
  '/api/channels',
  asyncHandler(async (req, res) => {
    const channelId = normalizeChannelId(req.body?.channel_id);
    const channelType = req.body?.channel_type === 'source' ? 'source' : 'destination';
    if (channelId === null) {
      res.status(400).json({ error: 'Invalid channel ID.' });
      return;
    }
    db.removeChannel(channelId, channelType);
    res.json({ ok: true, snapshot: buildSnapshot() });
  })
);

app.post(
  '/api/permissions/refresh',
  asyncHandler(async (_req, res) => {
    const job = jobManager.startJob(
      'permission_refresh',
      'Refresh Account × Channel Permissions',
      (signal) => runPermissionMatrixRefresh(signal)
    );
    res.json({ ok: true, job });
  })
);

app.post(
  '/api/channels/pin-images',
  asyncHandler(async (req, res) => {
    const channelId = normalizeChannelId(req.body?.channel_id);
    const limit = Number(req.body?.limit || 20);
    const silent = req.body?.silent !== false;
    if (channelId === null) {
      res.status(400).json({ error: 'Invalid channel ID.' });
      return;
    }
    const chan = db.getChannel(channelId);
    const job = jobManager.startJob(
      'pin_images',
      `Pin Images in ${chan?.title || channelId}`,
      (signal) => runPinImagesJob({ channelId, limit, silent, signal })
    );
    res.json({ ok: true, job });
  })
);

app.post(
  '/api/channels/multiplier',
  asyncHandler(async (req, res) => {
    const sourceTarget = String(req.body?.source_target || '').trim();
    const rawCount = req.body?.count === undefined ? 1 : Number(req.body?.count);
    const includeList = Boolean(req.body?.include_list);
    if (!sourceTarget) {
      res.status(400).json({ error: 'Select a source channel or enter an outside channel.' });
      return;
    }
    if (!Number.isFinite(rawCount) || rawCount < 1) {
      res.status(400).json({ error: 'Count must be a positive integer between 1 and 20.' });
      return;
    }
    const count = Math.min(20, Math.floor(rawCount));
    const job = jobManager.startJob(
      'channel_multiplier',
      `Auto-Create ${count} Backup Channel(s)`,
      (signal) => runChannelMultiplierJob({ sourceTarget, count, includeList, signal })
    );
    res.json({ ok: true, job });
  })
);

// ---------------- BACKUPS, CATCH-UP & UNCERTAIN RECOVERY ----------------

app.post(
  '/api/backups/probe-roles',
  asyncHandler(async (req, res) => {
    const sourceId = normalizeChannelId(req.body?.source_id);
    const destId = normalizeChannelId(req.body?.dest_id);
    if (sourceId === null || destId === null) {
      res.status(400).json({ error: 'Select both a source and destination channel.' });
      return;
    }
    if (sourceId === destId) {
      res.status(400).json({ error: 'Source and destination channels must be different.' });
      return;
    }
    const sourceChan = db.getChannel(sourceId, 'source');
    const destChan = db.getChannel(destId, 'destination');
    if (!sourceChan || !destChan) {
      res.status(404).json({ error: 'Source or destination channel not found.' });
      return;
    }
    const roles = await discoverRolesForPair(sourceChan, destChan);
    res.json({ ok: true, roles: roles.summary, snapshot: buildSnapshot() });
  })
);

app.post(
  '/api/backups/start',
  asyncHandler(async (req, res) => {
    const sourceId = normalizeChannelId(req.body?.source_id);
    const destId = normalizeChannelId(req.body?.dest_id);
    if (sourceId === null || destId === null) {
      res.status(400).json({ error: 'Select both a source and destination channel.' });
      return;
    }
    if (sourceId === destId) {
      res.status(400).json({ error: 'Source and destination channels must be different.' });
      return;
    }
    const sourceChan = db.getChannel(sourceId, 'source');
    const destChan = db.getChannel(destId, 'destination');
    if (!sourceChan || !destChan) {
      res.status(404).json({ error: 'Source or destination channel not found.' });
      return;
    }
    const job = jobManager.startJob(
      'backup',
      `Backup: ${sourceChan.title} → ${destChan.title}`,
      (signal) => runBackupJob({ sourceId, destId, signal })
    );
    res.json({ ok: true, job });
  })
);

app.post(
  '/api/backups/catchup-check',
  asyncHandler(async (req, res) => {
    const sourceId = normalizeChannelId(req.body?.source_id);
    const destId = normalizeChannelId(req.body?.dest_id);
    if (sourceId === null || destId === null) {
      res.status(400).json({ error: 'Invalid source or destination ID.' });
      return;
    }
    if (sourceId === destId) {
      res.status(400).json({ error: 'Source and destination channels must be different.' });
      return;
    }
    const status = await checkCatchUpStatus(sourceId, destId);
    res.json({ ok: true, status });
  })
);

app.post(
  '/api/backups/catchup-start',
  asyncHandler(async (req, res) => {
    const sourceId = normalizeChannelId(req.body?.source_id);
    const destId = normalizeChannelId(req.body?.dest_id);
    if (sourceId === null || destId === null) {
      res.status(400).json({ error: 'Invalid source or destination ID.' });
      return;
    }
    if (sourceId === destId) {
      res.status(400).json({ error: 'Source and destination channels must be different.' });
      return;
    }
    const sourceChan = db.getChannel(sourceId, 'source');
    const destChan = db.getChannel(destId, 'destination');
    if (!sourceChan || !destChan) {
      res.status(404).json({ error: 'Channel pair not found.' });
      return;
    }
    const job = jobManager.startJob(
      'catchup',
      `Catch-Up Sync: ${sourceChan.title} → ${destChan.title}`,
      (signal) => runBackupJob({ sourceId, destId, signal })
    );
    res.json({ ok: true, job });
  })
);

app.post(
  '/api/uncertain/resolve',
  asyncHandler(async (req, res) => {
    const sourceId = normalizeChannelId(req.body?.source_id);
    const destId = normalizeChannelId(req.body?.dest_id);
    const msgId = Number(req.body?.msg_id);
    const action = req.body?.action === 'retry' ? 'retry' : 'skip';
    if (sourceId === null || destId === null || !Number.isInteger(msgId)) {
      res.status(400).json({ error: 'Invalid uncertain record reference.' });
      return;
    }
    db.resolveUncertain(sourceId, destId, msgId, action);
    res.json({ ok: true, snapshot: buildSnapshot() });
  })
);

// ---------------- CATALOGS & PDFs ----------------

app.post(
  '/api/catalogs/list-channel',
  asyncHandler(async (req, res) => {
    const target = String(req.body?.target || '').trim();
    const strictPhotosOnly = req.body?.strict_photos_only !== false;
    const resetProgress = Boolean(req.body?.reset_progress);
    if (!target) {
      res.status(400).json({ error: 'Select a channel or enter an outside channel link.' });
      return;
    }
    const job = jobManager.startJob(
      'list_channel',
      `Build Image List Channel`,
      (signal) =>
        runCreateImageListChannelJob({
          target,
          strictPhotosOnly,
          resetProgress,
          signal,
        })
    );
    res.json({ ok: true, job });
  })
);

app.post(
  '/api/catalogs/pdf',
  asyncHandler(async (req, res) => {
    const target = String(req.body?.target || '').trim();
    const style = req.body?.style === 'photobook' ? 'photobook' : 'catalog';
    if (!target) {
      res.status(400).json({ error: 'Select a channel or enter an outside channel link.' });
      return;
    }
    const job = jobManager.startJob(
      'pdf_catalog',
      `Generate ${style === 'photobook' ? 'Photo Book' : 'Visual Catalog'} PDF`,
      (signal) => runPdfCatalogJob({ target, style, signal })
    );
    res.json({ ok: true, job });
  })
);

app.get('/api/pdfs/:filename', (req, res) => {
  try {
    const safePath = resolveSafePath(PDF_DIR, path.basename(String(req.params.filename || '')));
    if (!fs.existsSync(safePath)) {
      res.status(404).json({ error: 'PDF file not found.' });
      return;
    }
    res.download(safePath);
  } catch {
    res.status(400).json({ error: 'Invalid filename.' });
  }
});

app.delete('/api/pdfs/:filename', (req, res) => {
  try {
    const safePath = resolveSafePath(PDF_DIR, path.basename(String(req.params.filename || '')));
    if (fs.existsSync(safePath)) fs.unlinkSync(safePath);
    res.json({ ok: true, snapshot: buildSnapshot() });
  } catch {
    res.status(400).json({ error: 'Invalid filename.' });
  }
});

// ---------------- REBRANDING ENGINE (Option 18) ----------------

app.get('/api/rebrand', (_req, res) => {
  const rules = loadRebrandRules();
  res.json({ ok: true, rules, thumbnail_exists: Boolean(resolveThumbnailPath(rules)) });
});

app.put('/api/rebrand', (req, res) => {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    res.status(400).json({ error: 'Rebrand rules payload must be a JSON object.' });
    return;
  }
  const rules = saveRebrandRules(normalizeRebrandRulesInput(req.body));
  res.json({ ok: true, rules, thumbnail_exists: Boolean(resolveThumbnailPath(rules)) });
});

app.post('/api/rebrand/preview', (req, res) => {
  const sample = String(req.body?.sample || '');
  const rules =
    req.body?.rules && typeof req.body.rules === 'object'
      ? normalizeRebrandRulesInput(req.body.rules)
      : loadRebrandRules();
  const isMedia = req.body?.is_media !== false;
  const output = applyRebrandCaption(sample, rules, true, isMedia ? 1024 : 4096);
  res.json({ ok: true, output, length: output.length, limit: isMedia ? 1024 : 4096 });
});

app.post('/api/rebrand/thumbnail', uploadThumb.single('thumbnail'), (req, res) => {
  const file = req.file;
  if (!file) {
    res.status(400).json({ error: 'No thumbnail image uploaded.' });
    return;
  }
  try {
    const buf = fs.readFileSync(file.path);
    if (!isJpegBuffer(buf)) {
      res.status(400).json({
        error: 'Telegram video covers must be JPEG images. Upload a .jpg file or use the studio uploader to convert PNG automatically.',
      });
      return;
    }
    if (!isWithinThumbnailLimit(buf.length)) {
      res.status(400).json({
        error: `Cover thumbnail is too large. Please keep JPEG covers under ${Math.floor(
          MAX_THUMBNAIL_BYTES / 1024
        )} KB (ideally under 200 KB for Telegram).`,
      });
      return;
    }
    fs.copyFileSync(file.path, DEFAULT_THUMBNAIL_PATH);
    const rules = loadRebrandRules();
    rules.thumbnail_path = 'Resources/Thumbnails/cover.jpg';
    saveRebrandRules(rules);
    res.json({ ok: true, thumbnail_exists: true, snapshot: buildSnapshot() });
  } finally {
    fs.rmSync(file.path, { force: true });
  }
});

app.get('/api/rebrand/thumbnail', (_req, res) => {
  const thumbPath = resolveThumbnailPath();
  if (!thumbPath) {
    res.status(404).end();
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(thumbPath);
});

// ---------------- DATABASE IMPORT / EXPORT / DIAGNOSTICS ----------------

app.post('/api/database/import', uploadDb.single('database'), (req, res) => {
  const file = req.file;
  if (!file) {
    res.status(400).json({ error: 'No tele_manager.db file uploaded.' });
    return;
  }
  if (jobManager.isRunning()) {
    fs.rmSync(file.path, { force: true });
    res.status(409).json({ error: 'Stop the active job before importing a database.' });
    return;
  }
  try {
    const header = Buffer.alloc(16);
    const fd = fs.openSync(file.path, 'r');
    fs.readSync(fd, header, 0, 16, 0);
    fs.closeSync(fd);
    if (!header.toString('utf8').startsWith('SQLite format 3')) {
      res.status(400).json({ error: 'The selected file is not a valid SQLite 3 database.' });
      return;
    }
    const imported = db.importDatabaseFile(file.path);
    res.json({ ok: true, imported, snapshot: buildSnapshot() });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to import database.' });
  } finally {
    fs.rmSync(file.path, { force: true });
  }
});

app.get('/api/database/export', (_req, res) => {
  db.flush();
  if (!fs.existsSync(DB_PATH)) {
    res.status(404).json({ error: 'Database file not found.' });
    return;
  }
  res.download(DB_PATH, 'tele_manager.db');
});

app.post('/api/database/backup', (_req, res) => {
  const backup = db.createSafetyBackup('manual');
  res.json({ ok: true, backup, snapshot: buildSnapshot() });
});

app.post('/api/database/integrity', (_req, res) => {
  if (jobManager.isRunning()) {
    res.status(409).json({ error: 'Stop the active job before running SQLite integrity maintenance.' });
    return;
  }
  const result = db.runIntegrityAndRepair();
  res.json({ ok: true, ok_status: result.ok, detail: result.detail, snapshot: buildSnapshot() });
});

app.get('/api/database/backups/:filename', (req, res) => {
  try {
    const safePath = resolveSafePath(DB_BACKUP_DIR, path.basename(String(req.params.filename || '')));
    if (!fs.existsSync(safePath)) {
      res.status(404).json({ error: 'Backup file not found.' });
      return;
    }
    res.download(safePath);
  } catch {
    res.status(400).json({ error: 'Invalid backup filename.' });
  }
});

app.get('/api/logs', (_req, res) => {
  res.json({ ok: true, lines: readRecentLogs(250) });
});

app.get('/api/logs/download', (_req, res) => {
  if (!fs.existsSync(LOG_PATH)) {
    res.status(404).json({ error: 'No log file generated yet.' });
    return;
  }
  res.download(LOG_PATH, 'backup.log');
});

// Return JSON 404 for unknown /api routes instead of falling through to SPA HTML
app.all('/api/*', (_req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

// Error handler returning clean JSON messages
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const errObj = err as { type?: string; status?: number; statusCode?: number; message?: string };
  if (
    errObj?.type === 'entity.parse.failed' ||
    errObj?.status === 400 ||
    errObj?.statusCode === 400 ||
    err instanceof SyntaxError
  ) {
    res.status(400).json({ error: 'Invalid JSON request payload.' });
    return;
  }
  const msg = err instanceof Error ? err.message : String(err || 'Internal server error');
  appendDiagnosticLog('ERROR', 'api_error', { message: msg });
  res.status(500).json({ error: msg });
});

// ---------------- HTTP + WEBSOCKET + VITE BOOTSTRAP ----------------

async function startServer() {
  ensureWorkspaceDirs();
  cleanupTempDir();
  const sqliteEngine = await initSqliteEngine();
  db.ensureOpen();
  appendDiagnosticLog('INFO', 'server_boot', { sqliteEngine });

  const httpServer = http.createServer(app);
  const wss = new WebSocketServer({
    server: httpServer,
    path: '/ws',
    verifyClient: (info: { origin: string; secure: boolean; req: http.IncomingMessage }) => {
      if (security.loopbackOnly && !isLoopbackHostHeader(info.req.headers.host)) {
        return false;
      }
      const origin = info.origin || info.req.headers.origin;
      const expectedHost = String(info.req.headers.host || '').trim();
      return (
        hasValidAuthHeaders(info.req.headers, security.token) &&
        isSameHostOrigin(typeof origin === 'string' ? origin : undefined, expectedHost)
      );
    },
  });

  wss.on('connection', (ws) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'job_state', job: jobManager.getState() }));
    }
  });

  jobManager.subscribe((jobState) => {
    const payload = JSON.stringify({ type: 'job_state', job: jobState });
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(payload);
      }
    }
  });

  const landingDir = path.resolve(process.cwd(), 'landing');
  if (fs.existsSync(landingDir)) {
    app.use('/landing', express.static(landingDir));
  }

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = process.env.TELEGRAM_STUDIO_DIST_DIR
      ? path.resolve(process.env.TELEGRAM_STUDIO_DIST_DIR)
      : path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const rawPort =
    process.env.MIRRORGRAM_PORT !== undefined
      ? Number(process.env.MIRRORGRAM_PORT)
      : process.env.NODE_ENV === 'production' && process.env.PORT !== undefined
        ? Number(process.env.PORT)
        : 3000;
  const PORT = Number.isFinite(rawPort) && rawPort >= 0 ? rawPort : 3000;
  const HOST = security.host;

  httpServer.listen(PORT, HOST, () => {
    const addr = httpServer.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : PORT;
    const portFilePath = process.env.MIRRORGRAM_PORT_FILE;
    if (portFilePath) {
      try {
        fs.writeFileSync(portFilePath, String(actualPort), 'utf8');
      } catch {
        // best effort port file write
      }
    }
    console.log(`TELEGRAM_STUDIO_READY:${JSON.stringify({ port: actualPort, host: HOST })}`);
    console.log(`MirrorGram running on http://localhost:${actualPort}`);
    if (security.authRequired) {
      console.log('MirrorGram API authentication is enabled (HttpOnly cookie or Bearer token).');
    }
    if (!security.loopbackOnly) {
      console.log('MirrorGram is exposed beyond loopback. Use HTTPS or a trusted VPN/reverse proxy.');
    }
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const wasRunning = jobManager.isRunning();
    if (wasRunning) {
      jobManager.requestStop();
    }
    const finalize = () => {
      cleanupTempDir();
      wss.close();
      httpServer.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1500).unref();
    };
    if (wasRunning) {
      setTimeout(finalize, 1000).unref();
    } else {
      finalize();
    }
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

void startServer();
