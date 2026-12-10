// Main-thread client for the chunk build worker (08 section 3.3): one
// worker in step 1, FIFO queue, cancellation by id, 10 s stuck-job watchdog
// (terminate + respawn once, then surface worker-unavailable). No sync
// fallback: if the worker cannot start, jobs fail visibly to the coordinator.

import type { BuildCellError, BuildCellJob, BuildCellResult } from './chunkBuildWorker';

export interface ChunkJobSpec extends Omit<BuildCellJob, 'id'> {}

export interface WorkerStats {
  jobsDone: number;
  jobsFailed: number;
  lastBuildMs: number;
  p50BuildMs: number;
  p95BuildMs: number;
  available: boolean;
  error: string;
}

type PendingJob = { spec: ChunkJobSpec; id: number };

const WATCHDOG_MS = 10000;

export class ChunkBuilderClient {
  private worker: Worker | null = null;
  private queue: PendingJob[] = [];
  private active: PendingJob | null = null;
  private watchdog: number | undefined;
  private nextId = 1;
  private cancelledIds = new Set<number>();
  private respawnsUsed = 0;
  private unavailable = false;
  private jobsDone = 0;
  private jobsFailed = 0;
  private lastError = '';
  private buildTimes: number[] = [];
  private lastBuildMs = 0;

  constructor(
    private onResult: (r: BuildCellResult) => void,
    private onError: (e: BuildCellError & { cellKey: string }) => void,
  ) {
    this.spawn();
  }

  private spawn() {
    try {
      this.worker = new Worker(new URL('./chunkBuildWorker.ts', import.meta.url), { type: 'module' });
      this.unavailable = false;
      this.worker.onmessage = (e: MessageEvent<BuildCellResult | BuildCellError>) => {
        const msg = e.data;
        if (this.cancelledIds.has(msg.id)) {
          this.cancelledIds.delete(msg.id);
          this.finishActive(msg.id);
          return;
        }
        if (msg.type === 'result') {
          this.jobsDone++;
          const total = msg.stats.decodeMs + msg.stats.buildMs;
          this.lastBuildMs = total;
          this.buildTimes.push(total);
          if (this.buildTimes.length > 200) this.buildTimes.shift();
          this.onResult(msg);
        } else {
          this.jobsFailed++;
          this.onError({ ...msg, cellKey: msg.cellKey });
        }
        this.finishActive(msg.id);
      };
      this.worker.onerror = () => {
        this.handleWorkerDeath('worker error event');
      };
    } catch (e) {
      this.worker = null;
      this.unavailable = true;
      this.lastError = `spawn failed: ${String((e as Error)?.message ?? e)}`;
    }
  }

  private handleWorkerDeath(reason: string) {
    this.lastError = reason;
    const active = this.active;
    this.clearWatchdog();
    this.active = null;
    try {
      this.worker?.terminate();
    } catch { /* already gone */ }
    this.worker = null;
    if (this.respawnsUsed < 1) {
      this.respawnsUsed++;
      this.spawn();
      if (active && !this.unavailable) {
        this.queue.unshift(active); // retry the stuck job once on the new worker
      }
    } else {
      this.unavailable = true;
      if (active) {
        this.jobsFailed++;
        this.onError({ type: 'error', id: active.id, cellKey: active.spec.cellKey, kind: 'worker', message: reason });
      }
      const queued = this.queue;
      this.queue = [];
      for (const q of queued) {
        this.jobsFailed++;
        this.onError({ type: 'error', id: q.id, cellKey: q.spec.cellKey, kind: 'worker', message: reason });
      }
    }
    this.pump();
  }

  build(spec: ChunkJobSpec): number {
    const id = this.nextId++;
    if (this.unavailable && !this.worker) {
      // Retry = respawn attempt (08 section 3.6 worker-unavailable state).
      this.respawnsUsed = 0;
      this.spawn();
    }
    if (this.unavailable || !this.worker) {
      this.jobsFailed++;
      queueMicrotask(() => this.onError({ type: 'error', id, cellKey: spec.cellKey, kind: 'worker', message: 'build worker unavailable' }));
      return id;
    }
    this.queue.push({ spec, id });
    this.pump();
    return id;
  }

  cancel(ids: number[]) {
    for (const id of ids) {
      this.cancelledIds.add(id);
      this.queue = this.queue.filter((q) => q.id !== id);
    }
    try {
      this.worker?.postMessage({ type: 'cancel', ids });
    } catch { /* worker gone */ }
  }

  /** Drop everything queued/running for an epoch (travel/rebase). */
  reset() {
    const ids = [
      ...this.queue.map((q) => q.id),
      ...(this.active ? [this.active.id] : []),
    ];
    this.queue = [];
    this.cancel(ids);
  }

  stats(): WorkerStats {
    const sorted = [...this.buildTimes].sort((a, b) => a - b);
    const at = (p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0);
    return {
      jobsDone: this.jobsDone,
      jobsFailed: this.jobsFailed,
      lastBuildMs: Math.round(this.lastBuildMs),
      p50BuildMs: Math.round(at(0.5)),
      p95BuildMs: Math.round(at(0.95)),
      available: !this.unavailable && !!this.worker,
      error: this.lastError,
    };
  }

  dispose() {
    this.clearWatchdog();
    try {
      this.worker?.terminate();
    } catch { /* ignore */ }
    this.worker = null;
    this.queue = [];
    this.active = null;
  }

  private finishActive(id: number) {
    if (this.active && this.active.id === id) {
      this.clearWatchdog();
      this.active = null;
    }
    this.pump();
  }

  private clearWatchdog() {
    if (this.watchdog !== undefined) {
      window.clearTimeout(this.watchdog);
      this.watchdog = undefined;
    }
  }

  private pump() {
    if (!this.worker || this.active || !this.queue.length) return;
    const job = this.queue.shift()!;
    this.active = job;
    const full: BuildCellJob = { ...job.spec, id: job.id };
    try {
      this.worker.postMessage({ type: 'buildCell', job: full });
    } catch {
      this.active = null;
      this.handleWorkerDeath('postMessage failed');
      return;
    }
    this.watchdog = window.setTimeout(() => {
      this.handleWorkerDeath('watchdog: no result within 10s');
    }, WATCHDOG_MS);
  }
}
