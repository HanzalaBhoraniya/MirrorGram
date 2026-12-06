import { useCallback, useEffect, useRef, useState } from 'react';
import {
  LayoutDashboard,
  Users,
  Radio,
  BookOpen,
  SlidersHorizontal,
  UserPlus,
  RefreshCw,
  Upload,
  CheckCircle2,
  AlertCircle,
  Info,
  Menu,
  X,
} from 'lucide-react';
import type { ActiveJobState, DashboardSnapshot } from './types.ts';
import { api } from './lib/api.ts';
import { OverviewWorkspace } from './components/OverviewWorkspace.tsx';
import { AccountsWorkspace } from './components/AccountsWorkspace.tsx';
import { ChannelsWorkspace } from './components/ChannelsWorkspace.tsx';
import { CatalogsWorkspace } from './components/CatalogsWorkspace.tsx';
import { RebrandDataWorkspace } from './components/RebrandDataWorkspace.tsx';
import { LiveJobMonitor } from './components/LiveJobMonitor.tsx';
import { AccountLoginModal } from './components/AccountLoginModal.tsx';

type WorkspaceTab = 'overview' | 'accounts' | 'channels' | 'catalogs' | 'rebrand';

interface ToastItem {
  id: number;
  kind: 'success' | 'error' | 'info';
  message: string;
}

const NAV_ITEMS: Array<{
  id: WorkspaceTab;
  label: string;
  shortLabel: string;
  icon: typeof LayoutDashboard;
}> = [
  { id: 'overview', label: 'Overview & Backups', shortLabel: 'Overview', icon: LayoutDashboard },
  { id: 'accounts', label: 'Accounts & Permissions', shortLabel: 'Accounts', icon: Users },
  { id: 'channels', label: 'Channels & Tools', shortLabel: 'Channels', icon: Radio },
  { id: 'catalogs', label: 'Catalogs & PDFs', shortLabel: 'Catalogs', icon: BookOpen },
  { id: 'rebrand', label: 'Rebranding & Data', shortLabel: 'Rebrand', icon: SlidersHorizontal },
];

