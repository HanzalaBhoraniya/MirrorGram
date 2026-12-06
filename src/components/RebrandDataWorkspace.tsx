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

async function convertImageToTelegramJpeg(file: File): Promise<File> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode the selected image file.'));
      el.src = objectUrl;
    });

    const maxSide = 320;
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const width = Math.max(1, Math.round((img.naturalWidth || maxSide) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || maxSide) * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Browser canvas is unavailable for image conversion.');

    // Fill white background so transparent PNGs convert cleanly to JPEG
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);

    const qualities = [0.88, 0.78, 0.65];
    let jpegBlob: Blob | null = null;
    for (const q of qualities) {
      const blob = await new Promise<Blob | null>((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/jpeg', q)
      );
      if (blob) {
        jpegBlob = blob;
        if (blob.size <= 190 * 1024) break;
      }
    }

    if (!jpegBlob) {
      throw new Error('Failed to encode cover image as JPEG.');
    }
    return new File([jpegBlob], 'cover.jpg', { type: 'image/jpeg' });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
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
  const [dirty, setDirty] = useState(false);
  const lastSyncedRef = useRef(JSON.stringify(snapshot.rebrand));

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
    const serialized = JSON.stringify(snapshot.rebrand);
    if (!dirty && serialized !== lastSyncedRef.current) {
      lastSyncedRef.current = serialized;
      setEnabled(snapshot.rebrand.enabled);
      setThumbnailMode(snapshot.rebrand.thumbnail_mode);
      setStripLinks(snapshot.rebrand.strip_all_unlisted_links);
      setCleanOrphans(snapshot.rebrand.clean_orphan_labels);
      setCustomFooter(snapshot.rebrand.custom_footer);
      setUsernameRows(recordToRows(snapshot.rebrand.username_replacements));
      setLinkRows(recordToRows(snapshot.rebrand.link_replacements));
    }
  }, [snapshot.rebrand, dirty]);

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
      const saved = await api.saveRebrand(buildCurrentRules());
      lastSyncedRef.current = JSON.stringify(saved.rules);
      setDirty(false);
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
      const jpegFile = await convertImageToTelegramJpeg(file);
      await api.uploadThumbnail(jpegFile);
      setThumbVer(Date.now());
      await onRefresh();
      onNotify('success', 'Custom video cover converted to Telegram JPEG and updated.');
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
      <section className="bg-[#17212B] border border-[#232E3C] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#232E3C] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Sparkles className="w-4 h-4 text-[#6AB2F2] shrink-0" />
            <div>
              <h2 className="text-base font-semibold text-[#F5F5F5]">
                Dynamic Rebranding & Video Cover Rules
              </h2>
              <p className="text-xs text-[#7F91A4] mt-0.5">
                Automatically replace @usernames, swap or strip links, append your footer, and apply
                a custom video cover during backups.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-3">
            {dirty && (
              <span className="text-xs font-medium text-amber-400 whitespace-nowrap">
                Unsaved changes
              </span>
            )}
            <button
              type="button"
              onClick={handleSaveRules}
              disabled={savingRules}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-[#3390EC] hover:bg-[#2A7ED0] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              {savingRules ? 'Saving...' : 'Save Rules'}
            </button>
          </div>
        </div>

        <div className="p-6 space-y-6">
          {/* Master toggle + Thumbnail Policy + Cover Uploader */}
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
            <div className="lg:col-span-2 space-y-4">
              <label className="flex items-center justify-between p-4 bg-[#0E1621] border border-[#232E3C] rounded-lg cursor-pointer hover:border-[#2B3948] transition-colors">
                <div>
                  <div className="text-sm font-medium text-[#F5F5F5]">
                    Enable Dynamic Rebranding Engine
                  </div>
                  <div className="text-xs text-[#7F91A4] mt-0.5">
                    Applies caption rewriting and thumbnail policy to every backup run.
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => {
                    setEnabled(e.target.checked);
                    setDirty(true);
                  }}
                  className="h-5 w-5 rounded border-[#2B3948] bg-[#0E1621] accent-[#3390EC]"
                />
              </label>

              <div>
                <label className="block text-xs font-medium text-[#A8B7C5] mb-1.5">
                  Video Thumbnail Policy
                </label>
                <select
                  value={thumbnailMode}
                  onChange={(e) => {
                    setThumbnailMode(Number(e.target.value) as 0 | 1 | 2);
                    setDirty(true);
                  }}
                  className="w-full px-3 py-2 text-sm bg-[#0E1621] text-[#F5F5F5] border border-[#2B3948] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#3390EC]/30 focus:border-[#3390EC]"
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
                <label className="flex items-center gap-2 text-xs text-[#A8B7C5] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={stripLinks}
                    onChange={(e) => {
                      setStripLinks(e.target.checked);
                      setDirty(true);
                    }}
                    className="h-4 w-4 rounded border-[#2B3948] bg-[#0E1621] accent-[#3390EC]"
                  />
                  <span>Strip all unlisted HTTP / t.me links</span>
                </label>
                <label className="flex items-center gap-2 text-xs text-[#A8B7C5] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={cleanOrphans}
                    onChange={(e) => {
                      setCleanOrphans(e.target.checked);
                      setDirty(true);
                    }}
                    className="h-4 w-4 rounded border-[#2B3948] bg-[#0E1621] accent-[#3390EC]"
                  />
                  <span>Clean orphan labels (e.g. empty &ldquo;Link:&rdquo; lines)</span>
                </label>
              </div>
            </div>

            {/* Cover Thumbnail Preview & Upload */}
            <div className="p-4 bg-[#0E1621] border border-[#232E3C] rounded-lg flex flex-col justify-between gap-3">
              <div>
                <div className="text-xs font-medium text-[#A8B7C5] mb-2">
                  Custom Video Cover (<span className="font-mono text-[#F5F5F5]">cover.jpg</span>)
                </div>
                <div className="aspect-video w-full rounded-lg border border-[#232E3C] bg-[#17212B] overflow-hidden flex items-center justify-center">
                  {snapshot.thumbnail_exists ? (
                    <img
                      src={`/api/rebrand/thumbnail?v=${thumbVer}`}
                      alt="Custom video cover thumbnail"
                      className="w-full h-full object-cover"
                    />
                  ) : (
                    <span className="text-xs text-[#7F91A4]">No cover.jpg uploaded</span>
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
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-[#E2EBF3] bg-[#202B36] hover:bg-[#283544] border border-[#2B3948] rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5" />
                  {uploadingThumb ? 'Uploading...' : 'Upload Cover Image (JPG/PNG)'}
                </button>
              </div>
            </div>
          </div>

          {/* Username & Link Replacement Tables */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 pt-4 border-t border-[#232E3C]">
            {/* Username Replacements */}
            <div className="space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-[#8E9FAD]">
                  Username Replacements
                </h3>
                <button
                  type="button"
                  onClick={() => {
                    setUsernameRows((r) => [...r, { from: '', to: '' }]);
                    setDirty(true);
                  }}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[#6AB2F2] hover:text-[#8BC4F7] whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Rule
                </button>
              </div>
              {usernameRows.length === 0 ? (
                <p className="text-xs text-[#7F91A4]">
                  No username rules yet. Click Add Rule to swap @oldhandle with @newhandle.
                </p>
              ) : (
                <div className="space-y-2">
                  {usernameRows.map((row, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <input
                        type="text"
                        value={row.from}
                        onChange={(e) => {
                          setUsernameRows((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, from: e.target.value } : item
                            )
                          );
                          setDirty(true);
                        }}
                        placeholder="@old_handle"
                        className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-[#0E1621] text-[#F5F5F5] placeholder:text-[#5B6E82] border border-[#2B3948] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#3390EC]/30 focus:border-[#3390EC]"
                      />
                      <span className="text-xs text-[#7F91A4]">→</span>
                      <input
                        type="text"
                        value={row.to}
                        onChange={(e) => {
                          setUsernameRows((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, to: e.target.value } : item
                            )
                          );
                          setDirty(true);
                        }}
                        placeholder="@new_handle (or blank to remove)"
                        className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-[#0E1621] text-[#F5F5F5] placeholder:text-[#5B6E82] border border-[#2B3948] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#3390EC]/30 focus:border-[#3390EC]"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setUsernameRows((prev) => prev.filter((_, i) => i !== idx));
                          setDirty(true);
                        }}
                        className="p-1.5 text-[#7F91A4] hover:text-red-400 rounded-lg shrink-0 transition-colors"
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
                <h3 className="text-xs font-semibold uppercase tracking-wide text-[#8E9FAD]">
                  Link Replacements
                </h3>
                <button
                  type="button"
                  onClick={() => {
                    setLinkRows((r) => [...r, { from: '', to: '' }]);
                    setDirty(true);
                  }}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[#6AB2F2] hover:text-[#8BC4F7] whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Rule
                </button>
              </div>
              {linkRows.length === 0 ? (
                <p className="text-xs text-[#7F91A4]">
                  No link rules yet. Click Add Rule to replace specific invite or website URLs.
                </p>
              ) : (
                <div className="space-y-2">
                  {linkRows.map((row, idx) => (
                    <div key={idx} className="flex items-center gap-2">
                      <input
                        type="text"
                        value={row.from}
                        onChange={(e) => {
                          setLinkRows((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, from: e.target.value } : item
                            )
                          );
                          setDirty(true);
                        }}
                        placeholder="https://t.me/old"
                        className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-[#0E1621] text-[#F5F5F5] placeholder:text-[#5B6E82] border border-[#2B3948] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#3390EC]/30 focus:border-[#3390EC]"
                      />
                      <span className="text-xs text-[#7F91A4]">→</span>
                      <input
                        type="text"
                        value={row.to}
                        onChange={(e) => {
                          setLinkRows((prev) =>
                            prev.map((item, i) =>
                              i === idx ? { ...item, to: e.target.value } : item
                            )
                          );
                          setDirty(true);
                        }}
                        placeholder="https://t.me/new"
                        className="flex-1 min-w-0 px-2.5 py-1.5 text-xs font-mono bg-[#0E1621] text-[#F5F5F5] placeholder:text-[#5B6E82] border border-[#2B3948] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#3390EC]/30 focus:border-[#3390EC]"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setLinkRows((prev) => prev.filter((_, i) => i !== idx));
                          setDirty(true);
                        }}
                        className="p-1.5 text-[#7F91A4] hover:text-red-400 rounded-lg shrink-0 transition-colors"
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
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 pt-4 border-t border-[#232E3C]">
            <div>
              <label className="block text-xs font-medium text-[#A8B7C5] mb-1.5">
                Custom Footer Appended to Rewritten Captions
              </label>
              <textarea
                rows={4}
                value={customFooter}
                onChange={(e) => {
                  setCustomFooter(e.target.value);
                  setDirty(true);
                }}
                placeholder="Archived by @MyBackupChannel"
                className="w-full px-3 py-2 text-xs font-mono bg-[#0E1621] text-[#F5F5F5] placeholder:text-[#5B6E82] border border-[#2B3948] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#3390EC]/30 focus:border-[#3390EC]"
              />
            </div>

            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-[#A8B7C5]">
                  Live Caption Preview Tester
                </label>
                <button
                  type="button"
                  onClick={handlePreview}
                  disabled={previewBusy}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[#6AB2F2] bg-[#2B5278]/35 hover:bg-[#2B5278]/55 border border-[#3390EC]/30 rounded-lg transition-colors whitespace-nowrap"
                >
                  <Eye className="w-3.5 h-3.5" />
                  {previewBusy ? 'Testing...' : 'Test Preview'}
                </button>
              </div>
              <textarea
                rows={3}
                value={sampleCaption}
                onChange={(e) => setSampleCaption(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono bg-[#0E1621] text-[#F5F5F5] placeholder:text-[#5B6E82] border border-[#2B3948] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#3390EC]/30 focus:border-[#3390EC]"
              />
              {previewResult && (
                <div className="p-3 bg-[#0E1621] border border-[#232E3C] rounded-lg">
                  <div className="flex items-center justify-between text-[11px] text-[#7F91A4] mb-1">
                    <span>Rewritten Output</span>
                    <span className="font-mono tabular-nums">{previewResult.length} / 1024 chars</span>
                  </div>
                  <pre className="text-xs font-mono text-[#E2EBF3] whitespace-pre-wrap break-words">
                    {previewResult.output || '(Empty caption)'}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Section 2: Database & Diagnostics (Option 11) */}
      <section className="bg-[#17212B] border border-[#232E3C] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#232E3C] flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Database className="w-4 h-4 text-[#6AB2F2] shrink-0" />
            <div>
              <h2 className="text-base font-semibold text-[#F5F5F5]">
                Database & Diagnostics (<span className="font-mono text-[#A8B7C5]">tele_manager.db</span>)
              </h2>
              <p className="text-xs text-[#7F91A4] mt-0.5">
                Import legacy Python databases, export snapshots, or verify SQLite integrity.
                Account secrets are encrypted at rest.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onTriggerDbImport}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-[#3390EC] hover:bg-[#2A7ED0] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-3.5 h-3.5" />
              Import tele_manager.db
            </button>
            <a
              href="/api/database/export"
              download="tele_manager.db"
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#E2EBF3] bg-[#202B36] hover:bg-[#283544] border border-[#2B3948] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Export DB
            </a>
            <button
              type="button"
              onClick={handleCreateBackup}
              disabled={backupBusy}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#E2EBF3] bg-[#202B36] hover:bg-[#283544] border border-[#2B3948] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <HardDrive className="w-3.5 h-3.5" />
              {backupBusy ? 'Snapshotting...' : 'Create Safety Backup'}
            </button>
            <button
              type="button"
              onClick={handleIntegrity}
              disabled={integrityBusy}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#E2EBF3] bg-[#202B36] hover:bg-[#283544] border border-[#2B3948] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              {integrityBusy ? 'Checking...' : 'Check Integrity & Repair'}
            </button>
          </div>
        </div>

        <div className="px-6 py-3 text-[11px] leading-relaxed text-[#8FA3B8] bg-[#2B5278]/15 border-b border-[#3390EC]/15">
          Database exports contain encrypted account credentials. To restore sessions on another
          machine, also copy <span className="font-mono text-[#B8CCE0]">.mirrorgram-data-key</span>{' '}
          from the MirrorGram data folder (or configure{' '}
          <span className="font-mono text-[#B8CCE0]">MIRRORGRAM_DATA_KEY</span>). Never share the key
          with the database.
        </div>

        {/* DB Metrics Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-[#232E3C] border-b border-[#232E3C] bg-[#1E2A36]/50">
          <div className="px-5 py-3.5">
            <div className="text-xs text-[#7F91A4]">Database Size</div>
            <div className="text-sm font-semibold font-mono tabular-nums text-[#F5F5F5] mt-0.5">
              {formatBytes(snapshot.db_stats.size_bytes)}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-[#7F91A4]">Accounts</div>
            <div className="text-sm font-semibold font-mono tabular-nums text-[#F5F5F5] mt-0.5">
              {snapshot.db_stats.accounts}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-[#7F91A4]">Channels</div>
            <div className="text-sm font-semibold font-mono tabular-nums text-[#F5F5F5] mt-0.5">
              {snapshot.db_stats.channels}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-[#7F91A4]">Transfer Records</div>
            <div className="text-sm font-semibold font-mono tabular-nums text-[#F5F5F5] mt-0.5">
              {snapshot.db_stats.transfer_history.toLocaleString()}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-[#7F91A4]">SQLite Integrity</div>
            <div
              className={`text-sm font-semibold mt-0.5 ${
                snapshot.db_stats.integrity === 'ok' ? 'text-emerald-400' : 'text-amber-400'
              }`}
            >
              {snapshot.db_stats.integrity === 'ok' ? 'Healthy' : snapshot.db_stats.integrity}
            </div>
          </div>
        </div>

        {/* Safety Backups List */}
        <div className="px-6 py-4 border-b border-[#232E3C]">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-[#8E9FAD]">
              Automatic Safety Backups (last 25 retained)
            </h3>
            <span className="text-xs font-mono tabular-nums text-[#7F91A4]">
              {snapshot.backups.length} snapshot(s)
            </span>
          </div>
          {snapshot.backups.length === 0 ? (
            <p className="text-xs text-[#7F91A4]">
              No safety snapshots yet. Click Create Safety Backup above to make one now.
            </p>
          ) : (
            <div className="max-h-48 overflow-y-auto divide-y divide-[#1E2A36] border border-[#232E3C] bg-[#0E1621] rounded-lg">
              {snapshot.backups.map((b) => (
                <div
                  key={b.filename}
                  className="px-4 py-2.5 flex items-center justify-between gap-4 text-xs hover:bg-[#1E2A36]/60 transition-colors"
                >
                  <div className="font-mono text-[#E2EBF3] truncate">{b.filename}</div>
                  <div className="flex items-center gap-4 shrink-0">
                    <span className="font-mono tabular-nums text-[#7F91A4]">
                      {formatBytes(b.size_bytes)}
                    </span>
                    <a
                      href={`/api/database/backups/${encodeURIComponent(b.filename)}`}
                      download={b.filename}
                      className="text-[#6AB2F2] hover:text-[#8BC4F7] font-medium whitespace-nowrap"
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
              <FileText className="w-4 h-4 text-[#7F91A4]" />
              <span className="text-xs font-semibold uppercase tracking-wide text-[#8E9FAD]">
                Diagnostic Log (<span className="font-mono lowercase text-[#A8B7C5]">backup.log</span>, secrets
                redacted)
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleLoadLogs}
                disabled={logsLoading}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#E2EBF3] bg-[#202B36] hover:bg-[#283544] border border-[#2B3948] rounded-lg transition-colors whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${logsLoading ? 'animate-spin' : ''}`} />
                {logsOpen ? 'Refresh Log' : 'View Recent Logs'}
              </button>
              <a
                href="/api/logs/download"
                download="backup.log"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#E2EBF3] bg-[#202B36] hover:bg-[#283544] border border-[#2B3948] rounded-lg transition-colors whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                Download Log
              </a>
            </div>
          </div>

          {logsOpen && (
            <div className="mt-3 p-3 bg-[#0E1621] border border-[#232E3C] text-[#A8B7C5] rounded-lg font-mono text-[11px] leading-relaxed max-h-64 overflow-y-auto">
              {logLines.length === 0 ? (
                <div className="text-[#7F91A4]">No log entries recorded yet.</div>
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
