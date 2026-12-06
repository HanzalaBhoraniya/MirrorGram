import { useEffect, useState } from 'react';
import { Square, ChevronDown, ChevronUp, Clock, ArrowDown, ArrowUp, ShieldAlert } from 'lucide-react';
import type { ActiveJobState } from '../types.ts';
import { api, formatBytes, formatDurationMs } from '../lib/api.ts';

interface LiveJobMonitorProps {
  job: ActiveJobState;
  compact?: boolean;
  onNotify: (kind: 'success' | 'error' | 'info', msg: string) => void;
}

export function LiveJobMonitor({ job, compact = false, onNotify }: LiveJobMonitorProps) {
  const [now, setNow] = useState(Date.now());
  const [showLogs, setShowLogs] = useState(!compact);
  const [stopping, setStopping] = useState(false);

  const isRunning = job.status === 'running' || job.status === 'stopping';

  useEffect(() => {
    if (!isRunning && !job.flood_wait_until) return;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [isRunning, job.flood_wait_until]);

  if (job.status === 'idle' && compact) return null;

  const elapsedMs = job.started_at ? (job.finished_at || now) - job.started_at : 0;
  const floodLeftSec =
    job.flood_wait_until && job.flood_wait_until > now
      ? Math.ceil((job.flood_wait_until - now) / 1000)
      : 0;

  const overallPct =
    job.overall_total && job.overall_total > 0
      ? Math.min(100, Math.round((job.overall_done / job.overall_total) * 100))
      : null;

  const handleStop = async () => {
    setStopping(true);
    try {
      await api.stopJob();
      onNotify('info', 'Stop requested. Finishing the active transfer safely.');
    } catch (err) {
      onNotify('error', err instanceof Error ? err.message : 'Failed to stop job');
    } finally {
      setStopping(false);
    }
  };

  const statusTone =
    job.status === 'running'
      ? 'text-[#6AB2F2]'
      : job.status === 'stopping'
        ? 'text-amber-400'
        : job.status === 'completed'
          ? 'text-emerald-400'
          : job.status === 'paused_uncertain'
            ? 'text-amber-400'
            : job.status === 'failed'
              ? 'text-red-400'
              : 'text-[#7F91A4]';

  const statusLabel =
    job.status === 'running'
      ? 'Running'
      : job.status === 'stopping'
        ? 'Stopping Safely'
        : job.status === 'completed'
          ? 'Completed'
          : job.status === 'paused_uncertain'
            ? 'Paused — Review Needed'
            : job.status === 'failed'
              ? 'Error'
              : 'Idle';

  return (
    <section className="bg-[#17212B] border border-[#232E3C] rounded-xl p-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-xs text-[#7F91A4]">
            <span className={`font-semibold ${statusTone}`}>{statusLabel}</span>
            <span aria-hidden="true">·</span>
            <span>{job.phase}</span>
            {job.started_at && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">{formatDurationMs(elapsedMs)}</span>
              </>
            )}
          </div>
          <h3 className="mt-1 text-base font-semibold text-[#F5F5F5] truncate">{job.title}</h3>
          <p className="mt-0.5 text-sm text-[#A8B7C5]">{job.action}</p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isRunning && (
            <button
              type="button"
              onClick={handleStop}
              disabled={stopping || job.status === 'stopping'}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-red-300 bg-red-500/15 hover:bg-red-500/25 border border-red-500/35 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Square className="w-3.5 h-3.5" />
              {job.status === 'stopping' ? 'Stopping...' : 'Stop Safely'}
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowLogs((v) => !v)}
            className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium text-[#A8B7C5] hover:text-[#F5F5F5] bg-[#202B36] hover:bg-[#283544] border border-[#2B3948] rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            Activity Log ({job.logs.length})
            {showLogs ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* FloodWait Pacing Banner */}
      {floodLeftSec > 0 && (
        <div className="mt-4 flex items-center justify-between gap-3 px-4 py-2.5 bg-amber-500/10 border border-amber-500/30 rounded-lg text-sm text-amber-200">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-amber-400 shrink-0" />
            <span>{job.flood_label || 'Telegram rate limit cooldown active'}</span>
          </div>
          <span className="font-mono tabular-nums font-semibold shrink-0">
            Resuming in {floodLeftSec}s
          </span>
        </div>
      )}

      {/* Error / Uncertain Alert */}
      {job.error && (job.status === 'failed' || job.status === 'paused_uncertain') && (
        <div className="mt-4 flex items-start gap-2.5 px-4 py-3 bg-red-500/10 border border-red-500/30 rounded-lg text-sm text-red-200">
          <ShieldAlert className="w-4 h-4 mt-0.5 text-red-400 shrink-0" />
          <span>{job.error}</span>
        </div>
      )}

      {/* Overall Progress Bar */}
      {(overallPct !== null || job.overall_done > 0) && (
        <div className="mt-4">
          <div className="flex items-center justify-between text-xs text-[#A8B7C5] mb-1.5">
            <span>Overall Progress</span>
            <span className="font-mono tabular-nums font-medium text-[#F5F5F5]">
              {job.overall_done.toLocaleString()}
              {job.overall_total ? ` / ${job.overall_total.toLocaleString()} (${overallPct}%)` : ' processed'}
            </span>
          </div>
          <div className="h-2 bg-[#0E1621] rounded-full overflow-hidden">
            <div
              className="h-full bg-[#3390EC] transition-all duration-300"
              style={{ width: `${overallPct !== null ? overallPct : isRunning ? 35 : 100}%` }}
            />
          </div>
        </div>
      )}

      {/* Live Transfer Counters */}
      {(job.forwarded_count > 0 ||
        job.relayed_count > 0 ||
        job.protected_done > 0 ||
        job.flood_count > 0 ||
        job.wall_active) && (
        <div className="mt-4 pt-4 border-t border-[#232E3C] grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
          <div>
            <div className="text-xs text-[#7F91A4]">Direct Forwarded</div>
            <div className="mt-0.5 font-mono tabular-nums font-semibold text-[#F5F5F5]">
              {job.forwarded_count.toLocaleString()}
            </div>
          </div>
          <div>
            <div className="text-xs text-[#7F91A4]">Relayed Media</div>
            <div className="mt-0.5 font-mono tabular-nums font-semibold text-[#F5F5F5]">
              {job.relayed_count.toLocaleString()}
            </div>
          </div>
          <div>
            <div className="text-xs text-[#7F91A4]">
              {job.wall_active ? 'Protected Wall' : 'Protected Done'}
            </div>
            <div className="mt-0.5 font-mono tabular-nums font-semibold text-[#F5F5F5]">
              {job.wall_active
                ? `${job.wall_done.toLocaleString()} / ${job.wall_total.toLocaleString()}`
                : job.protected_done.toLocaleString()}
            </div>
          </div>
          <div>
            <div className="text-xs text-[#7F91A4]">Rate-Limit Waits</div>
            <div className="mt-0.5 font-mono tabular-nums font-semibold text-[#F5F5F5]">
              {job.flood_count}
              {job.flood_seconds_total > 0 ? ` (${job.flood_seconds_total}s)` : ''}
            </div>
          </div>
        </div>
      )}

      {/* Live Download / Upload Speed Bars */}
      {(job.download_progress?.active || job.upload_progress?.active) && (
        <div className="mt-4 pt-4 border-t border-[#232E3C] space-y-3">
          {job.download_progress?.active && (
            <TransferBar
              icon={<ArrowDown className="w-3.5 h-3.5 text-[#6AB2F2]" />}
              direction="Downloading"
              data={job.download_progress}
            />
          )}
          {job.upload_progress?.active && (
            <TransferBar
              icon={<ArrowUp className="w-3.5 h-3.5 text-emerald-400" />}
              direction="Uploading"
              data={job.upload_progress}
            />
          )}
        </div>
      )}

      {/* Activity Feed */}
      {showLogs && job.logs.length > 0 && (
        <div className="mt-4 pt-4 border-t border-[#232E3C]">
          <div className="max-h-44 overflow-y-auto space-y-1.5 font-mono text-xs bg-[#0E1621] border border-[#232E3C] rounded-lg p-3">
            {[...job.logs].reverse().map((entry) => {
              const color =
                entry.level === 'error'
                  ? 'text-red-400'
                  : entry.level === 'warn'
                    ? 'text-amber-400'
                    : entry.level === 'success'
                      ? 'text-emerald-400'
                      : 'text-[#A8B7C5]';
              return (
                <div key={entry.id} className="flex items-start gap-2.5 leading-relaxed">
                  <span className="text-[#64778A] tabular-nums shrink-0">
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </span>
                  <span className={color}>{entry.message}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}

function TransferBar({
  icon,
  direction,
  data,
}: {
  icon: React.ReactNode;
  direction: string;
  data: {
    label: string;
    file_name: string;
    bytes_done: number;
    bytes_total: number;
    speed_mib_s: number;
    avg_speed_mib_s: number;
  };
}) {
  const pct =
    data.bytes_total > 0 ? Math.min(100, Math.round((data.bytes_done / data.bytes_total) * 100)) : 0;
  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs mb-1">
        <div className="flex items-center gap-1.5 min-w-0">
          {icon}
          <span className="font-medium text-[#F5F5F5]">{direction}</span>
          <span className="text-[#7F91A4] truncate max-w-[260px]">
            {data.label} · {data.file_name}
          </span>
        </div>
        <div className="font-mono tabular-nums text-[#A8B7C5] shrink-0">
          {pct}% · {formatBytes(data.bytes_done)} / {formatBytes(data.bytes_total)} ·{' '}
          {data.speed_mib_s.toFixed(1)} MB/s now · {data.avg_speed_mib_s.toFixed(1)} MB/s avg
        </div>
      </div>
      <div className="h-1.5 bg-[#0E1621] rounded-full overflow-hidden">
        <div className="h-full bg-[#3390EC] transition-all duration-200" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
