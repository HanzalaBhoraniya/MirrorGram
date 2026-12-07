import { useEffect, useState } from 'react';
import {
  ArrowRight,
  CheckCircle2,
  Clock,
  Play,
  RefreshCw,
  ShieldCheck,
  Upload,
  UserPlus,
} from 'lucide-react';
import type { DashboardSnapshot, RoleDiscoveryResult } from '../types.ts';
import { api } from '../lib/api.ts';
import { LiveJobMonitor } from './LiveJobMonitor.tsx';

interface OverviewWorkspaceProps {
  snapshot: DashboardSnapshot;
  onRefresh: () => Promise<void>;
  onOpenAddAccount: () => void;
  onTriggerDbImport: () => void;
  onNavigate: (
    tab: 'overview' | 'accounts' | 'channels' | 'catalogs' | 'rebrand'
  ) => void;
  onNotify: (kind: 'success' | 'error' | 'info', msg: string) => void;
}

export function OverviewWorkspace({
  snapshot,
  onRefresh,
  onOpenAddAccount,
  onTriggerDbImport,
  onNavigate,
  onNotify,
}: OverviewWorkspaceProps) {
  const sources = snapshot.channels.filter((c) => c.channel_type === 'source' && !c.is_list);
  const destinations = snapshot.channels.filter(
    (c) => c.channel_type === 'destination' && !c.is_list
  );

  const [sourceId, setSourceId] = useState(sources[0]?.channel_id || '');
  const [destId, setDestId] = useState(destinations[0]?.channel_id || '');
  const [probing, setProbing] = useState(false);
  const [starting, setStarting] = useState(false);
  const [roles, setRoles] = useState<RoleDiscoveryResult | null>(null);
  const [catchupLoading, setCatchupLoading] = useState<string | null>(null);
  const [catchupChecks, setCatchupChecks] = useState<
    Record<
      string,
      {
        latest_source_id: number;
        last_scanned_id: number;
        estimated_new_messages: number;
        associated_list_title: string | null;
      }
    >
  >({});

  useEffect(() => {
    const stillValid = sources.some((s) => s.channel_id === sourceId);
    if (!stillValid) {
      setSourceId(sources[0]?.channel_id || '');
      setRoles(null);
    }
  }, [sources, sourceId]);

  useEffect(() => {
    const stillValid = destinations.some((d) => d.channel_id === destId);
    if (!stillValid) {
      setDestId(destinations[0]?.channel_id || '');
      setRoles(null);
    }
  }, [destinations, destId]);

  const activeAccounts = snapshot.accounts.filter((a) => a.account_status === 'active').length;
  const cooldownAccounts = snapshot.accounts.filter((a) =>
    Boolean(a.status_detail && /flood|cooldown|wait/i.test(a.status_detail))
  );
  const totalVerifiedTransfers = snapshot.pairs.reduce((acc, p) => acc + p.completed_count, 0);
  const jobBusy = snapshot.job.status === 'running' || snapshot.job.status === 'stopping';

  const handleProbeRoles = async () => {
    if (!sourceId || !destId) {
      onNotify('error', 'Select both a source and destination channel first.');
      return;
    }
    if (sourceId === destId) {
      onNotify('error', 'Source and destination channels must be different.');
      return;
    }
    setProbing(true);
    try {
      const res = await api.probeRoles(sourceId, destId);
      setRoles(res.roles);
      await onRefresh();
      onNotify('success', 'Account permissions verified for this channel pair.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Role discovery failed');
    } finally {
      setProbing(false);
    }
  };

  const handleStartBackup = async () => {
    if (!sourceId || !destId) {
      onNotify('error', 'Select both a source and destination channel first.');
      return;
    }
    if (sourceId === destId) {
      onNotify('error', 'Source and destination cannot be the same channel.');
      return;
    }
    setStarting(true);
    try {
      await api.startBackup(sourceId, destId);
      onNotify('success', 'Backup job started.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Could not start backup');
    } finally {
      setStarting(false);
    }
  };

  const handleCheckCatchUp = async (srcId: string, dstId: string) => {
    const key = `${srcId}:${dstId}`;
    setCatchupLoading(key);
    try {
      const res = await api.checkCatchUp(srcId, dstId);
      setCatchupChecks((prev) => ({ ...prev, [key]: res.status }));
      if (res.status.estimated_new_messages === 0) {
        onNotify('info', `"${res.status.dest_title}" is already 100% up to date.`);
      } else {
        onNotify(
          'success',
          `Found ~${res.status.estimated_new_messages.toLocaleString()} new message(s) in "${res.status.source_title}".`
        );
      }
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Catch-up check failed');
    } finally {
      setCatchupLoading(null);
    }
  };

  const handleRunCatchUp = async (srcId: string, dstId: string) => {
    try {
      await api.startCatchUp(srcId, dstId);
      onNotify('success', 'Catch-up sync started.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Could not start catch-up sync');
    }
  };

  return (
    <div className="space-y-6">
      {/* Zero-State Getting Started Card */}
      {snapshot.accounts.length === 0 && (
        <section className="bg-[#191C23] border border-[#87929A]/20 rounded-xl p-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="max-w-2xl">
              <h2 className="font-display text-lg font-bold text-[#E0E2EC]">
                Welcome to MirrorGram
              </h2>
              <p className="mt-1.5 text-sm text-[#BDC8D1] leading-relaxed">
                Manage channel backups, protected-content relays, visual PDF catalogs, and caption
                rebranding right on your device. Start fresh by connecting a Telegram account, or
                import an existing <span className="font-mono text-[#E0E2EC]">tele_manager.db</span>{' '}
                file.
              </p>
            </div>
          </div>
          <div className="mt-5 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={onOpenAddAccount}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-semibold text-[#002B3D] bg-[#38BDF8] hover:bg-[#8ED5FF] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <UserPlus className="w-4 h-4" />
              Connect First Account
            </button>
            <button
              type="button"
              onClick={onTriggerDbImport}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-xs font-medium text-[#E0E2EC] bg-[#1D2027] hover:bg-[#272A31] border border-[#87929A]/25 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-4 h-4" />
              Import tele_manager.db
            </button>
          </div>
        </section>
      )}

      {/* Plain-English Cooldown Notice (when any account has an active FloodWait cooldown) */}
      {cooldownAccounts.length > 0 && (
        <div className="bg-[#3B280E]/60 border border-[#FFB95F]/30 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-3">
            <Clock className="w-5 h-5 text-[#FFB95F] shrink-0 mt-0.5 sm:mt-0" />
            <div>
              <p className="text-sm font-medium text-[#FFDDB8]">
                {cooldownAccounts[0].first_name ||
                  cooldownAccounts[0].username ||
                  cooldownAccounts[0].masked_phone}{' '}
                paused briefly.
              </p>
              <p className="text-xs text-[#FFDDB8]/80 mt-0.5">
                Telegram asked us to wait a moment to keep your account safe — resuming
                automatically.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 self-end sm:self-center shrink-0">
            <span className="text-xs text-[#FFDDB8]/80">Cooldown active</span>
            <span className="px-2.5 py-1 rounded-md bg-[#3B280E] border border-[#FFB95F]/40 font-mono font-semibold text-xs text-[#FFB95F]">
              {cooldownAccounts[0].status_detail || 'Auto-Resume'}
            </span>
          </div>
        </div>
      )}

      {/* Live Job Monitor */}
      <LiveJobMonitor job={snapshot.job} onNotify={onNotify} />

      {/* Quick Backup Launcher Card */}
      <section className="bg-[#191C23] border border-[#87929A]/20 rounded-xl p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-4 mb-4">
          <div>
            <h2 className="font-display font-semibold text-base text-[#E0E2EC]">
              Start a Backup
            </h2>
            <p className="text-xs text-[#BDC8D1] mt-0.5">
              Choose a source channel to copy from and a destination channel to save messages into.
            </p>
          </div>
          {snapshot.rebrand.enabled && (
            <button
              type="button"
              onClick={() => onNavigate('rebrand')}
              className="text-xs font-semibold text-[#8ED5FF] hover:underline whitespace-nowrap shrink-0"
            >
              Rebranding active (Mode {snapshot.rebrand.thumbnail_mode})
            </button>
          )}
        </div>

        {sources.length === 0 || destinations.length === 0 ? (
          <div className="pt-4 border-t border-[#87929A]/15 flex flex-wrap items-center justify-between gap-4">
            <p className="text-sm text-[#BDC8D1]">
              Add at least one Source channel and one Destination channel to start a backup.
            </p>
            <button
              type="button"
              onClick={() => onNavigate('channels')}
              className="px-4 py-2 text-xs font-semibold text-[#002B3D] bg-[#38BDF8] hover:bg-[#8ED5FF] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              Add / Import Channels
            </button>
          </div>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-end">
              <div className="md:col-span-5">
                <label className="block text-xs font-medium text-[#BDC8D1] mb-1.5">
                  Copy from
                </label>
                <select
                  value={sourceId}
                  onChange={(e) => {
                    setSourceId(e.target.value);
                    setRoles(null);
                  }}
                  className="w-full h-10 bg-[#1D2027] border border-[#87929A]/30 rounded-lg px-3 text-sm text-[#E0E2EC] focus:outline-none focus:border-[#8ED5FF]"
                >
                  {sources.map((s) => (
                    <option key={s.channel_id} value={s.channel_id}>
                      {s.title} ({s.channel_id})
                    </option>
                  ))}
                </select>
              </div>

              <div className="md:col-span-4">
                <div className="flex items-center justify-between gap-2 mb-1.5">
                  <label className="block text-xs font-medium text-[#BDC8D1]">
                    Save to
                  </label>
                  <button
                    type="button"
                    onClick={() => onNavigate('channels')}
                    className="text-[11px] font-medium text-[#8ED5FF] hover:underline"
                  >
                    + Add new channel
                  </button>
                </div>
                <select
                  value={destId}
                  onChange={(e) => {
                    if (e.target.value === '__create_new__') {
                      onNavigate('channels');
                      return;
                    }
                    setDestId(e.target.value);
                    setRoles(null);
                  }}
                  className="w-full h-10 bg-[#1D2027] border border-[#87929A]/30 rounded-lg px-3 text-sm text-[#E0E2EC] focus:outline-none focus:border-[#8ED5FF]"
                >
                  {destinations.map((d) => (
                    <option key={d.channel_id} value={d.channel_id}>
                      {d.title} {d.is_completed ? '(Completed)' : ''} ({d.channel_id})
                    </option>
                  ))}
                  <option value="__create_new__">+ Create or add new backup channel</option>
                </select>
              </div>

              <div className="md:col-span-3 flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleStartBackup}
                  disabled={jobBusy || starting}
                  className="flex-1 h-10 bg-[#38BDF8] hover:bg-[#8ED5FF] text-[#002B3D] font-semibold text-sm rounded-lg transition-colors inline-flex items-center justify-center gap-2 shadow-sm disabled:opacity-50"
                >
                  <Play className="w-4 h-4" />
                  <span>{starting ? 'Starting...' : 'Start Backup'}</span>
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <button
                type="button"
                onClick={handleProbeRoles}
                disabled={probing}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-[#E0E2EC] bg-[#272A31] hover:bg-[#32353C] border border-[#87929A]/20 rounded-lg transition-colors disabled:opacity-50"
              >
                <ShieldCheck className="w-3.5 h-3.5 text-[#8ED5FF]" />
                <span>{probing ? 'Checking Roles...' : 'Preview Smart Account Roles'}</span>
              </button>
              <span className="text-[11px] text-[#BDC8D1]">
                Protected channels automatically use local Download &rarr; Re-Upload relay.
              </span>
            </div>

            {roles && (
              <div className="pt-4 border-t border-[#87929A]/15">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#BDC8D1] mb-3">
                  <span>
                    Strategy:{' '}
                    <strong className="text-[#E0E2EC]">
                      {roles.mode === 'adaptive_native_forward'
                        ? 'Adaptive Native Forwarding + Targeted Relay'
                        : roles.mode === 'whole_channel_relay'
                          ? 'Whole-Channel Protected Relay'
                          : 'Unavailable (Check permissions)'}
                    </strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    Protected Source:{' '}
                    <strong className="text-[#E0E2EC]">
                      {roles.restricted_channel ? 'Yes (Copy-Restricted)' : 'No'}
                    </strong>
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-sm">
                  <div className="py-2.5 px-3 bg-[#1D2027] border border-[#87929A]/15 rounded-lg">
                    <div className="text-xs text-[#BDC8D1]">Direct Forwarder</div>
                    <div className="mt-0.5 font-medium text-[#E0E2EC] truncate">
                      {roles.forwarder?.label || 'Not assigned'}
                    </div>
                  </div>
                  <div className="py-2.5 px-3 bg-[#1D2027] border border-[#87929A]/15 rounded-lg">
                    <div className="text-xs text-[#BDC8D1]">Downloader</div>
                    <div className="mt-0.5 font-medium text-[#E0E2EC] truncate">
                      {roles.downloader?.label || 'Not assigned'}
                    </div>
                  </div>
                  <div className="py-2.5 px-3 bg-[#1D2027] border border-[#87929A]/15 rounded-lg">
                    <div className="text-xs text-[#BDC8D1]">Relay Uploader</div>
                    <div className="mt-0.5 font-medium text-[#E0E2EC] truncate">
                      {roles.uploader?.label || 'Not assigned'}
                    </div>
                  </div>
                  <div className="py-2.5 px-3 bg-[#1D2027] border border-[#87929A]/15 rounded-lg">
                    <div className="text-xs text-[#BDC8D1]">Failover Standby</div>
                    <div className="mt-0.5 font-medium text-[#E0E2EC] truncate">
                      {roles.standby_uploader?.label || 'None'}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* 3-Column Readiness Summary (Matches /make this real) */}
      <section className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="bg-[#191C23] border border-[#87929A]/15 rounded-xl p-5 flex flex-col justify-between">
          <div>
            <span className="text-xs font-medium text-[#BDC8D1]">Connected Accounts</span>
            <div className="mt-2 flex items-baseline justify-between gap-2">
              <span className="font-display font-bold text-2xl text-[#E0E2EC] font-mono tabular-nums">
                {activeAccounts} / {snapshot.accounts.length} Ready
              </span>
              <span className="text-xs text-[#6EE7B7] font-medium">
                {cooldownAccounts.length > 0
                  ? `${cooldownAccounts.length} resting`
                  : 'All healthy'}
              </span>
            </div>
            <p className="text-xs text-[#BDC8D1] mt-2 leading-relaxed">
              {snapshot.accounts.length === 0
                ? 'Connect at least 1 Telegram account to start copying channels.'
                : 'Ready to read source posts and upload to backup channels.'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('accounts')}
            className="mt-4 text-xs font-semibold text-[#8ED5FF] hover:underline inline-flex items-center gap-1 self-start"
          >
            <span>Manage accounts</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="bg-[#191C23] border border-[#87929A]/15 rounded-xl p-5 flex flex-col justify-between">
          <div>
            <span className="text-xs font-medium text-[#BDC8D1]">Saved Channels</span>
            <div className="mt-2 flex items-baseline justify-between gap-2">
              <span className="font-display font-bold text-2xl text-[#E0E2EC] font-mono tabular-nums">
                {snapshot.channels.length} Channels
              </span>
              <span className="text-xs text-[#BDC8D1]">
                {sources.length} Source · {destinations.length} Dest
              </span>
            </div>
            <p className="text-xs text-[#BDC8D1] mt-2 leading-relaxed">
              {totalVerifiedTransfers.toLocaleString()} verified posts archived across{' '}
              {snapshot.pairs.length} channel pair{snapshot.pairs.length === 1 ? '' : 's'}.
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('channels')}
            className="mt-4 text-xs font-semibold text-[#8ED5FF] hover:underline inline-flex items-center gap-1 self-start"
          >
            <span>View channels</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>

        <div className="bg-[#191C23] border border-[#87929A]/15 rounded-xl p-5 flex flex-col justify-between">
          <div>
            <span className="text-xs font-medium text-[#BDC8D1]">Needs Review</span>
            <div className="mt-2 flex items-baseline justify-between gap-2">
              <span className="font-display font-bold text-2xl text-[#E0E2EC] font-mono tabular-nums">
                {snapshot.uncertain.length} Posts
              </span>
              {snapshot.uncertain.length > 0 ? (
                <span className="px-2 py-0.5 rounded bg-[#3B280E] text-[#FFB95F] text-xs font-semibold">
                  Check before retry
                </span>
              ) : (
                <span className="text-xs text-[#6EE7B7] font-medium">All clear</span>
              )}
            </div>
            <p className="text-xs text-[#BDC8D1] mt-2 leading-relaxed">
              {snapshot.uncertain.length > 0
                ? 'Interrupted mid-upload; verify before resending to avoid duplicates.'
                : 'No interrupted transfers waiting for confirmation.'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigate('channels')}
            className="mt-4 text-xs font-semibold text-[#8ED5FF] hover:underline inline-flex items-center gap-1 self-start"
          >
            <span>Review posts</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </button>
        </div>
      </section>

      {/* Saved Backup Progress & Catch-Up Sync */}
      <section className="bg-[#191C23] border border-[#87929A]/20 rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#87929A]/15 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#E0E2EC]">
              Backup Progress &amp; Catch-Up Sync
            </h2>
            <p className="text-xs text-[#BDC8D1] mt-0.5">
              Resume in-progress transfers or check completed backup channels for new source posts.
            </p>
          </div>
        </div>

        {snapshot.pairs.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-[#BDC8D1]">
            No transfer history recorded yet. Start your first backup above or import an existing{' '}
            <span className="font-mono text-[#E0E2EC]">tele_manager.db</span>.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#87929A]/15 bg-[#1D2027] text-xs font-medium text-[#BDC8D1]">
                  <th className="py-3 px-6">Channel Pair</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Cursor</th>
                  <th className="py-3 px-4 text-right">Verified</th>
                  <th className="py-3 px-4 text-right">Relayed</th>
                  <th className="py-3 px-6 text-right">Catch-Up Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#87929A]/10 text-sm">
                {snapshot.pairs.map((pair) => {
                  const key = `${pair.source_id}:${pair.dest_id}`;
                  const check = catchupChecks[key];
                  return (
                    <tr key={key} className="hover:bg-[#1D2027]/60 transition-colors">
                      <td className="py-3.5 px-6">
                        <div className="font-medium text-[#E0E2EC] flex items-center gap-1.5 flex-wrap">
                          <span>{pair.source_title}</span>
                          <ArrowRight className="w-3.5 h-3.5 text-[#BDC8D1] shrink-0" />
                          <span>{pair.dest_title}</span>
                        </div>
                        <div className="mt-0.5 text-xs text-[#BDC8D1]">
                          {pair.associated_list_title
                            ? `Linked list: ${pair.associated_list_title}`
                            : 'No linked list channel'}
                          {check && (
                            <>
                              {' · '}
                              <span className="text-[#8ED5FF] font-medium">
                                {check.estimated_new_messages > 0
                                  ? `~${check.estimated_new_messages.toLocaleString()} new post(s) found`
                                  : 'Up to date'}
                              </span>
                            </>
                          )}
                        </div>
                      </td>
                      <td className="py-3.5 px-4 whitespace-nowrap">
                        {pair.uncertain_count > 0 ? (
                          <span className="text-xs font-medium text-[#FFB95F]">
                            {pair.uncertain_count} uncertain
                          </span>
                        ) : pair.dest_completed ? (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-[#6EE7B7]">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Completed
                          </span>
                        ) : (
                          <span className="text-xs font-medium text-[#BDC8D1]">In Progress</span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#BDC8D1]">
                        #{pair.last_scanned_id.toLocaleString()}
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#E0E2EC] font-medium">
                        {pair.completed_count.toLocaleString()}
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#BDC8D1]">
                        {pair.relayed_count.toLocaleString()}
                      </td>
                      <td className="py-3.5 px-6 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleCheckCatchUp(pair.source_id, pair.dest_id)}
                            disabled={catchupLoading === key}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#E0E2EC] bg-[#272A31] hover:bg-[#32353C] border border-[#87929A]/20 rounded-lg transition-colors whitespace-nowrap"
                          >
                            <RefreshCw
                              className={`w-3.5 h-3.5 ${
                                catchupLoading === key ? 'animate-spin' : ''
                              }`}
                            />
                            Check Updates
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRunCatchUp(pair.source_id, pair.dest_id)}
                            disabled={jobBusy}
                            className="px-2.5 py-1.5 text-xs font-semibold text-[#002B3D] bg-[#38BDF8] hover:bg-[#8ED5FF] rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
                          >
                            Sync Now
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
