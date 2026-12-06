import { useEffect, useState } from 'react';
import { Play, RefreshCw, ShieldCheck, Upload, UserPlus, ArrowRight, CheckCircle2 } from 'lucide-react';
import type { DashboardSnapshot, RoleDiscoveryResult } from '../types.ts';
import { api, formatBytes } from '../lib/api.ts';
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
  const jobProgress = snapshot.job.overall_total && snapshot.job.overall_total > 0
    ? Math.min(100, Math.round((snapshot.job.overall_done / snapshot.job.overall_total) * 100))
    : snapshot.job.status === 'completed'
      ? 100
      : 0;
  const workspaceState = jobBusy
    ? 'IN PROGRESS'
    : snapshot.job.status === 'paused_uncertain'
      ? 'REVIEW NEEDED'
      : snapshot.job.status === 'failed'
        ? 'ATTENTION'
        : 'READY';
  const workspaceStateClass = jobBusy
    ? 'is-active'
    : snapshot.job.status === 'failed' || snapshot.job.status === 'paused_uncertain'
      ? 'is-warning'
      : '';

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
      <section className="overview-hero">
        <div>
          <div className="overview-kicker">
            <span className="live-dot" /> Private by design · local first
          </div>
          <h2 className="overview-hero-title">
            Your Telegram archive,<br /><span>in your hands.</span>
          </h2>
          <p className="overview-hero-copy">
            Back up channels, keep every transfer resumable, and build clean visual catalogs — all
            from a workspace on your own device.
          </p>
          <div className="overview-trust-row">
            <span><CheckCircle2 /> No cloud storage</span>
            <span><CheckCircle2 /> Multi-account ready</span>
            <span><CheckCircle2 /> Resumable jobs</span>
          </div>
        </div>

        <div className="overview-console" aria-label="Local workspace status">
          <div className="console-topbar">
            <span className="console-window-dots" aria-hidden="true"><i /><i /><i /></span>
            <span>mirrorgram / workspace</span>
            <span className="hero-local-pill"><span className="live-dot" />Local</span>
          </div>
          <div className="console-job">
            <div className="console-job-heading">
              <div>
                <span className="console-eyebrow">Workspace status</span>
                <div className="console-job-title">
                  {jobBusy
                    ? snapshot.job.title
                    : snapshot.job.status === 'paused_uncertain'
                      ? 'Review transfer queue'
                      : snapshot.job.status === 'failed'
                        ? 'Last job needs attention'
                        : snapshot.job.status === 'completed'
                          ? 'Backup complete'
                          : 'Ready to back up'}
                </div>
              </div>
              <span className={`console-state ${workspaceStateClass}`}>{workspaceState}</span>
            </div>
            <div className="console-meta-row">
              <span>{jobBusy ? snapshot.job.phase : 'Verified transfers'}</span>
              <strong>
                {jobBusy && snapshot.job.overall_total
                  ? `${snapshot.job.overall_done.toLocaleString()} / ${snapshot.job.overall_total.toLocaleString()}`
                  : totalVerifiedTransfers.toLocaleString()}
              </strong>
            </div>
            <div
              className="console-progress-track"
              role="progressbar"
              aria-label={`Workspace progress ${jobProgress}%`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={jobProgress}
            >
              <div className="console-progress-fill" style={{ width: `${jobProgress}%` }} />
            </div>
          </div>
          <div className="console-stat-row">
            <div className="console-stat">
              <span>Accounts</span>
              <strong>{snapshot.accounts.length}</strong>
              <small>{activeAccounts} active</small>
            </div>
            <div className="console-stat">
              <span>Channels</span>
              <strong>{snapshot.channels.length}</strong>
              <small>saved locally</small>
            </div>
          </div>
          <div className="console-footer">
            <span>Local database · {formatBytes(snapshot.db_stats.size_bytes)}</span>
            <strong>{snapshot.db_stats.integrity?.toLowerCase() === 'ok' ? 'INTEGRITY OK' : 'CHECK NEEDED'}</strong>
          </div>
        </div>
      </section>

      {/* Zero-State Getting Started Card */}
      {snapshot.accounts.length === 0 && (
        <section className="bg-[#17212B] border border-[#232E3C] rounded-xl p-6">
          <h2 className="text-lg font-semibold text-[#F5F5F5]">
            Welcome to MirrorGram
          </h2>
          <p className="mt-1.5 text-sm text-[#A8B7C5] max-w-2xl">
            Manage channel backups, protected-content relays, visual PDF catalogs, and caption
            rebranding right on your computer. Start fresh by connecting a Telegram account, or
            import your existing <span className="font-mono text-[#E2EBF3]">tele_manager.db</span>{' '}
            file to bring over all saved sessions, channels, and progress.
          </p>
          <div className="mt-5 flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={onOpenAddAccount}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-white bg-[#3390EC] hover:bg-[#2A7ED0] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <UserPlus className="w-4 h-4" />
              Connect First Account
            </button>
            <button
              type="button"
              onClick={onTriggerDbImport}
              className="inline-flex items-center gap-2 px-4 py-2.5 text-sm font-medium text-[#E2EBF3] bg-[#202B36] hover:bg-[#283544] border border-[#2B3948] rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Upload className="w-4 h-4" />
              Import tele_manager.db
            </button>
          </div>
        </section>
      )}

      {/* 4-Column Key Metrics Strip */}
      <section className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-[#17212B] border border-[#232E3C] rounded-xl p-5">
          <div className="text-xs font-medium text-[#7F91A4]">Connected Accounts</div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-semibold font-mono tabular-nums text-[#F5F5F5]">
              {snapshot.accounts.length}
            </span>
            <span className="text-xs text-[#7F91A4]">
              {activeAccounts} active
            </span>
          </div>
        </div>
        <div className="bg-[#17212B] border border-[#232E3C] rounded-xl p-5">
          <div className="text-xs font-medium text-[#7F91A4]">Saved Channels</div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-semibold font-mono tabular-nums text-[#F5F5F5]">
              {snapshot.channels.length}
            </span>
            <span className="text-xs text-[#7F91A4]">
              {sources.length} src · {destinations.length} dst
            </span>
          </div>
        </div>
        <div className="bg-[#17212B] border border-[#232E3C] rounded-xl p-5">
          <div className="text-xs font-medium text-[#7F91A4]">Verified Transfers</div>
          <div className="mt-2 flex items-baseline justify-between">
            <span className="text-2xl font-semibold font-mono tabular-nums text-[#F5F5F5]">
              {totalVerifiedTransfers.toLocaleString()}
            </span>
            <span className="text-xs text-[#7F91A4]">
              {snapshot.pairs.filter((p) => p.dest_completed).length} completed
            </span>
          </div>
        </div>
        <div className="bg-[#17212B] border border-[#232E3C] rounded-xl p-5">
          <div className="text-xs font-medium text-[#7F91A4]">Uncertain Transfers</div>
          <div className="mt-2 flex items-baseline justify-between">
            <span
              className={`text-2xl font-semibold font-mono tabular-nums ${
                snapshot.uncertain.length > 0 ? 'text-amber-400' : 'text-[#F5F5F5]'
              }`}
            >
              {snapshot.uncertain.length}
            </span>
            {snapshot.uncertain.length > 0 ? (
              <button
                type="button"
                onClick={() => onNavigate('channels')}
                className="text-xs font-medium text-[#6AB2F2] hover:underline whitespace-nowrap"
              >
                Review queue
              </button>
            ) : (
              <span className="text-xs text-emerald-400">All clear</span>
            )}
          </div>
        </div>
      </section>

      {/* Live Job Monitor */}
      <LiveJobMonitor job={snapshot.job} onNotify={onNotify} />

      {/* Smart Backup Launcher */}
      <section className="bg-[#17212B] border border-[#232E3C] rounded-xl p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-[#F5F5F5]">Start a Backup Job</h2>
            <p className="mt-0.5 text-sm text-[#A8B7C5]">
              Automatically assigns direct forwarding, protected-content relay, and standby upload
              failover from your verified account permissions.
            </p>
          </div>
          {snapshot.rebrand.enabled && (
            <button
              type="button"
              onClick={() => onNavigate('rebrand')}
              className="text-xs font-medium text-[#6AB2F2] hover:underline whitespace-nowrap"
            >
              Rebranding active (Mode {snapshot.rebrand.thumbnail_mode})
            </button>
          )}
        </div>

        {sources.length === 0 || destinations.length === 0 ? (
          <div className="mt-5 py-6 border-t border-[#232E3C] flex flex-wrap items-center justify-between gap-4">
            <p className="text-sm text-[#A8B7C5]">
              Register at least one Source channel and one Destination channel to start a backup.
            </p>
            <button
              type="button"
              onClick={() => onNavigate('channels')}
              className="px-4 py-2 text-sm font-medium text-[#6AB2F2] bg-[#2B5278]/35 hover:bg-[#2B5278]/55 border border-[#3390EC]/30 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              Manage Channels
            </button>
          </div>
        ) : (
          <div className="mt-5 space-y-5">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-medium text-[#A8B7C5] mb-1.5">
                  Source Channel (Read From)
                </label>
                <select
                  value={sourceId}
                  onChange={(e) => {
                    setSourceId(e.target.value);
                    setRoles(null);
                  }}
                  className="w-full h-10 px-3 text-sm bg-[#0E1621] border border-[#2B3948] rounded-lg text-[#F5F5F5] focus:outline-none focus:ring-2 focus:ring-[#3390EC]/30 focus:border-[#3390EC]"
                >
                  {sources.map((s) => (
                    <option key={s.channel_id} value={s.channel_id}>
                      {s.title} ({s.channel_id})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-[#A8B7C5] mb-1.5">
                  Destination Channel (Backup Into)
                </label>
                <select
                  value={destId}
                  onChange={(e) => {
                    setDestId(e.target.value);
                    setRoles(null);
                  }}
                  className="w-full h-10 px-3 text-sm bg-[#0E1621] border border-[#2B3948] rounded-lg text-[#F5F5F5] focus:outline-none focus:ring-2 focus:ring-[#3390EC]/30 focus:border-[#3390EC]"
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
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-white bg-[#3390EC] hover:bg-[#2A7ED0] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <Play className="w-4 h-4" />
                {starting ? 'Starting...' : 'Start Backup'}
              </button>
              <button
                type="button"
                onClick={handleProbeRoles}
                disabled={probing}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium text-[#E2EBF3] bg-[#202B36] hover:bg-[#283544] border border-[#2B3948] rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <ShieldCheck className="w-4 h-4" />
                {probing ? 'Checking Roles...' : 'Preview Smart Roles'}
              </button>
            </div>

            {roles && (
              <div className="pt-4 border-t border-[#232E3C]">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-[#A8B7C5] mb-3">
                  <span>
                    Strategy:{' '}
                    <strong className="text-[#F5F5F5]">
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
                    <strong className="text-[#F5F5F5]">
                      {roles.restricted_channel ? 'Yes (Copy-Restricted)' : 'No'}
                    </strong>
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-sm">
                  <div className="py-2.5 px-3 bg-[#0E1621] border border-[#232E3C] rounded-lg">
                    <div className="text-xs text-[#7F91A4]">Direct Forwarder</div>
                    <div className="mt-0.5 font-medium text-[#F5F5F5]">
                      {roles.forwarder?.label || 'Not assigned'}
                    </div>
                  </div>
                  <div className="py-2.5 px-3 bg-[#0E1621] border border-[#232E3C] rounded-lg">
                    <div className="text-xs text-[#7F91A4]">Downloader</div>
                    <div className="mt-0.5 font-medium text-[#F5F5F5]">
                      {roles.downloader?.label || 'Not assigned'}
                    </div>
                  </div>
                  <div className="py-2.5 px-3 bg-[#0E1621] border border-[#232E3C] rounded-lg">
                    <div className="text-xs text-[#7F91A4]">Relay Uploader</div>
                    <div className="mt-0.5 font-medium text-[#F5F5F5]">
                      {roles.uploader?.label || 'Not assigned'}
                    </div>
                  </div>
                  <div className="py-2.5 px-3 bg-[#0E1621] border border-[#232E3C] rounded-lg">
                    <div className="text-xs text-[#7F91A4]">Failover Standby</div>
                    <div className="mt-0.5 font-medium text-[#F5F5F5]">
                      {roles.standby_uploader?.label || 'None'}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Saved Backup Progress & Catch-Up Sync (Options 5 & 16) */}
      <section className="bg-[#17212B] border border-[#232E3C] rounded-xl overflow-hidden">
        <div className="px-6 py-4 border-b border-[#232E3C] flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-[#F5F5F5]">
              Backup Progress &amp; Catch-Up Sync
            </h2>
            <p className="text-xs text-[#7F91A4] mt-0.5">
              Resume in-progress transfers or check completed backup channels for new source posts.
            </p>
          </div>
        </div>

        {snapshot.pairs.length === 0 ? (
          <div className="px-6 py-10 text-center text-sm text-[#7F91A4]">
            No transfer history recorded yet. Start your first backup above or import an existing{' '}
            <span className="font-mono text-[#E2EBF3]">tele_manager.db</span>.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[#232E3C] bg-[#1E2A36]/70 text-xs font-medium text-[#8E9FAD]">
                  <th className="py-3 px-6">Channel Pair</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-right">Cursor</th>
                  <th className="py-3 px-4 text-right">Verified</th>
                  <th className="py-3 px-4 text-right">Relayed</th>
                  <th className="py-3 px-6 text-right">Catch-Up Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E2A36] text-sm">
                {snapshot.pairs.map((pair) => {
                  const key = `${pair.source_id}:${pair.dest_id}`;
                  const check = catchupChecks[key];
                  return (
                    <tr key={key} className="hover:bg-[#1E2A36]/60 transition-colors">
                      <td className="py-3.5 px-6">
                        <div className="font-medium text-[#F5F5F5] flex items-center gap-1.5 flex-wrap">
                          <span>{pair.source_title}</span>
                          <ArrowRight className="w-3.5 h-3.5 text-[#7F91A4] shrink-0" />
                          <span>{pair.dest_title}</span>
                        </div>
                        <div className="mt-0.5 text-xs text-[#7F91A4]">
                          {pair.associated_list_title
                            ? `Linked list: ${pair.associated_list_title}`
                            : 'No linked list channel'}
                          {check && (
                            <>
                              {' · '}
                              <span className="text-[#6AB2F2] font-medium">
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
                          <span className="text-xs font-medium text-[#A8B7C5]">In Progress</span>
                        )}
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#A8B7C5]">
                        #{pair.last_scanned_id.toLocaleString()}
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#F5F5F5] font-medium">
                        {pair.completed_count.toLocaleString()}
                      </td>
                      <td className="py-3.5 px-4 text-right font-mono tabular-nums text-[#A8B7C5]">
                        {pair.relayed_count.toLocaleString()}
                      </td>
                      <td className="py-3.5 px-6 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => handleCheckCatchUp(pair.source_id, pair.dest_id)}
                            disabled={catchupLoading === key}
                            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[#E2EBF3] bg-[#202B36] hover:bg-[#283544] border border-[#2B3948] rounded-lg transition-colors whitespace-nowrap"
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
                            className="px-2.5 py-1.5 text-xs font-medium text-white bg-[#3390EC] hover:bg-[#2A7ED0] rounded-lg transition-colors whitespace-nowrap disabled:opacity-50"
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
