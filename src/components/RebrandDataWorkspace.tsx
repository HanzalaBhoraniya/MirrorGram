import { useEffect, useRef, useState } from 'react';
import {
  Sparkles,
  Upload,
  Plus,
  Trash2,
  Save,
  Eye,
  Database,
  Download,
  ShieldCheck,
  HardDrive,
  FileText,
  RefreshCw,
} from 'lucide-react';
import type { DashboardSnapshot, RebrandRules } from '../types.ts';
import { api, formatBytes } from '../lib/api.ts';

interface RebrandDataWorkspaceProps {
  snapshot: DashboardSnapshot;
  onRefresh: () => Promise<void>;
  onTriggerDbImport: () => void;
  onNotify: (kind: 'success' | 'error' | 'info', msg: string) => void;
}

interface PairRow {
  from: string;
  to: string;
}

function recordToRows(rec: Record<string, string>): PairRow[] {
  const entries = Object.entries(rec || {});
  return entries.map(([from, to]) => ({ from, to }));
}

function rowsToRecord(rows: PairRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) {
    const k = r.from.trim();
    if (k) out[k] = r.to;
  }
  return out;
}

export function RebrandDataWorkspace({
  snapshot,
  onRefresh,
  onTriggerDbImport,
  onNotify,
}: RebrandDataWorkspaceProps) {
  const [enabled, setEnabled] = useState(snapshot.rebrand.enabled);
  const [thumbnailMode, setThumbnailMode] = useState<0 | 1 | 2>(snapshot.rebrand.thumbnail_mode);
  const [stripLinks, setStripLinks] = useState(snapshot.rebrand.strip_all_unlisted_links);
  const [cleanOrphans, setCleanOrphans] = useState(snapshot.rebrand.clean_orphan_labels);
  const [customFooter, setCustomFooter] = useState(snapshot.rebrand.custom_footer);
  const [usernameRows, setUsernameRows] = useState<PairRow[]>(
    recordToRows(snapshot.rebrand.username_replacements)
  );
  const [linkRows, setLinkRows] = useState<PairRow[]>(
    recordToRows(snapshot.rebrand.link_replacements)
  );
  const [savingRules, setSavingRules] = useState(false);

  // Thumbnail upload
  const thumbInputRef = useRef<HTMLInputElement>(null);
  const [thumbVer, setThumbVer] = useState(Date.now());
  const [uploadingThumb, setUploadingThumb] = useState(false);

  // Live caption preview
  const [sampleCaption, setSampleCaption] = useState(
    'Join @oldchannel for more!\nLink: https://t.me/oldinvite\nBackup: https://example.com/promo'
  );
  const [previewResult, setPreviewResult] = useState<{ output: string; length: number } | null>(
    null
  );
  const [previewBusy, setPreviewBusy] = useState(false);

  // Database & logs
  const [backupBusy, setBackupBusy] = useState(false);
  const [integrityBusy, setIntegrityBusy] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [logsLoading, setLogsLoading] = useState(false);

  useEffect(() => {
    setEnabled(snapshot.rebrand.enabled);
    setThumbnailMode(snapshot.rebrand.thumbnail_mode);
    setStripLinks(snapshot.rebrand.strip_all_unlisted_links);
    setCleanOrphans(snapshot.rebrand.clean_orphan_labels);
    setCustomFooter(snapshot.rebrand.custom_footer);
    setUsernameRows(recordToRows(snapshot.rebrand.username_replacements));
    setLinkRows(recordToRows(snapshot.rebrand.link_replacements));
  }, [snapshot.rebrand]);

  const buildCurrentRules = (): RebrandRules => ({
    enabled,
    thumbnail_mode: thumbnailMode,
    thumbnail_path: snapshot.rebrand.thumbnail_path,
    strip_all_unlisted_links: stripLinks,
    username_replacements: rowsToRecord(usernameRows),
    link_replacements: rowsToRecord(linkRows),
    clean_orphan_labels: cleanOrphans,
    custom_footer: customFooter,
  });

  const handleSaveRules = async () => {
    setSavingRules(true);
    try {
      await api.saveRebrand(buildCurrentRules());
      await onRefresh();
      onNotify('success', 'Rebranding rules saved to rebrand_rules.json.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to save rules');
    } finally {
      setSavingRules(false);
    }
  };

  const handlePreview = async () => {
    setPreviewBusy(true);
    try {
      const res = await api.previewRebrand(sampleCaption, buildCurrentRules());
      setPreviewResult({ output: res.output, length: res.length });
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Preview failed');
    } finally {
      setPreviewBusy(false);
    }
  };

  const handleUploadThumb = async (file: File | undefined) => {
    if (!file) return;
    setUploadingThumb(true);
    try {
      await api.uploadThumbnail(file);
      setThumbVer(Date.now());
      await onRefresh();
      onNotify('success', 'Custom video cover thumbnail updated.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Thumbnail upload failed');
    } finally {
      setUploadingThumb(false);
      if (thumbInputRef.current) thumbInputRef.current.value = '';
    }
  };

  const handleCreateBackup = async () => {
    setBackupBusy(true);
    try {
      await api.createDbBackup();
      await onRefresh();
      onNotify('success', 'Safety snapshot saved in db_backups/.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Backup failed');
    } finally {
      setBackupBusy(false);
    }
  };

  const handleIntegrity = async () => {
    setIntegrityBusy(true);
    try {
      const res = await api.runDbIntegrity();
      await onRefresh();
      onNotify(
        res.ok_status === false ? 'error' : 'success',
        `SQLite Integrity Check: ${res.detail}`
      );
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Integrity check failed');
    } finally {
      setIntegrityBusy(false);
    }
  };

  const handleLoadLogs = async () => {
    setLogsLoading(true);
    try {
      const res = await api.getLogs();
      setLogLines(res.lines);
      setLogsOpen(true);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to load logs');
    } finally {
      setLogsLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Section 1: Dynamic Rebranding & Video Thumbnail Engine (Option 18) */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Sparkles className="w-4 h-4 text-sky-600 shrink-0" />
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Dynamic Rebranding & Video Cover Rules
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Automatically replace @usernames, swap or strip links, append your footer, and apply
                a custom video cover during backups.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleSaveRules}
            disabled={savingRules}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <Save className="w-3.5 h-3.5" />
            {savingRules ? 'Saving...' : 'Save Rules'}
          </button>
        </div>

        <div className="p-6 space-y-6">
          {/* Master toggle + Thumbnail Policy + Cover Uploader */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 space-y-4">
              <label className="flex items-center justify-between p-4 bg-slate-50 border border-slate-200 rounded-lg cursor-pointer">
                <div>
                  <div className="text-sm font-medium text-slate-900">
                    Enable Dynamic Rebranding Engine
                  </div>
                  <div className="text-xs text-slate-500 mt-0.5">
                    Applies caption rewriting and thumbnail policy to every backup run.
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled(e.target.checked)}
                  className="h-5 w-5 rounded border-slate-300 text-sky-600 focus:ring-sky-500"
                />
              </label>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1.5">
                  Video Thumbnail Policy
                </label>
                <select
                  value={thumbnailMode}
                  onChange={(e) => setThumbnailMode(Number(e.target.value) as 0 | 1 | 2)}
                  className="w-full px-3 py-2 text-sm bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-500/30"
                >
                  <option value={0}>0 · Off — Keep original video thumbnails</option>
                  <option value={1}>
                    1 · Hybrid — Apply cover.jpg only to relayed/protected videos
                  </option>
                  <option value={2}>
                    2 · Full Rebrand — Relay all videos to inject cover.jpg thumbnail
                  </option>
                </select>
              </div>

              <div className="flex flex-wrap gap-6 pt-1">
                <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={stripLinks}
                    onChange={(e) => setStripLinks(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-sky-600"
                  />
                  <span>Strip all unlisted HTTP / t.me links</span>
                </label>
                <label className="flex items-center gap-2 text-xs text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={cleanOrphans}
                    onChange={(e) => setCleanOrphans(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-sky-600"
                  />
                  <span>Clean orphan labels (e.g. empty &ldquo;Link:&rdquo; lines)</span>
                </label>
              </div>
            </div>

            {/* Cover Thumbnail Preview & Upload */}
            <div className="p-4 bg-slate-50 border border-slate-200 rounded-lg flex flex-col justify-between gap-3">
              <div>
                <div className="text-xs font-medium text-slate-700 mb-2">
                  Custom Video Cover (<span className="font-mono">cover.jpg</span>)
                </div>
                <div className="aspect-video w-full rounded-lg border border-slate-200 bg-white overflow-hidden flex items-center justify-center">
                  {snapshot.thumbnail_exists ? (
                    <img
                      src={`/api/rebrand/thumbnail?v=${thumbVer}`}
                      alt="Custom video cover thumbnail"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <span className="text-xs text-slate-400">No cover.jpg uploaded</span>
                  )}
                </div>
              </div>
              <div>
                <input
                  ref={thumbInputRef}
                  type="file"
                  accept="image/jpeg,image/png"
                  onChange={(e) => handleUploadThumb(e.target.files?.[0])}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => thumbInputRef.current?.click()}
                  disabled={uploadingThumb}
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white hover:bg-slate-100 border border-slate-300 rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5" />
                  {uploadingThumb ? 'Uploading...' : 'Upload Cover Image (JPG/PNG)'}
                </button>
              </div>
            </div>
          </div>

          {/* Username & Link Replacement Tables */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 pt-4 border-t border-slate-200">
            {/* Username Replacements */}
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                  Username Replacements
                </h3>
                <button
                  type="button"
                  onClick={() => setUsernameRows((r) => [...r, { from: '', to: '' }])}
                  className="inline-flex items-center gap-1 text-xs font-medium text-sky-700 hover:text-sky-800 whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Rule
                </button>
              </div>
              {usernameRows.length === 0 ? (
                <p className="text-xs text-slate-500">
                  No username rules yet. Click Add Rule to swap @oldhandle with @newhandle.
                </p>
              ) : (
                <div className="space-y-2">
                  {usernameRows.map((row, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <input
                        type="text"
                        value={row.from}
                        onChange={(e) =>
                          setUsernameRows((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, from: e.target.value } : item
                            )
                          )
                        }
                        placeholder="@old_handle"
                        className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                      />
                      <span className="text-xs text-slate-400">→</span>
                      <input
                        type="text"
                        value={row.to}
                        onChange={(e) =>
                          setUsernameRows((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, to: e.target.value } : item
                            )
                          )
                        }
                        placeholder="@new_handle (or blank to remove)"
                        className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setUsernameRows((prev) => prev.filter((_, i) => i !== idx))
                        }
                        className="p-1.5 text-slate-400 hover:text-red-600 rounded-lg shrink-0"
                        aria-label="Remove username rule"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Link Replacements */}
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                  Link Replacements
                </h3>
                <button
                  type="button"
                  onClick={() => setLinkRows((r) => [...r, { from: '', to: '' }])}
                  className="inline-flex items-center gap-1 text-xs font-medium text-sky-700 hover:text-sky-800 whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Rule
                </button>
              </div>
              {linkRows.length === 0 ? (
                <p className="text-xs text-slate-500">
                  No link rules yet. Click Add Rule to replace specific invite or website URLs.
                </p>
              ) : (
                <div className="space-y-2">
                  {linkRows.map((row, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <input
                        type="text"
                        value={row.from}
                        onChange={(e) =>
                          setLinkRows((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, from: e.target.value } : item
                            )
                          )
                        }
                        placeholder="https://t.me/old"
                        className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                      />
                      <span className="text-xs text-slate-400">→</span>
                      <input
                        type="text"
                        value={row.to}
                        onChange={(e) =>
                          setLinkRows((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, to: e.target.value } : item
                            )
                          )
                        }
                        placeholder="https://t.me/new"
                        className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-white border border-slate-300 rounded-lg"
                      />
                      <button
                        type="button"
                        onClick={() => setLinkRows((prev) => prev.filter((_, i) => i !== idx))}
                        className="p-1.5 text-slate-400 hover:text-red-600 rounded-lg shrink-0"
                        aria-label="Remove link rule"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* Custom Footer + Live Preview */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 pt-4 border-t border-slate-200">
            <div>
              <label className="block text-xs font-medium text-slate-700 mb-1.5">
                Custom Footer Appended to Rewritten Captions
              </label>
              <textarea
                rows={4}
                value={customFooter}
                onChange={(e) => setCustomFooter(e.target.value)}
                placeholder="Archived by @MyBackupChannel"
                className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-sky-500/30"
              />
            </div>

            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-slate-700">
                  Live Caption Preview Tester
                </label>
                <button
                  type="button"
                  onClick={handlePreview}
                  disabled={previewBusy}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-sky-700 bg-sky-50 hover:bg-sky-100 border border-sky-200 rounded-lg whitespace-nowrap"
                >
                  <Eye className="w-3.5 h-3.5" />
                  {previewBusy ? 'Testing...' : 'Test Preview'}
                </button>
              </div>
              <textarea
                rows={3}
                value={sampleCaption}
                onChange={(e) => setSampleCaption(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono bg-white border border-slate-300 rounded-lg"
              />
              {previewResult && (
                <div className="p-3 bg-slate-50 border border-slate-200 rounded-lg">
                  <div className="flex items-center justify-between text-[11px] text-slate-500 mb-1">
                    <span>Rewritten Output</span>
                    <span className="font-mono tabular-nums">{previewResult.length} / 1024 chars</span>
                  </div>
                  <pre className="text-xs font-mono text-slate-800 whitespace-pre-wrap break-words">
                    {previewResult.output || '(Empty caption)'}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Section 2: Database & Diagnostics (Option 11) */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Database className="w-4 h-4 text-sky-600 shrink-0" />
            <div>
              <h2 className="text-base font-semibold text-slate-900">
                Database & Diagnostics (<span className="font-mono">tele_manager.db</span>)
              </h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Fully compatible with your existing Python script database. Import, export, snapshot,
                or verify SQLite integrity at any time.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onTriggerDbImport}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-sky-600 hover:bg-sky-700 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-3.5 h-3.5" />
              Import tele_manager.db
            </button>
            <a
              href="/api/database/export"
              download="tele_manager.db"
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Export DB
            </a>
            <button
              type="button"
              onClick={handleCreateBackup}
              disabled={backupBusy}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <HardDrive className="w-3.5 h-3.5" />
              {backupBusy ? 'Snapshotting...' : 'Create Safety Backup'}
            </button>
            <button
              type="button"
              onClick={handleIntegrity}
              disabled={integrityBusy}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              {integrityBusy ? 'Checking...' : 'Check Integrity & Repair'}
            </button>
          </div>
        </div>

        {/* DB Metrics Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 border-b border-slate-200 bg-slate-50/50">
          <div className="px-5 py-3.5">
            <div className="text-xs text-slate-500">Database Size</div>
            <div className="text-sm font-semibold font-mono tabular-nums text-slate-900 mt-0.5">
              {formatBytes(snapshot.db_stats.size_bytes)}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-slate-500">Accounts</div>
            <div className="text-sm font-semibold font-mono tabular-nums text-slate-900 mt-0.5">
              {snapshot.db_stats.accounts}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-slate-500">Channels</div>
            <div className="text-sm font-semibold font-mono tabular-nums text-slate-900 mt-0.5">
              {snapshot.db_stats.channels}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-slate-500">Transfer Records</div>
            <div className="text-sm font-semibold font-mono tabular-nums text-slate-900 mt-0.5">
              {snapshot.db_stats.transfer_history.toLocaleString()}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-slate-500">SQLite Integrity</div>
            <div
              className={`text-sm font-semibold mt-0.5 ${
                snapshot.db_stats.integrity === 'ok' ? 'text-emerald-700' : 'text-amber-700'
              }`}
            >
              {snapshot.db_stats.integrity === 'ok' ? 'Healthy' : snapshot.db_stats.integrity}
            </div>
          </div>
        </div>

        {/* Safety Backups List */}
        <div className="px-6 py-4 border-b border-slate-200">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-600">
              Automatic Safety Backups (last 25 retained)
            </h3>
            <span className="text-xs font-mono tabular-nums text-slate-500">
              {snapshot.backups.length} snapshot(s)
            </span>
          </div>
          {snapshot.backups.length === 0 ? (
            <p className="text-xs text-slate-500">
              No safety snapshots yet. Click Create Safety Backup above to make one now.
            </p>
          ) : (
            <div className="max-h-48 overflow-y-auto divide-y divide-slate-100 border border-slate-200 rounded-lg">
              {snapshot.backups.map((b) => (
                <div
                  key={b.filename}
                  className="px-4 py-2.5 flex items-center justify-between gap-4 text-xs hover:bg-slate-50"
                >
                  <div className="font-mono text-slate-800 truncate">{b.filename}</div>
                  <div className="flex items-center gap-4 shrink-0">
                    <span className="font-mono tabular-nums text-slate-500">
                      {formatBytes(b.size_bytes)}
                    </span>
                    <a
                      href={`/api/database/backups/${encodeURIComponent(b.filename)}`}
                      download={b.filename}
                      className="text-sky-700 hover:text-sky-800 font-medium whitespace-nowrap"
                    >
                      Download
                    </a>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Redacted Diagnostic Log Viewer */}
        <div className="px-6 py-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <FileText className="w-4 h-4 text-slate-500" />
              <span className="text-xs font-semibold uppercase tracking-wide text-slate-600">
                Diagnostic Log (<span className="font-mono lowercase">backup.log</span>, secrets
                redacted)
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleLoadLogs}
                disabled={logsLoading}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${logsLoading ? 'animate-spin' : ''}`} />
                {logsOpen ? 'Refresh Log' : 'View Recent Logs'}
              </button>
              <a
                href="/api/logs/download"
                download="backup.log"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white hover:bg-slate-50 border border-slate-300 rounded-lg whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                Download Log
              </a>
            </div>
          </div>

          {logsOpen && (
            <div className="mt-3 p-3 bg-slate-950 text-slate-200 rounded-lg font-mono text-[11px] leading-relaxed max-h-64 overflow-y-auto">
              {logLines.length === 0 ? (
                <div className="text-slate-400">No log entries recorded yet.</div>
              ) : (
                logLines.map((line, i) => (
                  <div key={i} className="whitespace-pre-wrap break-all">
                    {line}
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
