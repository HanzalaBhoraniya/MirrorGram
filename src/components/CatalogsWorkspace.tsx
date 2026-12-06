import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Images, FileText, Download, Trash2, Play } from 'lucide-react';
import type { DashboardSnapshot } from '../types.ts';
import { api, formatBytes } from '../lib/api.ts';

interface CatalogsWorkspaceProps {
  snapshot: DashboardSnapshot;
  onRefresh: () => Promise<void>;
  onNotify: (kind: 'success' | 'error' | 'info', msg: string) => void;
}

export function CatalogsWorkspace({
  snapshot,
  onRefresh,
  onNotify,
}: CatalogsWorkspaceProps) {
  const selectableChannels = useMemo(() => {
    const map = new Map<
      string,
      { channel_id: string; title: string; roles: Array<'source' | 'destination'> }
    >();
    for (const c of snapshot.channels) {
      if (c.is_list) continue;
      const existing = map.get(c.channel_id);
      if (!existing) {
        map.set(c.channel_id, {
          channel_id: c.channel_id,
          title: c.title,
          roles: [c.channel_type],
        });
      } else if (!existing.roles.includes(c.channel_type)) {
        existing.roles.push(c.channel_type);
      }
    }
    return Array.from(map.values());
  }, [snapshot.channels]);

  const jobBusy = snapshot.job.status === 'running' || snapshot.job.status === 'stopping';
  const noAccounts = snapshot.accounts.length === 0;

  const listModeTouchedRef = useRef(false);
  const pdfModeTouchedRef = useRef(false);

  // Image List Channel Builder (Option 14)
  const [listMode, setListMode] = useState<'saved' | 'outside'>(
    selectableChannels.length > 0 ? 'saved' : 'outside'
  );
  const [listSavedId, setListSavedId] = useState(selectableChannels[0]?.channel_id || '');
  const [listOutside, setListOutside] = useState('');
  const [strictPhotosOnly, setStrictPhotosOnly] = useState(true);
  const [resetProgress, setResetProgress] = useState(false);
  const [listBusy, setListBusy] = useState(false);

  // Visual PDF Catalog Generator (Option 15)
  const [pdfMode, setPdfMode] = useState<'saved' | 'outside'>(
    selectableChannels.length > 0 ? 'saved' : 'outside'
  );
  const [pdfSavedId, setPdfSavedId] = useState(selectableChannels[0]?.channel_id || '');
  const [pdfOutside, setPdfOutside] = useState('');
  const [pdfStyle, setPdfStyle] = useState<'photobook' | 'catalog'>('catalog');
  const [pdfBusy, setPdfBusy] = useState(false);

  const [confirmDeletePdf, setConfirmDeletePdf] = useState<string | null>(null);

  useEffect(() => {
    if (selectableChannels.length === 0) {
      if (listSavedId) setListSavedId('');
      if (pdfSavedId) setPdfSavedId('');
      if (listMode === 'saved') setListMode('outside');
      if (pdfMode === 'saved') setPdfMode('outside');
      return;
    }

    const firstId = selectableChannels[0].channel_id;
    const listStillValid = selectableChannels.some((c) => c.channel_id === listSavedId);
    if (!listStillValid) {
      setListSavedId(firstId);
    }
    if (!listModeTouchedRef.current && listMode === 'outside') {
      setListMode('saved');
    }

    const pdfStillValid = selectableChannels.some((c) => c.channel_id === pdfSavedId);
    if (!pdfStillValid) {
      setPdfSavedId(firstId);
    }
    if (!pdfModeTouchedRef.current && pdfMode === 'outside') {
      setPdfMode('saved');
    }
  }, [selectableChannels, listSavedId, pdfSavedId, listMode, pdfMode]);

  const handleStartListChannel = async (e: FormEvent) => {
    e.preventDefault();
    const target = listMode === 'saved' ? listSavedId : listOutside.trim();
    if (!target) {
      onNotify('error', 'Choose a channel or enter a channel link/ID first.');
      return;
    }
    setListBusy(true);
    try {
      await api.startListChannelBuild({
        target,
        strict_photos_only: strictPhotosOnly,
        reset_progress: resetProgress,
      });
      onNotify('success', 'Image List Channel build started.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Could not start List Channel build');
    } finally {
      setListBusy(false);
    }
  };

  const handleStartPdf = async (e: FormEvent) => {
    e.preventDefault();
    const target = pdfMode === 'saved' ? pdfSavedId : pdfOutside.trim();
    if (!target) {
      onNotify('error', 'Choose a channel or enter a channel link/ID first.');
      return;
    }
    setPdfBusy(true);
    try {
      await api.startPdfCatalog({ target, style: pdfStyle });
      onNotify('success', 'PDF Catalog generation started.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Could not start PDF generation');
    } finally {
      setPdfBusy(false);
    }
  };

  const handleDeletePdf = async (filename: string) => {
    try {
      await api.deletePdf(filename);
      setConfirmDeletePdf(null);
      await onRefresh();
      onNotify('info', `Deleted ${filename}.`);
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to delete PDF');
    }
  };

  return (
    <div className="space-y-6">
      {/* Two-Column Equal-Height Tool Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
        {/* Card 1: Image List Channel Builder (Option 14) */}
        <section className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl flex flex-col">
          <div className="px-6 py-4 border-b border-[#1E2B3A] flex items-center gap-2.5">
            <Images className="w-4 h-4 text-[#38BDF8] shrink-0" />
            <div>
              <h2 className="text-base font-semibold text-[#F1F6FC]">
                Image List Channel Builder
              </h2>
              <p className="text-xs text-[#728197] mt-0.5">
                Creates or updates a companion <span className="font-mono text-[#A3B1C2]">&lt;Title&gt; list</span>{' '}
                channel containing indexed photos with clickable jump links.
              </p>
            </div>
          </div>

          <form onSubmit={handleStartListChannel} className="p-6 flex-1 flex flex-col justify-between gap-5">
            <div className="space-y-4">
              <div className="inline-flex items-center gap-1 bg-[#0B121B] p-1 rounded-lg border border-[#1E2B3A]">
                <button
                  type="button"
                  onClick={() => {
                    listModeTouchedRef.current = true;
                    setListMode('saved');
                  }}
                  disabled={selectableChannels.length === 0}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors disabled:opacity-50 ${
                    listMode === 'saved'
                      ? 'bg-[#16C6F3]/15 text-[#38BDF8]'
                      : 'text-[#8F9FB2] hover:text-[#F1F6FC]'
                  }`}
                >
                  Saved Channel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    listModeTouchedRef.current = true;
                    setListMode('outside');
                  }}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${
                    listMode === 'outside'
                      ? 'bg-[#16C6F3]/15 text-[#38BDF8]'
                      : 'text-[#8F9FB2] hover:text-[#F1F6FC]'
                  }`}
                >
                  Outside Link / ID
                </button>
              </div>

              {listMode === 'saved' ? (
                <div>
                  <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                    Target Channel
                  </label>
                  <select
                    value={listSavedId}
                    onChange={(e) => setListSavedId(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-[#0B121B] text-[#F1F6FC] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                  >
                    {selectableChannels.map((ch) => (
                      <option key={ch.channel_id} value={ch.channel_id}>
                        {ch.title} ({ch.roles.join(' & ')})
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div>
                  <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                    Channel @username, t.me link, or ID
                  </label>
                  <input
                    type="text"
                    value={listOutside}
                    onChange={(e) => setListOutside(e.target.value)}
                    placeholder="@channelname or -1001234567890"
                    className="w-full px-3 py-2 text-sm bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                  />
                </div>
              )}

              <div className="space-y-2">
                <label className="block text-xs font-medium text-[#A3B1C2]">Media Filter</label>
                <label className="flex items-start gap-2.5 text-xs text-[#A3B1C2] cursor-pointer">
                  <input
                    type="radio"
                    checked={strictPhotosOnly}
                    onChange={() => setStrictPhotosOnly(true)}
                    className="mt-0.5 border-[#293A4D] bg-[#0B121B] accent-[#16C6F3]"
                  />
                  <span>Native Photos Only (1:1 album cover match, skips raw file attachments)</span>
                </label>
                <label className="flex items-start gap-2.5 text-xs text-[#A3B1C2] cursor-pointer">
                  <input
                    type="radio"
                    checked={!strictPhotosOnly}
                    onChange={() => setStrictPhotosOnly(false)}
                    className="mt-0.5 border-[#293A4D] bg-[#0B121B] accent-[#16C6F3]"
                  />
                  <span>Photos + Image File Attachments (includes PNG/JPG documents)</span>
                </label>
              </div>

              <label className="flex items-center gap-2.5 text-xs text-[#A3B1C2] cursor-pointer">
                <input
                  type="checkbox"
                  checked={resetProgress}
                  onChange={(e) => setResetProgress(e.target.checked)}
                  className="h-4 w-4 rounded border-[#293A4D] bg-[#0B121B] accent-[#16C6F3]"
                />
                <span>Reset previous index cursor and rebuild from message #1</span>
              </label>
            </div>

            <div className="pt-3 border-t border-[#1E2A36] flex items-center justify-end">
              <button
                type="submit"
                disabled={jobBusy || listBusy || noAccounts}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <Play className="w-3.5 h-3.5" />
                {listBusy ? 'Starting...' : 'Build / Update List Channel'}
              </button>
            </div>
          </form>
        </section>

        {/* Card 2: Visual PDF Catalog Generator (Option 15) */}
        <section className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl flex flex-col">
          <div className="px-6 py-4 border-b border-[#1E2B3A] flex items-center gap-2.5">
            <FileText className="w-4 h-4 text-[#38BDF8] shrink-0" />
            <div>
              <h2 className="text-base font-semibold text-[#F1F6FC]">
                Visual PDF Catalog Generator
              </h2>
              <p className="text-xs text-[#728197] mt-0.5">
                Compiles channel images into an offline browsable PDF saved inside{' '}
                <span className="font-mono text-[#A3B1C2]">Resources/PDFs/</span>.
              </p>
            </div>
          </div>

          <form onSubmit={handleStartPdf} className="p-6 flex-1 flex flex-col justify-between gap-5">
            <div className="space-y-4">
              <div className="inline-flex items-center gap-1 bg-[#0B121B] p-1 rounded-lg border border-[#1E2B3A]">
                <button
                  type="button"
                  onClick={() => {
                    pdfModeTouchedRef.current = true;
                    setPdfMode('saved');
                  }}
                  disabled={selectableChannels.length === 0}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors disabled:opacity-50 ${
                    pdfMode === 'saved'
                      ? 'bg-[#16C6F3]/15 text-[#38BDF8]'
                      : 'text-[#8F9FB2] hover:text-[#F1F6FC]'
                  }`}
                >
                  Saved Channel
                </button>
                <button
                  type="button"
                  onClick={() => {
                    pdfModeTouchedRef.current = true;
                    setPdfMode('outside');
                  }}
                  className={`px-3 py-1 text-xs font-medium rounded-md transition-colors ${
                    pdfMode === 'outside'
                      ? 'bg-[#16C6F3]/15 text-[#38BDF8]'
                      : 'text-[#8F9FB2] hover:text-[#F1F6FC]'
                  }`}
                >
                  Outside Link / ID
                </button>
              </div>

              {pdfMode === 'saved' ? (
                <div>
                  <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                    Target Channel
                  </label>
                  <select
                    value={pdfSavedId}
                    onChange={(e) => setPdfSavedId(e.target.value)}
                    className="w-full px-3 py-2 text-sm bg-[#0B121B] text-[#F1F6FC] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                  >
                    {selectableChannels.map((ch) => (
                      <option key={ch.channel_id} value={ch.channel_id}>
                        {ch.title} ({ch.roles.join(' & ')})
                      </option>
                    ))}
                  </select>
                </div>
              ) : (
                <div>
                  <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                    Channel @username, t.me link, or ID
                  </label>
                  <input
                    type="text"
                    value={pdfOutside}
                    onChange={(e) => setPdfOutside(e.target.value)}
                    placeholder="@channelname or -1001234567890"
                    className="w-full px-3 py-2 text-sm bg-[#0B121B] text-[#F1F6FC] placeholder:text-[#5F7086] border border-[#293A4D] rounded-lg focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                  />
                </div>
              )}

              <div className="space-y-2">
                <label className="block text-xs font-medium text-[#A3B1C2]">PDF Layout Style</label>
                <label className="flex items-start gap-2.5 text-xs text-[#A3B1C2] cursor-pointer">
                  <input
                    type="radio"
                    checked={pdfStyle === 'catalog'}
                    onChange={() => setPdfStyle('catalog')}
                    className="mt-0.5 border-[#293A4D] bg-[#0B121B] accent-[#16C6F3]"
                  />
                  <span>
                    Visual Catalog (Full image + original caption + clickable Telegram post link)
                  </span>
                </label>
                <label className="flex items-start gap-2.5 text-xs text-[#A3B1C2] cursor-pointer">
                  <input
                    type="radio"
                    checked={pdfStyle === 'photobook'}
                    onChange={() => setPdfStyle('photobook')}
                    className="mt-0.5 border-[#293A4D] bg-[#0B121B] accent-[#16C6F3]"
                  />
                  <span>Pure Photo Book (Clean full-page images without text overlays)</span>
                </label>
              </div>
            </div>

            <div className="pt-3 border-t border-[#1E2A36] flex items-center justify-end">
              <button
                type="submit"
                disabled={jobBusy || pdfBusy || noAccounts}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <Play className="w-3.5 h-3.5" />
                {pdfBusy ? 'Starting...' : 'Generate PDF Catalog'}
              </button>
            </div>
          </form>
        </section>
      </div>

      {/* Generated PDF Library */}
      <section className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#1E2B3A] flex items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#F1F6FC]">Generated PDF Library</h2>
            <p className="text-xs text-[#728197] mt-0.5">
              Download or clean up compiled visual catalogs stored locally on this machine.
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-[#8F9FB2] whitespace-nowrap">
            {snapshot.pdfs.length} file(s)
          </span>
        </div>

        {snapshot.pdfs.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-[#728197]">
            No PDF catalogs generated yet. Use the generator above to build your first catalog.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#1E2B3A] bg-[#111B28]/80 text-xs font-medium text-[#8F9FB2]">
                  <th className="py-3 px-6">Filename</th>
                  <th className="py-3 px-4">Size</th>
                  <th className="py-3 px-4">Created</th>
                  <th className="py-3 px-6 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#182330] text-sm">
                {snapshot.pdfs.map((pdf) => (
                  <tr key={pdf.filename} className="hover:bg-[#141F2D]/60 transition-colors">
                    <td className="py-3.5 px-6 font-medium text-[#F1F6FC]">{pdf.filename}</td>
                    <td className="py-3.5 px-4 font-mono tabular-nums text-xs text-[#A3B1C2]">
                      {formatBytes(pdf.size_bytes)}
                    </td>
                    <td className="py-3.5 px-4 font-mono tabular-nums text-xs text-[#728197]">
                      {new Date(pdf.created_at * 1000).toLocaleString()}
                    </td>
                    <td className="py-3.5 px-6 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-2">
                        <a
                          href={`/api/pdfs/${encodeURIComponent(pdf.filename)}`}
                          download={pdf.filename}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#38BDF8] bg-[#16C6F3]/10 hover:bg-[#16C6F3]/20 border border-[#16C6F3]/25 rounded-lg transition-colors whitespace-nowrap"
                        >
                          <Download className="w-3.5 h-3.5" />
                          Download
                        </a>
                        {confirmDeletePdf === pdf.filename ? (
                          <button
                            type="button"
                            onClick={() => handleDeletePdf(pdf.filename)}
                            className="px-2.5 py-1.5 text-xs font-medium text-white bg-red-600 hover:bg-red-500 rounded-lg transition-colors whitespace-nowrap"
                          >
                            Confirm Delete
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmDeletePdf(pdf.filename)}
                            className="p-1.5 text-[#728197] hover:text-red-400 rounded-lg transition-colors"
                            title="Delete PDF"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
