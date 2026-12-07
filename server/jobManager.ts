import crypto from 'crypto';
import type { ActiveJobState, JobLogEntry } from '../src/types.ts';
import { appendDiagnosticLog } from './paths.ts';

type StateListener = (state: ActiveJobState) => void;

function createIdleJob(): ActiveJobState {
  return {
    id: null,
    type: 'idle',
    status: 'idle',
    title: 'Ready',
    phase: 'Idle',
    action: 'Select a workspace action to begin.',
    started_at: null,
    finished_at: null,
    overall_done: 0,
    overall_total: null,
    forwarded_count: 0,
    relayed_count: 0,
    skipped_count: 0,
    flood_count: 0,
    flood_seconds_total: 0,
    flood_wait_until: null,
    flood_label: '',
    protected_done: 0,
    protected_total: 0,
    wall_active: false,
    wall_done: 0,
    wall_total: 0,
    download_progress: null,
    upload_progress: null,
    error: null,
    result_summary: null,
    logs: [],
  };
}

class JobManager {
  private state: ActiveJobState = createIdleJob();
  private listeners = new Set<StateListener>();
  private abortController: AbortController | null = null;
  private lastEmitTime = 0;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;

  public getState(): ActiveJobState {
    return this.state;
  }

  public isRunning(): boolean {
    return this.state.status === 'running' || this.state.status === 'stopping';
  }

  public subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(immediate = false): void {
    const now = Date.now();
    if (immediate || now - this.lastEmitTime >= 150) {
      if (this.emitTimer) {
        clearTimeout(this.emitTimer);
        this.emitTimer = null;
      }
      this.lastEmitTime = now;
      const snapshot = { ...this.state, logs: [...this.state.logs] };
      for (const listener of this.listeners) {
        try {
          listener(snapshot);
        } catch {
          // ignore broken socket
        }
      }
    } else if (!this.emitTimer) {
      this.emitTimer = setTimeout(() => {
        this.emitTimer = null;
        this.emit(true);
      }, 160);
    }
  }

  public startJob(
    type: ActiveJobState['type'],
    title: string,
    runner: (signal: AbortSignal) => Promise<string | void>
  ): ActiveJobState {
    if (this.isRunning()) {
      throw new Error(`Another job (${this.state.title}) is already running. Stop it first.`);
    }
    const jobId = crypto.randomBytes(6).toString('hex');
    const controller = new AbortController();
    this.abortController = controller;
    this.state = {
      ...createIdleJob(),
      id: jobId,
      type,
      status: 'running',
      title,
      phase: 'Starting',
      action: 'Initializing Telegram connections...',
      started_at: Date.now(),
    };
    this.log('info', `Started job: ${title}`, jobId);
    this.emit(true);

    const signal = controller.signal;
    void (async () => {
      try {
        const summary = await runner(signal);
        if (
          this.state.id === jobId &&
          (this.state.status === 'running' || this.state.status === 'stopping')
        ) {
          const stopped = signal.aborted;
          this.state = {
            ...this.state,
            status: 'completed',
            phase: stopped ? 'Stopped Safely' : 'Completed',
            action: stopped
              ? 'Stopped safely with all verified progress saved.'
              : summary || 'Completed successfully.',
            finished_at: Date.now(),
            flood_wait_until: null,
            download_progress: null,
            upload_progress: null,
            result_summary: summary || (stopped ? 'Stopped safely.' : 'Completed.'),
          };
          this.log('success', this.state.result_summary || 'Job completed.', jobId);
          this.emit(true);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (this.state.id === jobId) {
          if (signal.aborted) {
            this.state = {
              ...this.state,
              status: 'completed',
              phase: 'Stopped Safely',
              action: 'Progress safely saved to SQLite.',
              finished_at: Date.now(),
              flood_wait_until: null,
              download_progress: null,
              upload_progress: null,
              result_summary: 'Stopped safely by user.',
            };
            this.log('warn', 'Job stopped safely by user.', jobId);
          } else {
            this.state = {
              ...this.state,
              status: 'failed',
              phase: 'Error',
              action: msg,
              error: msg,
              finished_at: Date.now(),
              flood_wait_until: null,
              download_progress: null,
              upload_progress: null,
            };
            this.log('error', msg, jobId);
            appendDiagnosticLog('ERROR', 'job_failed', { job_id: jobId, type, error: msg });
          }
          this.emit(true);
        }
      } finally {
        if (this.abortController === controller) {
          this.abortController = null;
        }
      }
    })();

    return this.state;
  }

  public requestStop(): boolean {
    if (!this.isRunning() || !this.abortController) return false;
    this.state = {
      ...this.state,
      status: 'stopping',
      action: 'Finishing current operation and saving progress...',
    };
    this.log('warn', 'Stop requested — safely finishing current step...');
    this.abortController.abort();
    this.emit(true);
    return true;
  }

  public markPausedUncertain(reason: string): void {
    this.state = {
      ...this.state,
      status: 'paused_uncertain',
      phase: 'Paused — Review Required',
      action: reason,
      error: reason,
      finished_at: Date.now(),
      flood_wait_until: null,
      download_progress: null,
      upload_progress: null,
    };
    this.log('warn', reason);
    this.emit(true);
  }

  public update(patch: Partial<ActiveJobState>, immediate = false): void {
    this.state = { ...this.state, ...patch };
    this.emit(immediate);
  }

  public log(level: JobLogEntry['level'], message: string, forJobId?: string): void {
    if (forJobId && this.state.id !== forJobId) {
      return;
    }
    const entry: JobLogEntry = {
      id: crypto.randomBytes(4).toString('hex'),
      timestamp: Date.now(),
      level,
      message,
    };
    const nextLogs = [...this.state.logs, entry].slice(-120);
    this.state = { ...this.state, logs: nextLogs };
    appendDiagnosticLog(
      level === 'error' ? 'ERROR' : level === 'warn' ? 'WARN' : 'INFO',
      'job_event',
      { job_id: this.state.id, type: this.state.type, message }
    );
    this.emit(false);
  }

  public async sleepWithAbort(ms: number, signal: AbortSignal, label?: string): Promise<void> {
    if (ms <= 0) return;
    const jobIdAtSleep = this.state.id;
    if (label && this.state.id === jobIdAtSleep) {
      this.update(
        {
          flood_wait_until: Date.now() + ms,
          flood_label: label,
        },
        true
      );
    }
    try {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(new Error('Job aborted'));
        const onAbort = () => {
          clearTimeout(timer);
          reject(new Error('Job aborted'));
        };
        const timer = setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    } finally {
      if (label && this.state.id === jobIdAtSleep) {
        this.update({ flood_wait_until: null, flood_label: '' }, true);
      }
    }
  }
}

export const jobManager = new JobManager();