export default function App() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('overview');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<DashboardSnapshot | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // Global modals & file input
  const [loginModalOpen, setLoginModalOpen] = useState(false);
  const [loginPrefill, setLoginPrefill] = useState<{ phone: string; api_id: number } | null>(null);
  const dbInputRef = useRef<HTMLInputElement>(null);

  // Toast notifications
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastIdRef = useRef(1);

  const notify = useCallback((kind: 'success' | 'error' | 'info', message: string) => {
    const id = toastIdRef.current++;
    setToasts((prev) => [...prev.slice(-3), { id, kind, message }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 5000);
  }, []);

  const fetchSnapshot = useCallback(async () => {
    try {
      const data = await api.getSnapshot();
      setSnapshot(data);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to reach local backend server.');
    }
  }, []);

  const handleManualRefresh = async () => {
    setRefreshing(true);
    await fetchSnapshot();
    setRefreshing(false);
  };

  useEffect(() => {
    fetchSnapshot();
  }, [fetchSnapshot]);

  // WebSocket live job stream with auto-reconnect
  useEffect(() => {
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;
    let prevStatus: ActiveJobState['status'] | null = null;

    const connect = () => {
      if (disposed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${protocol}//${window.location.host}/ws`);

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.type === 'job_state' && msg.job) {
            const incoming = msg.job as ActiveJobState;
            setSnapshot((prev) => (prev ? { ...prev, job: incoming } : prev));
            const wasActive = prevStatus === 'running' || prevStatus === 'stopping';
            const nowDone =
              incoming.status === 'completed' ||
              incoming.status === 'failed' ||
              incoming.status === 'paused_uncertain';
            prevStatus = incoming.status;
            if (wasActive && nowDone) {
              fetchSnapshot();
            }
          }
        } catch {
          // ignore malformed messages
        }
      };

      ws.onclose = () => {
        if (!disposed) {
          reconnectTimer = setTimeout(connect, 2500);
        }
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();
    return () => {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [fetchSnapshot]);

  const handleDbFileSelected = async (file: File | undefined) => {
    if (!file) return;
    try {
      const res = await api.importDatabase(file);
      setSnapshot(res.snapshot);
      notify(
        'success',
        `Imported tele_manager.db (${res.imported.accounts} accounts, ${res.imported.channels} channels, ${res.imported.history.toLocaleString()} transfers).`
      );
    } catch (err) {
      notify('error', err instanceof Error ? err.message : 'Database import failed.');
    } finally {
      if (dbInputRef.current) dbInputRef.current.value = '';
    }
  };

  const openAddAccount = (prefill?: { phone: string; api_id: number }) => {
    setLoginPrefill(prefill || null);
    setLoginModalOpen(true);
  };

  const activeNav = NAV_ITEMS.find((n) => n.id === activeTab) || NAV_ITEMS[0];
  const uncertainCount = snapshot?.uncertain.length || 0;
  const jobActive =
    snapshot?.job.status === 'running' || snapshot?.job.status === 'stopping';

  return (
    <div className="app-shell min-h-screen text-[#F1F6FC] flex overflow-x-hidden">
      {/* Hidden SQLite DB file input */}
      <input
        ref={dbInputRef}
        type="file"
        accept=".db,.sqlite,.sqlite3"
        onChange={(e) => handleDbFileSelected(e.target.files?.[0])}
        className="hidden"
      />

      {/* Mobile Sidebar Backdrop */}
      {mobileNavOpen && (
        <div
          className="fixed inset-0 z-30 bg-black/65 backdrop-blur-[2px] lg:hidden"
          onClick={() => setMobileNavOpen(false)}
        />
      )}

      {/* Left Sidebar (240px fixed) */}
      <aside
        className={`app-sidebar fixed lg:sticky top-0 left-0 z-40 h-screen w-[240px] shrink-0 border-r flex flex-col transition-transform lg:translate-x-0 ${
          mobileNavOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="h-14 lg:h-16 px-4 border-b border-[#1B2735] flex items-center justify-between">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="app-brand-mark" aria-hidden="true">
              <Radio className="w-4 h-4" strokeWidth={2.5} />
            </div>
            <div className="min-w-0">
              <div className="font-display text-[15px] font-semibold tracking-tight text-[#F1F6FC] leading-tight truncate">
                MirrorGram
              </div>
              <div className="text-[11px] text-[#728197] leading-tight truncate">
                Local Studio
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            className="p-2 text-[#728197] hover:text-[#F1F6FC] lg:hidden"
            aria-label="Close navigation"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 px-2.5 py-3.5 space-y-1 overflow-y-auto" aria-label="Workspaces">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveTab(item.id);
                  setMobileNavOpen(false);
                }}
                aria-current={active ? 'page' : undefined}
                className={`app-nav-item w-full flex items-center justify-between gap-2.5 px-3 py-2 text-[13px] whitespace-nowrap shrink-0 ${
                  active ? 'is-active font-medium' : ''
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <Icon className="w-4 h-4 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </span>
                {item.id === 'channels' && uncertainCount > 0 && (
                  <span className="text-xs font-mono tabular-nums text-amber-400 font-semibold shrink-0">
                    {uncertainCount}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Minimal Local Summary Footer */}
        <div className="px-4 py-3.5 border-t border-[#1B2735] text-xs text-[#728197] space-y-1.5">
          <div className="flex items-center justify-between">
            <span>Accounts</span>
            <span className="font-mono tabular-nums text-[#DCE7F2]">
              {snapshot ? snapshot.accounts.length : '—'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>Channels</span>
            <span className="font-mono tabular-nums text-[#DCE7F2]">
              {snapshot ? snapshot.channels.length : '—'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>Job State</span>
            <span className={`font-medium ${jobActive ? 'text-[#38BDF8]' : 'text-[#A3B1C2]'}`}>
              {jobActive ? 'Running' : 'Idle'}
            </span>
          </div>
        </div>
      </aside>

      {/* Main Column */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Minimal Single-Row Top Bar */}
        <header className="app-topbar sticky top-0 z-20 h-14 lg:h-16 border-b px-4 sm:px-6 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="p-2 -ml-2 text-[#A3B1C2] hover:text-[#F1F6FC] lg:hidden min-w-[40px] min-h-[40px] inline-flex items-center justify-center"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <h1 className="text-sm sm:text-[15px] font-semibold text-[#F1F6FC] truncate">
              {activeNav.label}
            </h1>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={handleManualRefresh}
              disabled={refreshing}
              className="min-w-[36px] min-h-[36px] inline-flex items-center justify-center text-[#8F9FB2] hover:text-[#F1F6FC] hover:bg-[#141F2D] rounded-lg transition-colors shrink-0"
              title="Refresh workspace data"
              aria-label="Refresh workspace data"
            >
              <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
            </button>

            {activeTab === 'rebrand' ? (
              <button
                type="button"
                onClick={() => dbInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Upload className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Import Database</span>
                <span className="sm:hidden">Import DB</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => openAddAccount()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <UserPlus className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Connect Account</span>
                <span className="sm:hidden">Connect</span>
              </button>
            )}
          </div>
        </header>

        {/* Workspace Content */}
        <main className="flex-1 w-full max-w-[1280px] mx-auto px-4 sm:px-6 pt-6 pb-24 lg:pb-8 space-y-6">
          {loadError ? (
            <div className="bg-[#0E1520] border border-red-500/30 rounded-xl p-6 text-center space-y-3">
              <p className="text-sm font-medium text-red-400">{loadError}</p>
              <button
                type="button"
                onClick={fetchSnapshot}
                className="px-4 py-2 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg"
              >
                Retry Connection
              </button>
            </div>
          ) : !snapshot ? (
            <div className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl p-12 text-center text-sm text-[#728197]">
              Loading local workspace...
            </div>
          ) : (
            <>
              {activeTab !== 'overview' && (
                <LiveJobMonitor job={snapshot.job} compact onNotify={notify} />
              )}

              {activeTab === 'overview' && (
                <OverviewWorkspace
                  snapshot={snapshot}
                  onRefresh={fetchSnapshot}
                  onOpenAddAccount={() => openAddAccount()}
                  onTriggerDbImport={() => dbInputRef.current?.click()}
                  onNavigate={(tab) => setActiveTab(tab)}
                  onNotify={notify}
                />
              )}

              {activeTab === 'accounts' && (
                <AccountsWorkspace
                  snapshot={snapshot}
                  onRefresh={fetchSnapshot}
                  onOpenAddAccount={openAddAccount}
                  onNotify={notify}
                />
              )}

              {activeTab === 'channels' && (
                <ChannelsWorkspace
                  snapshot={snapshot}
                  onRefresh={fetchSnapshot}
                  onNotify={notify}
                />
              )}

              {activeTab === 'catalogs' && (
                <CatalogsWorkspace
                  snapshot={snapshot}
                  onRefresh={fetchSnapshot}
                  onNotify={notify}
                />
              )}

              {activeTab === 'rebrand' && (
                <RebrandDataWorkspace
                  snapshot={snapshot}
                  onRefresh={fetchSnapshot}
                  onTriggerDbImport={() => dbInputRef.current?.click()}
                  onNotify={notify}
                />
              )}
            </>
          )}
        </main>
      </div>

      {/* Mobile Bottom Tab Navigation */}
      <nav
        aria-label="Mobile workspace navigation"
        className="fixed bottom-0 inset-x-0 z-30 lg:hidden bg-[#0A1018]/95 backdrop-blur-md border-t border-[#1B2735] pb-safe"
      >
        <div className="grid grid-cols-5 h-14">
          {NAV_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setActiveTab(item.id);
                  setMobileNavOpen(false);
                }}
                aria-current={active ? 'page' : undefined}
                className={`relative flex flex-col items-center justify-center gap-0.5 min-h-[44px] transition-colors ${
                  active ? 'text-[#16C6F3]' : 'text-[#728197] hover:text-[#DCE7F2]'
                }`}
              >
                <Icon className="w-[18px] h-[18px]" />
                <span className="text-[10px] font-medium leading-none truncate max-w-full px-1">
                  {item.shortLabel}
                </span>
                {item.id === 'channels' && uncertainCount > 0 && (
                  <span className="absolute top-1.5 right-1/4 text-[9px] font-mono tabular-nums font-semibold text-amber-400">
                    {uncertainCount}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </nav>

      {/* Global Account Login Modal */}
      <AccountLoginModal
        open={loginModalOpen}
        prefill={loginPrefill}
        onClose={() => setLoginModalOpen(false)}
        onSuccess={fetchSnapshot}
        onNotify={notify}
      />

      {/* Toast Stack */}
      {toasts.length > 0 && (
        <div
          className="fixed bottom-20 lg:bottom-4 right-4 left-4 sm:left-auto z-50 flex flex-col gap-2 max-w-sm sm:w-full pointer-events-none"
          aria-live="polite"
        >
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`pointer-events-auto px-4 py-3 rounded-xl border bg-[#0E1520] shadow-lg shadow-black/50 flex items-start gap-2.5 text-xs ${
                t.kind === 'error'
                  ? 'border-red-500/40 text-red-200'
                  : t.kind === 'success'
                    ? 'border-emerald-500/40 text-emerald-200'
                    : 'border-[#293A4D] text-[#DCE7F2]'
              }`}
            >
              {t.kind === 'error' ? (
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              ) : t.kind === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <Info className="w-4 h-4 text-[#38BDF8] shrink-0 mt-0.5" />
              )}
              <span className="leading-relaxed">{t.message}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
