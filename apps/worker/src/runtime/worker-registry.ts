// =============================================================================
// Worker Registry — Liveness, Draining and Stale Detection
// =============================================================================

import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { WorkerHeartbeatModel } from '@ai-coworker/database';

export interface WorkerRegistryOptions {
  workerId?: string;
  concurrency: number;
  heartbeatIntervalMs?: number;
  /** A worker whose last heartbeat is older than this is considered dead. */
  staleAfterMs?: number;
}

export interface LiveWorker {
  workerId: string;
  hostname: string;
  pid: number;
  status: string;
  lastHeartbeatAt: Date;
  activeJobs: number;
}

const DEFAULT_HEARTBEAT_MS = 5_000;
const DEFAULT_STALE_MS = 30_000;

/**
 * Registers this process as a worker and refreshes a heartbeat document.
 * The API and recovery tasks use these documents to decide whether an
 * execution is still owned by a live process.
 */
export class WorkerRegistry {
  readonly workerId: string;
  private readonly concurrency: number;
  private readonly heartbeatIntervalMs: number;
  private readonly staleAfterMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private activeJobs = 0;
  private started = false;
  private status: 'starting' | 'ready' | 'draining' | 'stopped' = 'starting';
  private lastBeatAt = 0;

  constructor(options: WorkerRegistryOptions) {
    this.workerId = options.workerId ?? `worker-${randomUUID().slice(0, 8)}`;
    this.concurrency = options.concurrency;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
    this.staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_MS;
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    await WorkerHeartbeatModel.updateOne(
      { workerId: this.workerId },
      {
        $set: {
          hostname: os.hostname(),
          pid: process.pid,
          status: 'starting',
          concurrency: this.concurrency,
          activeJobs: 0,
          version: '0.1.0',
          startedAt: new Date(),
          lastHeartbeatAt: new Date(),
        },
      },
      { upsert: true }
    );

    await this.setStatus('ready');

    this.timer = setInterval(() => {
      void this.beat();
    }, this.heartbeatIntervalMs);
    this.timer.unref?.();
  }

  /** Refresh the heartbeat (called by the interval and after state changes). */
  async beat(): Promise<void> {
    try {
      await WorkerHeartbeatModel.updateOne(
        { workerId: this.workerId },
        { $set: { lastHeartbeatAt: new Date(), activeJobs: this.activeJobs } }
      );
      this.lastBeatAt = Date.now();
    } catch {
      // Heartbeat failures must never crash a running execution.
    }
  }

  async setStatus(status: 'starting' | 'ready' | 'draining' | 'stopped'): Promise<void> {
    this.status = status;
    try {
      await WorkerHeartbeatModel.updateOne(
        { workerId: this.workerId },
        { $set: { status, lastHeartbeatAt: new Date(), activeJobs: this.activeJobs } }
      );
    } catch {
      /* best effort */
    }
  }

  setActiveJobs(count: number): void {
    this.activeJobs = Math.max(0, count);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.setStatus('stopped');
  }

  getActiveJobs(): number {
    return this.activeJobs;
  }

  getStatus(): 'starting' | 'ready' | 'draining' | 'stopped' {
    return this.status;
  }

  getLastBeatAt(): number {
    return this.lastBeatAt;
  }

  /** True when the worker's heartbeat is recent and it is not stopped/draining. */
  async isAlive(workerId: string): Promise<boolean> {
    const doc = await WorkerHeartbeatModel.findOne({ workerId }).lean();
    if (!doc) return false;
    if (doc.status === 'stopped') return false;
    return Date.now() - doc.lastHeartbeatAt.getTime() <= this.staleAfterMs;
  }

  async listLive(): Promise<LiveWorker[]> {
    const cutoff = new Date(Date.now() - this.staleAfterMs);
    const docs = await WorkerHeartbeatModel.find({
      status: { $in: ['starting', 'ready', 'draining'] },
      lastHeartbeatAt: { $gte: cutoff },
    })
      .sort({ lastHeartbeatAt: -1 })
      .lean();

    return docs.map((d) => ({
      workerId: d.workerId,
      hostname: d.hostname,
      pid: d.pid,
      status: d.status,
      lastHeartbeatAt: d.lastHeartbeatAt,
      activeJobs: d.activeJobs,
    }));
  }
}

/**
 * Standalone liveness check usable from the runtime without owning a registry.
 */
export function makeWorkerLivenessCheck(staleAfterMs = DEFAULT_STALE_MS) {
  return async (workerId: string): Promise<boolean> => {
    const doc = await WorkerHeartbeatModel.findOne({ workerId }).lean();
    if (!doc) return false;
    if (doc.status === 'stopped') return false;
    return Date.now() - doc.lastHeartbeatAt.getTime() <= staleAfterMs;
  };
}
