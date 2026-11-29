// =============================================================================
// Worker Prometheus Metrics (P29-2)
// =============================================================================
// Queue gauges are refreshed on a timer (not on every scrape), so scraping is
// O(1) and cannot trigger costly queue scans. Labels are bounded: queue name,
// task status, tool name, finish reason.

import {
  Registry,
  Counter,
  Histogram,
  Gauge,
  collectDefaultMetrics,
} from 'prom-client';
import type { Queue } from 'bullmq';
import type { WorkerRegistry } from '../runtime/worker-registry.js';

export const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'ai_coworker_worker_' });

function safe(fn: () => void): void {
  try {
    fn();
  } catch {
    /* metrics must never affect execution */
  }
}

export const queueJobs: Gauge<'queue' | 'state'> = new Gauge({
  name: 'ai_coworker_queue_jobs',
  help: 'BullMQ job counts by queue and state (periodically refreshed)',
  labelNames: ['queue', 'state'],
  registers: [registry],
});

export const queueBacklogAge: Gauge<'queue'> = new Gauge({
  name: 'ai_coworker_queue_oldest_waiting_age_seconds',
  help: 'Age of the oldest waiting job when observable',
  labelNames: ['queue'],
  registers: [registry],
});

export const jobsProcessed: Counter<'queue' | 'status'> = new Counter({
  name: 'ai_coworker_jobs_processed_total',
  help: 'BullMQ jobs completed or failed',
  labelNames: ['queue', 'status'],
  registers: [registry],
});

export const jobDuration: Histogram<'queue'> = new Histogram({
  name: 'ai_coworker_job_duration_seconds',
  help: 'BullMQ job processing duration',
  labelNames: ['queue'],
  buckets: [0.05, 0.1, 0.5, 1, 5, 15, 30, 60, 300],
  registers: [registry],
});

export const taskExecutions: Counter<'status'> = new Counter({
  name: 'ai_coworker_task_executions_total',
  help: 'Agent task executions by terminal status',
  labelNames: ['status'],
  registers: [registry],
});

export const taskDuration: Histogram<'status'> = new Histogram({
  name: 'ai_coworker_task_execution_duration_seconds',
  help: 'Agent task execution duration',
  labelNames: ['status'],
  buckets: [0.1, 0.5, 1, 5, 15, 30, 60, 300, 900],
  registers: [registry],
});

export const agentTurns: Counter = new Counter({
  name: 'ai_coworker_agent_turns_total',
  help: 'Agent LLM turns',
  registers: [registry],
});

export const providerDuration: Histogram = new Histogram({
  name: 'ai_coworker_provider_call_duration_seconds',
  help: 'LLM provider call duration',
  buckets: [0.1, 0.5, 1, 2.5, 5, 15, 30, 60],
  registers: [registry],
});

export const providerFailures: Counter = new Counter({
  name: 'ai_coworker_provider_failures_total',
  help: 'LLM provider call failures',
  registers: [registry],
});

export const tokensUsed: Counter<'kind'> = new Counter({
  name: 'ai_coworker_llm_tokens_total',
  help: 'LLM tokens reported by the provider (never estimated)',
  labelNames: ['kind'],
  registers: [registry],
});

export const toolExecutions: Counter<'tool' | 'status'> = new Counter({
  name: 'ai_coworker_tool_executions_total',
  help: 'Tool executions by tool and status',
  labelNames: ['tool', 'status'],
  registers: [registry],
});

export const toolDuration: Histogram<'tool'> = new Histogram({
  name: 'ai_coworker_tool_duration_seconds',
  help: 'Tool execution duration',
  labelNames: ['tool'],
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 5, 15, 60],
  registers: [registry],
});

export const fencingEvents: Counter<'kind'> = new Counter({
  name: 'ai_coworker_execution_fencing_events_total',
  help: 'Execution fencing / ownership conflicts observed',
  labelNames: ['kind'],
  registers: [registry],
});

/** Deadline/cancellation/retry observability (P29-3g.4, bounded labels only). */
export const deadlineExceeded: Counter<'source'> = new Counter({
  name: 'ai_coworker_deadline_exceeded_total',
  help: 'Executions stopped by the durable absolute deadline',
  labelNames: ['source'],
  registers: [registry],
});

export const cancellations: Counter<'reason'> = new Counter({
  name: 'ai_coworker_cancellations_total',
  help: 'Execution cancellations by reason',
  labelNames: ['reason'],
  registers: [registry],
});

