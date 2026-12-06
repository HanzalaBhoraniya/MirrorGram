import { useEffect, useState } from 'react';
import { Play, RefreshCw, ShieldCheck, Upload, UserPlus, ArrowRight, CheckCircle2 } from 'lucide-react';
import type { DashboardSnapshot, RoleDiscoveryResult } from '../types.ts';
import { api } from '../lib/api.ts';
import { LiveJobMonitor } from './LiveJobMonitor.tsx';

interface OverviewWorkspaceProps {
  snapshot: DashboardSnapshot;
  onRefresh: () => Promise<void>;
  onOpenAddAccount: () => void;
  onTriggerDbImport: () => void;
  onNavigate: (tab: 'overview' | 'accounts' | 'channels' | 'catalogs' | 'rebrand') => void;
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
  const destinations = snapshot.channels.filter((c) => c.channel_type === 'destination' && !c.is_list);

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
    if (!sourceId && sources[0]) setSourceId(sources[0].channel_id);
  }, [sources, sourceId]);

  useEffect(() => {
    if (!destId && destinations[0]) setDestId(destinations[0].channel_id);
  }, [destinations, destId]);

  const activeAccounts = snapshot.accounts.filter((a) => a.account_status === 'active').length;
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
        <section className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl p-6">
          <h2 className="text-lg font-semibold text-[#F1F6FC]">Welcome to MirrorGram</h2>
          <p className="mt-1.5 text-sm text-[#A3B1C2] max-w-2xl leading-relaxed">
            Manage channel backups, protected-content relays, visual PDF catalogs, and caption
            rebranding right on your device. Start fresh by connecting a Telegram account, or import
            your existing <span className="font-mono text-[#DCE7F2]">tele_manager.db</span> file to
            bring over all saved sessions, channels, and progress.
          </p>
          <div className="mt-5 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={onOpenAddAccount}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <UserPlus className="w-4 h-4" />
              Connect First Account
            </button>
            <button
              type="button"
              onClick={onTriggerDbImport}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-4 h-4" />
              Import tele_manager.db
            </button>
          </div>
        </section>
      )}

      {/* 4-Column Key Metrics Strip */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl p-5">
          <div className="text-xs font-medium text-[#728197]">Connected Accounts</div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span className="text-2xl font-semibold font-mono tabular-nums text-[#F1F6FC]">
              {snapshot.accounts.length}
            </span>
            <span className="text-xs text-[#728197] whitespace-nowrap">
              {activeAccounts} active
            </span>
          </div>
        </div>
        <div className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl p-5">
          <div className="text-xs font-medium text-[#728197]">Saved Channels</div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span className="text-2xl font-semibold font-mono tabular-nums text-[#F1F6FC]">
              {snapshot.channels.length}
            </span>
            <span className="text-xs text-[#728197] whitespace-nowrap">
              {sources.length} src · {destinations.length} dst
            </span>
          </div>
        </div>
        <div className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl p-5">
          <div className="text-xs font-medium text-[#728197]">Verified Transfers</div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span className="text-2xl font-semibold font-mono tabular-nums text-[#F1F6FC]">
              {totalVerifiedTransfers.toLocaleString()}
            </span>
            <span className="text-xs text-[#728197] whitespace-nowrap">
              {snapshot.pairs.filter((p) => p.dest_completed).length} completed
            </span>
          </div>
        </div>
        <div className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl p-5">
          <div className="text-xs font-medium text-[#728197]">Uncertain Transfers</div>
          <div className="mt-2 flex items-baseline justify-between gap-2">
            <span
              className={`text-2xl font-semibold font-mono tabular-nums ${
                snapshot.uncertain.length > 0 ? 'text-amber-400' : 'text-[#F1F6FC]'
              }`}
            >
              {snapshot.uncertain.length}
            </span>
            {snapshot.uncertain.length > 0 ? (
              <button
                type="button"
                onClick={() => onNavigate('channels')}
                className="text-xs font-medium text-[#38BDF8] hover:underline whitespace-nowrap"
              >
                Review queue
              </button>
            ) : (
              <span className="text-xs text-emerald-400 whitespace-nowrap">All clear</span>
            )}
          </div>
        </div>
      </section>

      {/* Live Job Monitor */}
      <LiveJobMonitor job={snapshot.job} onNotify={onNotify} />

      {/* Smart Backup Launcher */}
      <section className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <h2 className="text-base font-semibold text-[#F1F6FC]">Start a Backup Job</h2>
            <p className="mt-0.5 text-sm text-[#A3B1C2]">
              Automatically assigns direct forwarding, protected-content relay, and standby upload
              failover from your verified account permissions.
            </p>
          </div>
          {snapshot.rebrand.enabled && (
            <button
              type="button"
              onClick={() => onNavigate('rebrand')}
              className="text-xs font-medium text-[#38BDF8] hover:underline whitespace-nowrap shrink-0"
            >
              Rebranding active (Mode {snapshot.rebrand.thumbnail_mode})
            </button>
          )}
        </div>

        {sources.length === 0 || destinations.length === 0 ? (
          <div className="mt-5 pt-5 border-t border-[#1E2B3A] flex flex-wrap items-center justify-between gap-4">
            <p className="text-sm text-[#A3B1C2]">
              Register at least one Source channel and one Destination channel to start a backup.
            </p>
            <button
              type="button"
              onClick={() => onNavigate('channels')}
              className="px-4 py-2 text-xs font-medium text-[#5BDCFF] bg-[#16C6F3]/10 hover:bg-[#16C6F3]/20 border border-[#16C6F3]/25 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              Manage Channels
            </button>
          </div>
        ) : (
          <div className="mt-5 space-y-5">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                  Source Channel (Read From)
                </label>
                <select
                  value={sourceId}
                  onChange={(e) => {
                    setSourceId(e.target.value);
                    setRoles(null);
                  }}
                  className="w-full h-10 px-3 text-sm bg-[#0B121B] border border-[#293A4D] rounded-lg text-[#F1F6FC] focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                >
                  {sources.map((s) => (
                    <option key={s.channel_id} value={s.channel_id}>
                      {s.title} ({s.channel_id})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-[#A3B1C2] mb-1.5">
                  Destination Channel (Backup Into)
                </label>
                <select
                  value={destId}
                  onChange={(e) => {
                    setDestId(e.target.value);
                    setRoles(null);
                  }}
                  className="w-full h-10 px-3 text-sm bg-[#0B121B] border border-[#293A4D] rounded-lg text-[#F1F6FC] focus:outline-none focus:ring-2 focus:ring-[#16C6F3]/30 focus:border-[#16C6F3]"
                >
                  {destinations.map((d) => (
                    <option key={d.channel_id} value={d.channel_id}>
                      {d.title} {d.is_completed ? '(Completed)' : ''} ({d.channel_id})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="button"
                onClick={handleStartBackup}
                disabled={jobBusy || starting}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <Play className="w-4 h-4" />
                {starting ? 'Starting...' : 'Start Backup'}
              </button>
              <button
                type="button"
                onClick={handleProbeRoles}
                disabled={probing}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <ShieldCheck className="w-4 h-4" />
                {probing ? 'Checking Roles...' : 'Preview Smart Roles'}
              </button>
            </div>

            {roles && (
              <div className="pt-4 border-t border-[#1E2B3A]">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#A3B1C2] mb-3">
                  <span>
                    Strategy:{' '}
                    <strong className="text-[#F1F6FC]">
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
                    <strong className="text-[#F1F6FC]">
                      {roles.restricted_channel ? 'Yes (Copy-Restricted)' : 'No'}
                    </strong>
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-sm">
                  <div className="py-2.5 px-3 bg-[#0B121B] border border-[#1E2B3A] rounded-lg">
                    <div className="text-xs text-[#728197]">Direct Forwarder</div>
                    <div className="mt-0.5 font-medium text-[#F1F6FC] truncate">
                      {roles.forwarder?.label || 'Not assigned'}
                    </div>
                  </div>
                  <div className="py-2.5 px-3 bg-[#0B121B] border border-[#1E2B3A] rounded-lg">
                    <div className="text-xs text-[#728197]">Downloader</div>
                    <div className="mt-0.5 font-medium text-[#F1F6FC] truncate">
                      {roles.downloader?.label || 'Not assigned'}
                    </div>
                  </div>
                  <div className="py-2.5 px-3 bg-[#0B121B] border border-[#1E2B3A] rounded-lg">
                    <div className="text-xs text-[#728197]">Relay Uploader</div>
                    <div className="mt-0.5 font-medium text-[#F1F6FC] truncate">
                      {roles.uploader?.label || 'Not assigned'}
                    </div>
                  </div>
                  <div className="py-2.5 px-3 bg-[#0B121B] border border-[#1E2B3A] rounded-lg">
                    <div className="text-xs text-[#728197]">Failover Standby</div>
                    <div className="mt-0.5 font-medium text-[#F1F6FC] truncate">
                      {roles.standby_uploader?.label || 'None'}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Saved Backup Progress & Catch-Up Sync */}
      <section className="bg-[#0E1520] border border-[#1E2B3A] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#1E2B3A] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#F1F6FC]">
              Backup Progress &amp; Catch-Up Sync
            </h2>
            <p className="text-xs text-[#728197] mt-0.5">
              Resume in-progress transfers or check completed backup channels for new source posts.
            </p>
          </div>
        </div>

        {snapshot.pairs.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-[#728197]">
            No transfer history recorded yet. Start your first backup above or import an existing{' '}
            <span className="font-mono text-[#DCE7F2]">tele_manager.db</span>.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#1E2B3A] bg-[#111B28]/80 text-xs font-medium text-[#8F9FB2]">
                  <th className="py-3 px-6">Channel Pair</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Cursor</th>
                  <th className="py-3 px-4 text-right">Verified</th>
                  <th className="py-3 px-4 text-right">Relayed</th>
                  <th className="py-3 px-6 text-right">Catch-Up Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#182330] text-sm">
                {snapshot.pairs.map((pair) => {
                  const key = `${pair.source_id}:${pair.dest_id}`;
                  const check = catchupChecks[key];
                  return (
                    <tr key={key} className="hover:bg-[#141F2D]/60 transition-colors">
                      <td className="py-3.5 px-6">
                        <div className="font-medium text-[#F1F6FC] flex items-center gap-1.5 flex-wrap">
                          <span>{pair.source_title}</span>
                          <ArrowRight className="w-3.5 h-3.5 text-[#728197] shrink-0" />
                          <span>{pair.dest_title}</span>
                        </div>
                        <div className="mt-0.5 text-xs text-[#728197]">
                          {pair.associated_list_title
                            ? `Linked list: ${pair.associated_list_title}`
                            : 'No linked list channel'}
                          {check && (
                            <>
                              {' · '}
                              <span className="text-[#38BDF8] font-medium">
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
                          <span className="text-xs font-medium text-amber-400">
                            {pair.uncertain_count} uncertain
                          </span>
                        ) : pair.dest_completed ? (
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-400">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            Completed
                          </span>
                        ) : (
                          <span className="text-xs font-medium text-[#A3B1C2]">In Progress</span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#A3B1C2]">
                        #{pair.last_scanned_id.toLocaleString()}
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#F1F6FC] font-medium">
                        {pair.completed_count.toLocaleString()}
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#A3B1C2]">
                        {pair.relayed_count.toLocaleString()}
                      </td>
                      <td className="py-3.5 px-6 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleCheckCatchUp(pair.source_id, pair.dest_id)}
                            disabled={catchupLoading === key}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#DCE7F2] bg-[#141F2D] hover:bg-[#1A283A] border border-[#293A4D] rounded-lg transition-colors whitespace-nowrap"
                          >
                            <RefreshCw
                              className={`w-3.5 h-3.5 ${catchupLoading === key ? 'animate-spin' : ''}`}
                            />
                            Check Updates
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRunCatchUp(pair.source_id, pair.dest_id)}
                            disabled={jobBusy}
                            className="px-2.5 py-1.5 text-xs font-medium text-[#04131C] bg-[#16C6F3] hover:bg-[#0AA4D2] rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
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
