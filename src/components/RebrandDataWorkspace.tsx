import { useEffect, useRef, useState } from 'react';
import {
  Upload,
  Plus,
  Trash2,
  Save,
  Eye,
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
      {/* Section 1: Dynamic Rebranding & Video Cover Rules */}
      <section className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#1E2B3A] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold text-[#F1F6FC]">
              Dynamic Rebranding &amp; Video Cover Rules
            </h2>
            <p className="text-xs text-[#728197] mt-0.5">
              Replace @usernames, swap or strip links, append your footer, and apply a custom video
              cover during backups.
            </p>
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {dirty && (
              <span className="text-xs font-medium text-amber-400 whitespace-nowrap">
                Unsaved changes
              </span>
            )}
            <button
              type="button"
              onClick={handleSaveRules}
              disabled={savingRules}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Save className="w-3.5 h-3.5" />
              {savingRules ? 'Saving...' : 'Save Rules'}
            </button>
          </div>
        </div>

        <div className="p-6 space-y-6">
          {/* Master toggle + Thumbnail Policy + Cover Uploader */}
          <div className="grid grid-cols-1 md:grid-cols-[minmax(0,1fr)_240px] gap-6 items-start">
            <div className="min-w-0 space-y-4">
              <label className="flex items-center justify-between gap-4 p-4 bg-[#0B121B] border border-[#1E2B3A] rounded-lg cursor-pointer hover:border-[#293A4D] transition-colors">
                <div className="min-w-0">
                  <div className="text-sm font-medium text-[#F1F6FC]">
                    Enable Dynamic Rebranding Engine
                  </div>
                  <div className="text-xs text-[#728197] mt-0.5">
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
                  className="h-4 w-4 shrink-0 rounded border-[#293A4D] bg-[#0B121B] accent-[#16C6F3]"
                />
              </label>

              <div>
                <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                  Video Thumbnail Policy
                </label>
                <select
                  value={thumbnailMode}
                  onChange={(e) => {
                    setThumbnailMode(Number(e.target.value) as 0 | 1 | 2);
                    setDirty(true);
                  }}
                  className="w-full h-10 px-3 text-sm bg-[#0B121B] text-[#F1F6FC] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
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

              <div className="flex flex-wrap gap-x-6 gap-y-2.5 pt-1">
                <label className="flex items-center gap-2 text-xs text-[#A3B1C2] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={stripLinks}
                    onChange={(e) => {
                      setStripLinks(e.target.checked);
                      setDirty(true);
                    }}
                    className="h-4 w-4 rounded border-[#293A4D] bg-[#0B121B] accent-[#16C6F3]"
                  />
                  <span>Strip all unlisted HTTP / t.me links</span>
                </label>
                <label className="flex items-center gap-2 text-xs text-[#A3B1C2] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={cleanOrphans}
                    onChange={(e) => {
                      setCleanOrphans(e.target.checked);
                      setDirty(true);
                    }}
                    className="h-4 w-4 rounded border-[#293A4D] bg-[#0B121B] accent-[#16C6F3]"
                  />
                  <span>Clean orphan labels (e.g. empty &ldquo;Link:&rdquo; lines)</span>
                </label>
              </div>
            </div>

            {/* Cover Thumbnail Preview & Upload */}
            <div className="p-4 bg-[#0B121B] border border-[#1E2B3A] rounded-lg flex flex-col gap-3 min-w-0">
              <div className="text-xs font-medium text-[#A3B1C2] truncate">
                Video Cover (<span className="font-mono text-[#F1F6FC]">cover.jpg</span>)
              </div>
              <div className="aspect-video w-full rounded-lg border border-[#1E2B3A] bg-[#0E1520] overflow-hidden flex items-center justify-center">
                {snapshot.thumbnail_exists ? (
                  <img
                    src={`/api/rebrand/thumbnail?v=${thumbVer}`}
                    alt="Custom video cover thumbnail"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <span className="text-xs text-[#728197] px-2 text-center">No cover uploaded</span>
                )}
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
                  className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors truncate disabled:opacity-50"
                >
                  <Upload className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate">
                    {uploadingThumb ? 'Uploading...' : 'Upload Cover'}
                  </span>
                </button>
              </div>
            </div>
          </div>

          {/* Username & Link Replacement Tables */}
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 pt-5 border-t border-[#1E2B3A]">
            {/* Username Replacements */}
            <div className="space-y-3 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-[#A3B1C2]">Username Replacements</h3>
                <button
                  type="button"
                  onClick={() => {
                    setUsernameRows((r) => [...r, { from: '', to: '' }]);
                    setDirty(true);
                  }}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[#38BDF8] hover:text-[#67D5FF] whitespace-nowrap shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Rule
                </button>
              </div>
              {usernameRows.length === 0 ? (
                <p className="text-xs text-[#728197]">
                  No username rules yet. Click Add Rule to swap @oldhandle with @newhandle.
                </p>
              ) : (
                <div className="space-y-2">
                  {usernameRows.map((row, idx) => (
                    <div key={idx} className="flex items-center gap-2 min-w-0">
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
                        className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                      />
                      <span className="text-xs text-[#728197] shrink-0">→</span>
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
                        placeholder="@new_handle"
                        className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setUsernameRows((prev) => prev.filter((_, i) => i !== idx));
                          setDirty(true);
                        }}
                        className="p-2 text-[#728197] hover:text-red-400 rounded-lg shrink-0 transition-colors"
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
            <div className="space-y-3 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-[#A3B1C2]">Link Replacements</h3>
                <button
                  type="button"
                  onClick={() => {
                    setLinkRows((r) => [...r, { from: '', to: '' }]);
                    setDirty(true);
                  }}
                  className="inline-flex items-center gap-1 text-xs font-medium text-[#38BDF8] hover:text-[#67D5FF] whitespace-nowrap shrink-0"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add Rule
                </button>
              </div>
              {linkRows.length === 0 ? (
                <p className="text-xs text-[#728197]">
                  No link rules yet. Click Add Rule to replace specific invite or website URLs.
                </p>
              ) : (
                <div className="space-y-2">
                  {linkRows.map((row, idx) => (
                    <div key={idx} className="flex items-center gap-2 min-w-0">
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
                        className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                      />
                      <span className="text-xs text-[#728197] shrink-0">→</span>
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
                        className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          setLinkRows((prev) => prev.filter((_, i) => i !== idx));
                          setDirty(true);
                        }}
                        className="p-2 text-[#728197] hover:text-red-400 rounded-lg shrink-0 transition-colors"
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
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 pt-5 border-t border-[#1E2B3A]">
            <div className="min-w-0">
              <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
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
                className="w-full px-3 py-2 text-xs font-mono bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
              />
            </div>

            <div className="space-y-2.5 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-medium text-[#A3B1C2]">
                  Live Caption Preview Tester
                </label>
                <button
                  type="button"
                  onClick={handlePreview}
                  disabled={previewBusy}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[#5BDCFF] bg-[#16C6F3]/10 hover:bg-[#16C6F3]/20 border border-[#16C6F3]/25 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  <Eye className="w-3.5 h-3.5" />
                  {previewBusy ? 'Testing...' : 'Test Preview'}
                </button>
              </div>
              <textarea
                rows={3}
                value={sampleCaption}
                onChange={(e) => setSampleCaption(e.target.value)}
                className="w-full px-3 py-2 text-xs font-mono bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
              />
              {previewResult && (
                <div className="p-3 bg-[#0B121B] border border-[#1E2B3A] rounded-lg">
                  <div className="flex items-center justify-between text-[11px] text-[#728197] mb-1">
                    <span>Rewritten Output</span>
                    <span className="font-mono tabular-nums">{previewResult.length} / 1024 chars</span>
                  </div>
                  <pre className="text-xs font-mono text-[#DCE7F2] whitespace-pre-wrap break-words">
                    {previewResult.output || '(Empty caption)'}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* Section 2: Database & Diagnostics */}
      <section className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#1E2B3A] flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-[260px] flex-1">
            <h2 className="text-base font-semibold text-[#F1F6FC]">
              Database &amp; Diagnostics (<span className="font-mono text-[#A3B1C2]">tele_manager.db</span>)
            </h2>
            <p className="text-xs text-[#728197] mt-0.5">
              Import databases, export snapshots, or verify SQLite integrity. Account secrets are
              encrypted at rest.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={onTriggerDbImport}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-3.5 h-3.5" />
              Import DB
            </button>
            <a
              href="/api/database/export"
              download="tele_manager.db"
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Download className="w-3.5 h-3.5" />
              Export DB
            </a>
            <button
              type="button"
              onClick={handleCreateBackup}
              disabled={backupBusy}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <HardDrive className="w-3.5 h-3.5" />
              {backupBusy ? 'Snapshotting...' : 'Safety Backup'}
            </button>
            <button
              type="button"
              onClick={handleIntegrity}
              disabled={integrityBusy}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              {integrityBusy ? 'Checking...' : 'Check Integrity'}
            </button>
          </div>
        </div>

        <div className="px-6 py-3 text-[11px] leading-relaxed text-[#8F9FB2] bg-[#111B28]/70 border-b border-[#1E2B3A]">
          Database exports contain encrypted account credentials. To restore sessions on another
          machine, also copy <span className="font-mono text-[#DCE7F2]">.mirrorgram-data-key</span>{' '}
          from the MirrorGram data folder (or set{' '}
          <span className="font-mono text-[#DCE7F2]">MIRRORGRAM_DATA_KEY</span>). Never share the key
          with the database.
        </div>

        {/* DB Metrics Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-[#1E2B3A] border-b border-[#1E2B3A] bg-[#0B121B]/50">
          <div className="px-5 py-3.5">
            <div className="text-xs text-[#728197]">Database Size</div>
            <div className="text-sm font-semibold font-mono tabular-nums text-[#F1F6FC] mt-0.5">
              {formatBytes(snapshot.db_stats.size_bytes)}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-[#728197]">Accounts</div>
            <div className="text-sm font-semibold font-mono tabular-nums text-[#F1F6FC] mt-0.5">
              {snapshot.db_stats.accounts}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-[#728197]">Channels</div>
            <div className="text-sm font-semibold font-mono tabular-nums text-[#F1F6FC] mt-0.5">
              {snapshot.db_stats.channels}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-[#728197]">Transfer Records</div>
            <div className="text-sm font-semibold font-mono tabular-nums text-[#F1F6FC] mt-0.5">
              {snapshot.db_stats.transfer_history.toLocaleString()}
            </div>
          </div>
          <div className="px-5 py-3.5">
            <div className="text-xs text-[#728197]">SQLite Integrity</div>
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
        <div className="px-6 py-4 border-b border-[#1E2B3A]">
          <div className="flex items-center justify-between mb-3 gap-2">
            <h3 className="text-xs font-semibold text-[#A3B1C2]">
              Automatic Safety Backups (last 25 retained)
            </h3>
            <span className="text-xs font-mono tabular-nums text-[#728197] whitespace-nowrap">
              {snapshot.backups.length} snapshot(s)
            </span>
          </div>
          {snapshot.backups.length === 0 ? (
            <p className="text-xs text-[#728197]">
              No safety snapshots yet. Click Safety Backup above to make one now.
            </p>
          ) : (
            <div className="max-h-48 overflow-y-auto divide-y divide-[#182330] border border-[#1E2B3A] bg-[#0B121B] rounded-lg">
              {snapshot.backups.map((b) => (
                <div
                  key={b.filename}
                  className="px-4 py-2.5 flex items-center justify-between gap-4 text-xs hover:bg-[#141F2D]/60 transition-colors"
                >
                  <div className="font-mono text-[#DCE7F2] truncate">{b.filename}</div>
                  <div className="flex items-center gap-4 shrink-0">
                    <span className="font-mono tabular-nums text-[#728197]">
                      {formatBytes(b.size_bytes)}
                    </span>
                    <a
                      href={`/api/database/backups/${encodeURIComponent(b.filename)}`}
                      download={b.filename}
                      className="text-[#38BDF8] hover:text-[#67D5FF] font-medium whitespace-nowrap"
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
              <FileText className="w-4 h-4 text-[#728197]" />
              <span className="text-xs font-semibold text-[#A3B1C2]">
                Diagnostic Log (<span className="font-mono text-[#DCE7F2]">backup.log</span>, secrets
                redacted)
              </span>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleLoadLogs}
                disabled={logsLoading}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${logsLoading ? 'animate-spin' : ''}`} />
                {logsOpen ? 'Refresh Log' : 'View Recent Logs'}
              </button>
              <a
                href="/api/logs/download"
                download="backup.log"
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap"
              >
                <Download className="w-3.5 h-3.5" />
                Download Log
              </a>
            </div>
          </div>

          {logsOpen && (
            <div className="mt-3 p-3 bg-[#0B121B] border border-[#1E2B3A] text-[#A3B1C2] rounded-lg font-mono text-[11px] leading-relaxed max-h-64 overflow-y-auto">
              {logLines.length === 0 ? (
                <div className="text-[#728197]">No log entries recorded yet.</div>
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