export const retryAttempts: Counter<'queue'> = new Counter({
  name: 'ai_coworker_retry_attempts_total',
  help: 'Scheduled retry attempts for agent execution',
  labelNames: ['queue'],
  registers: [registry],
});

export const retryExhaustions: Counter<'queue'> = new Counter({
  name: 'ai_coworker_retry_exhaustions_total',
  help: 'Retry policies exhausted',
  labelNames: ['queue'],
  registers: [registry],
});

export const providerAborts: Counter = new Counter({
  name: 'ai_coworker_provider_aborts_total',
  help: 'Provider requests aborted by deadline/cancellation',
  registers: [registry],
});

export const uncertainProviderOutcomes: Counter = new Counter({
  name: 'ai_coworker_uncertain_provider_outcomes_total',
  help: 'Provider calls whose usage or outcome could not be determined',
  registers: [registry],
});

/** Durable budget outcomes (bounded labels: kind + machine-readable reason). */
export const budgetEvents: Counter<'kind' | 'reason'> = new Counter({
  name: 'ai_coworker_budget_events_total',
  help: 'Durable execution budget refusals and uncertainties',
  labelNames: ['kind', 'reason'],
  registers: [registry],
});

export const workerHeartbeatAge: Gauge = new Gauge({
  name: 'ai_coworker_worker_heartbeat_age_seconds',
  help: 'Seconds since the last successful worker heartbeat',
  registers: [registry],
});

export const workerActiveJobs: Gauge = new Gauge({
  name: 'ai_coworker_worker_active_jobs',
  help: 'Jobs currently active in this worker process',
  registers: [registry],
});

export const workerReady: Gauge = new Gauge({
  name: 'ai_coworker_worker_ready',
  help: '1 when the worker registry reports ready',
  registers: [registry],
});

export const recoveryAttempts: Counter<'sweep'> = new Counter({
  name: 'ai_coworker_worker_recovery_attempts_total',
  help: 'Worker-side recovery attempts',
  labelNames: ['sweep'],
  registers: [registry],
});

export const recoveryFailures: Counter<'sweep'> = new Counter({
  name: 'ai_coworker_worker_recovery_failures_total',
  help: 'Worker-side recovery failures',
  labelNames: ['sweep'],
  registers: [registry],
});

export const reclaimedTasks: Counter = new Counter({
  name: 'ai_coworker_worker_reclaimed_tasks_total',
  help: 'Tasks reclaimed by worker recovery',
  registers: [registry],
});

export const uncertainReceipts: Counter = new Counter({
  name: 'ai_coworker_worker_uncertain_receipts_total',
  help: 'Tool receipts observed or marked uncertain',
  registers: [registry],
});

let lastHeartbeatAt = 0;

/** Called after each registry beat. */
export function recordHeartbeat(): void {
  lastHeartbeatAt = Date.now();
}

/** Queue gauges refreshed on a timer, not at scrape time. */
export async function refreshQueueMetrics(queues: Queue[]): Promise<void> {
  for (const queue of queues) {
    try {
      const counts = await queue.getJobCounts(
        'waiting',
        'active',
        'delayed',
        'failed',
        'paused'
      );
      for (const [state, value] of Object.entries(counts)) {
        queueJobs.set({ queue: queue.name, state }, Number(value ?? 0));
      }
    } catch {
      // A queue metrics failure must not affect processing.
    }
  }
}

export function refreshRuntimeMetrics(registryRef: WorkerRegistry): void {
  safe(() => {
    const age = lastHeartbeatAt === 0 ? 0 : (Date.now() - lastHeartbeatAt) / 1000;
    workerHeartbeatAge.set(age);
    workerActiveJobs.set(registryRef.getActiveJobs());
    workerReady.set(registryRef.getStatus() === 'ready' ? 1 : 0);
  });
}

export async function renderMetrics(): Promise<string> {
  return registry.metrics();
}

export function metricsContentType(): string {
  return registry.contentType;
}

/** Checkpoint lifecycle (P29-3g.5, bounded labels only). */
export const checkpointCommits: Counter<'result'> = new Counter({
  name: 'ai_coworker_checkpoint_commits_total',
  help: 'Checkpoint commit attempts by result',
  labelNames: ['result'],
  registers: [registry],
});

export const toolUncertainOutcomes: Counter = new Counter({
  name: 'ai_coworker_uncertain_tool_outcomes_total',
  help: 'Tool executions whose external outcome is uncertain',
  registers: [registry],
});