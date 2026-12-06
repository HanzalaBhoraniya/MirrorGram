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
  icon: typeof LayoutDashboard;
}> = [
  { id: 'overview', label: 'Overview & Backups', icon: LayoutDashboard },
  { id: 'accounts', label: 'Accounts & Permissions', icon: Users },
  { id: 'channels', label: 'Channels & Tools', icon: Radio },
  { id: 'catalogs', label: 'Catalogs & PDFs', icon: BookOpen },
  { id: 'rebrand', label: 'Rebranding & Data', icon: SlidersHorizontal },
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
    <div className="app-shell min-h-screen text-[#F5F5F5] flex">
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
          className="fixed inset-0 z-30 bg-black/60 backdrop-blur-[1px] lg:hidden"
          onClick={() => setMobileNavOpen(false)}
        />
      )}

      {/* Left Sidebar (260px fixed) */}
      <aside
        className={`app-sidebar fixed lg:sticky top-0 left-0 z-40 h-screen w-[260px] shrink-0 bg-[#17212B] border-r border-[#232E3C] flex flex-col transition-transform lg:translate-x-0 ${
          mobileNavOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        <div className="app-brand h-16 px-5 border-b border-[#232E3C] flex items-center justify-between">
          <div className="flex items-center gap-3 min-w-0">
            <div className="app-brand-mark" aria-hidden="true">
              <Radio className="w-[18px] h-[18px]" strokeWidth={2.5} />
            </div>
            <div className="min-w-0">
              <div className="app-brand-name text-[15px] font-semibold tracking-tight">MirrorGram</div>
              <div className="app-brand-subtitle text-[9px] font-semibold uppercase mt-0.5">Local Telegram studio</div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            className="p-1.5 text-[#7F91A4] hover:text-[#F5F5F5] lg:hidden"
            aria-label="Close navigation"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto" aria-label="Workspaces">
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
                className={`app-nav-item w-full flex items-center justify-between gap-2.5 px-3 py-2.5 text-sm whitespace-nowrap shrink-0 ${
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

        {/* Quiet Local Workspace Footer */}
        <div className="app-sidebar-footer px-5 py-4 border-t border-[#232E3C] text-xs text-[#7F91A4] space-y-1">
          <div className="flex items-center justify-between">
            <span>Accounts</span>
            <span className="font-mono tabular-nums text-[#E2EBF3]">
              {snapshot ? snapshot.accounts.length : '—'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>Channels</span>
            <span className="font-mono tabular-nums text-[#E2EBF3]">
              {snapshot ? snapshot.channels.length : '—'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <span>Job State</span>
            <span
              className={`font-medium ${
                jobActive ? 'text-[#6AB2F2]' : 'text-[#A8B7C5]'
              }`}
            >
              {jobActive ? 'Running' : 'Idle'}
            </span>
          </div>
          <div className="mt-3 pt-3 border-t border-[#232E3C] flex items-center gap-2 text-[10px]">
            <span className="live-dot" />
            <span>Local workspace active</span>
          </div>
        </div>
      </aside>

      {/* Main Column */}
      <div className="app-main-column flex-1 min-w-0 flex flex-col">
        {/* Top Bar */}
        <header className="app-topbar sticky top-0 z-20 h-16 border-b border-[#232E3C] px-4 sm:px-8 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="p-2 -ml-2 text-[#A8B7C5] hover:text-[#F5F5F5] lg:hidden"
              aria-label="Open navigation"
            >
              <Menu className="w-5 h-5" />
            </button>
            <div className="flex items-center gap-2.5 text-sm truncate">
              <span className="app-breadcrumb hidden sm:inline">Workspace</span>
              <span className="text-[#3A4A5C] hidden sm:inline">/</span>
              <h1 className="font-semibold text-[#F5F5F5] truncate">{activeNav.label}</h1>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <span className="app-local-pill hidden sm:inline-flex"><span className="live-dot" />Local only</span>
            <button
              type="button"
              onClick={handleManualRefresh}
              disabled={refreshing}
              className="p-2 text-[#8E9FAD] hover:text-[#F5F5F5] hover:bg-[#232E3C] rounded-lg transition-colors shrink-0"
              title="Refresh workspace data"
              aria-label="Refresh workspace data"
            >
              <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
            </button>

            {activeTab === 'rebrand' ? (
              <button
                type="button"
                onClick={() => dbInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#3390EC] hover:bg-[#2A7ED0] rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <Upload className="w-3.5 h-3.5" />
                Import Database
              </button>
            ) : (
              <button
                type="button"
                onClick={() => openAddAccount()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-[#3390EC] hover:bg-[#2A7ED0] rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                <UserPlus className="w-3.5 h-3.5" />
                Connect Account
              </button>
            )}
          </div>
        </header>

        {/* Workspace Content */}
        <main className="app-main flex-1 w-full max-w-[1400px] mx-auto px-4 sm:px-8 py-7 space-y-6">
          {loadError ? (
            <div className="bg-[#17212B] border border-red-500/35 rounded-xl p-6 text-center space-y-3">
              <p className="text-sm font-medium text-red-400">{loadError}</p>
              <button
                type="button"
                onClick={fetchSnapshot}
                className="px-4 py-2 text-xs font-medium text-white bg-[#3390EC] hover:bg-[#2A7ED0] rounded-lg"
              >
                Retry Connection
              </button>
            </div>
          ) : !snapshot ? (
            <div className="bg-[#17212B] border border-[#232E3C] rounded-xl p-12 text-center text-sm text-[#7F91A4]">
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
          className="fixed bottom-4 right-4 z-50 flex flex-col gap-2 max-w-sm w-full pointer-events-none"
          aria-live="polite"
        >
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`pointer-events-auto px-4 py-3 rounded-xl border bg-[#17212B] shadow-lg shadow-black/40 flex items-start gap-2.5 text-xs ${
                t.kind === 'error'
                  ? 'border-red-500/40 text-red-200'
                  : t.kind === 'success'
                    ? 'border-emerald-500/40 text-emerald-200'
                    : 'border-[#2B3948] text-[#E2EBF3]'
              }`}
            >
              {t.kind === 'error' ? (
                <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
              ) : t.kind === 'success' ? (
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              ) : (
                <Info className="w-4 h-4 text-[#6AB2F2] shrink-0 mt-0.5" />
              )}
              <span className="leading-relaxed">{t.message}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
