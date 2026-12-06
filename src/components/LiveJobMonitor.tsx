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
      ? 'text-sky-700'
      : job.status === 'stopping'
        ? 'text-amber-700'
        : job.status === 'completed'
          ? 'text-emerald-700'
          : job.status === 'paused_uncertain'
            ? 'text-amber-700'
            : job.status === 'failed'
              ? 'text-red-700'
              : 'text-slate-500';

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
    <section className="bg-white border border-slate-200 rounded-xl p-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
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
          <h3 className="mt-1 text-base font-semibold text-slate-900 truncate">{job.title}</h3>
          <p className="mt-0.5 text-sm text-slate-600">{job.action}</p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {isRunning && (
            <button
              type="button"
              onClick={handleStop}
              disabled={stopping || job.status === 'stopping'}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <Square className="w-3.5 h-3.5" />
              {job.status === 'stopping' ? 'Stopping...' : 'Stop Safely'}
            </button>
          )}
          <button
            type="button"
            onClick={() => setShowLogs((v) => !v)}
            className="inline-flex items-center gap-1 px-3 py-2 text-xs font-medium text-slate-600 hover:text-slate-900 border border-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
          >
            Activity Log ({job.logs.length})
            {showLogs ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </button>
        </div>
      </div>

      {/* FloodWait Pacing Banner */}
      {floodLeftSec > 0 && (
        <div className="mt-4 flex items-center justify-between gap-3 px-4 py-2.5 bg-amber-50 border border-amber-200 rounded-lg text-sm text-amber-900">
          <div className="flex items-center gap-2">
            <Clock className="w-4 h-4 text-amber-700 shrink-0" />
            <span>{job.flood_label || 'Telegram rate limit cooldown active'}</span>
          </div>
          <span className="font-mono tabular-nums font-semibold shrink-0">
            Resuming in {floodLeftSec}s
          </span>
        </div>
      )}

      {/* Error / Uncertain Alert */}
      {job.error && (job.status === 'failed' || job.status === 'paused_uncertain') && (
        <div className="mt-4 flex items-start gap-2.5 px-4 py-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-800">
          <ShieldAlert className="w-4 h-4 mt-0.5 text-red-600 shrink-0" />
          <span>{job.error}</span>
        </div>
      )}

      {/* Overall Progress Bar */}
      {(overallPct !== null || job.overall_done > 0) && (
        <div className="mt-4">
          <div className="flex items-center justify-between text-xs text-slate-600 mb-1.5">
            <span>Overall Progress</span>
            <span className="font-mono tabular-nums font-medium text-slate-900">
              {job.overall_done.toLocaleString()}
              {job.overall_total ? ` / ${job.overall_total.toLocaleString()} (${overallPct}%)` : ' processed'}
            </span>
          </div>
          <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
            <div
              className="h-full bg-sky-600 transition-all duration-300"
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
        <div className="mt-4 pt-4 border-t border-slate-100 grid grid-cols-2 sm:grid-cols-4 gap-4 text-sm">
          <div>
            <div className="text-xs text-slate-500">Direct Forwarded</div>
            <div className="mt-0.5 font-mono tabular-nums font-semibold text-slate-900">
              {job.forwarded_count.toLocaleString()}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Relayed Media</div>
            <div className="mt-0.5 font-mono tabular-nums font-semibold text-slate-900">
              {job.relayed_count.toLocaleString()}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">
              {job.wall_active ? 'Protected Wall' : 'Protected Done'}
            </div>
            <div className="mt-0.5 font-mono tabular-nums font-semibold text-slate-900">
              {job.wall_active
                ? `${job.wall_done.toLocaleString()} / ${job.wall_total.toLocaleString()}`
                : job.protected_done.toLocaleString()}
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">Rate-Limit Waits</div>
            <div className="mt-0.5 font-mono tabular-nums font-semibold text-slate-900">
              {job.flood_count}
              {job.flood_seconds_total > 0 ? ` (${job.flood_seconds_total}s)` : ''}
            </div>
          </div>
        </div>
      )}

      {/* Live Download / Upload Speed Bars */}
      {(job.download_progress?.active || job.upload_progress?.active) && (
        <div className="mt-4 pt-4 border-t border-slate-100 space-y-3">
          {job.download_progress?.active && (
            <TransferBar
              icon={<ArrowDown className="w-3.5 h-3.5 text-sky-600" />}
              direction="Downloading"
              data={job.download_progress}
            />
          )}
          {job.upload_progress?.active && (
            <TransferBar
              icon={<ArrowUp className="w-3.5 h-3.5 text-emerald-600" />}
              direction="Uploading"
              data={job.upload_progress}
            />
          )}
        </div>
      )}

      {/* Activity Feed */}
      {showLogs && job.logs.length > 0 && (
        <div className="mt-4 pt-4 border-t border-slate-100">
          <div className="max-h-44 overflow-y-auto space-y-1.5 font-mono text-xs">
            {[...job.logs].reverse().map((entry) => {
              const color =
                entry.level === 'error'
                  ? 'text-red-700'
                  : entry.level === 'warn'
                    ? 'text-amber-700'
                    : entry.level === 'success'
                      ? 'text-emerald-700'
                      : 'text-slate-600';
              return (
                <div key={entry.id} className="flex items-start gap-2.5 leading-relaxed">
                  <span className="text-slate-400 tabular-nums shrink-0">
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
          <span className="font-medium text-slate-900">{direction}</span>
          <span className="text-slate-500 truncate max-w-[260px]">
            {data.label} · {data.file_name}
          </span>
        </div>
        <div className="font-mono tabular-nums text-slate-700 shrink-0">
          {pct}% · {formatBytes(data.bytes_done)} / {formatBytes(data.bytes_total)} ·{' '}
          {data.speed_mib_s.toFixed(1)} MB/s now · {data.avg_speed_mib_s.toFixed(1)} MB/s avg
        </div>
      </div>
      <div className="h-1.5 bg-slate-100 rounded-full overflow-hidden">
        <div className="h-full bg-sky-600 transition-all duration-200" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}
