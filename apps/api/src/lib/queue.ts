// =============================================================================
// Queue Producer — Enqueues Task Execution Jobs
// =============================================================================

import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { getRedisConfig } from '@ai-coworker/config';
import { QUEUES, type TaskExecutionJobData } from '@ai-coworker/shared';
import { createLogger } from './logger.js';
import { getLogContext, patchLogContext } from '../observability/context.js';

const logger = createLogger('queue');

let queue: Queue<TaskExecutionJobData> | null = null;
let connection: Redis | null = null;

function getQueue(): Queue<TaskExecutionJobData> {
  if (queue) return queue;

  const config = getRedisConfig();
  connection = new Redis(config.url, {
    tls: config.tls ? {} : undefined,
    maxRetriesPerRequest: 1,
    // Fail fast instead of buffering commands while Redis is unreachable:
    // an enqueue must never block an HTTP request indefinitely.
    enableOfflineQueue: false,
    connectTimeout: 2_000,
    retryStrategy: (times) => (times > 2 ? null : Math.min(times * 200, 1_000)),
  });

  connection.on('error', (err) => {
    logger.warn({ err: err.message }, 'Queue Redis connection error');
  });

  queue = new Queue<TaskExecutionJobData>(QUEUES.AGENT_EXECUTION, {
    connection,
    defaultJobOptions: {
      attempts: 1, // runtime owns retry semantics; BullMQ retries would duplicate work
      removeOnComplete: { age: 3600, count: 1000 },
      removeOnFail: { age: 24 * 3600, count: 500 },
    },
  });

  return queue;
}

/** Maximum time an enqueue may take before the caller continues without it. */
const ENQUEUE_TIMEOUT_MS = 3_000;

/**
 * Deterministic job id per task. BullMQ forbids ':' in custom ids, so a dash
 * separator is used. Repeated enqueues therefore de-duplicate.
 */
function jobIdFor(taskId: string): string {
  return `task-${taskId}`;
}

/**
 * Enqueue a task execution job.
 *
 * A deterministic job id de-duplicates concurrent enqueues, but BullMQ also
 * de-duplicates against *terminal* jobs, which would silently prevent a
 * legitimate re-run after an approval or a retry. Terminal jobs are therefore
 * removed before adding, while in-flight jobs still block duplicates.
 *
 * Fails fast: callers are never blocked by a Redis outage.
 */
export async function enqueueTaskExecution(
  data: TaskExecutionJobData
): Promise<{ jobId: string }> {
  const q = getQueue();
  const jobId = jobIdFor(data.taskId);

  // Serialize correlation explicitly: AsyncLocalStorage does not cross Redis.
  const context = getLogContext();
  const jobData: TaskExecutionJobData = {
    ...data,
    ...(data.correlationId ?? context.correlationId
      ? { correlationId: data.correlationId ?? context.correlationId }
      : {}),
    ...(data.requestId ?? context.requestId
      ? { requestId: data.requestId ?? context.requestId }
      : {}),
  };
  patchLogContext({ taskId: data.taskId, organizationId: data.organizationId, jobId });

  const existing = await q.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (state === 'completed' || state === 'failed') {
      await existing.remove().catch(() => {});
    } else {
      // waiting / active / delayed — a duplicate delivery would be unsafe.
      return { jobId };
    }
  }

  const add = q.add('execute-task', jobData, {
    jobId,
    removeOnComplete: { age: 3600, count: 1000 },
    removeOnFail: { age: 24 * 3600, count: 500 },
  });

  const timeout = new Promise<never>((_, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Enqueue timed out after ${ENQUEUE_TIMEOUT_MS}ms`)),
      ENQUEUE_TIMEOUT_MS
    );
    timer.unref?.();
  });

  const job = await Promise.race([add, timeout]);

  logger.info(
    {
      event: 'task.queued',
      jobId: job.id,
      taskId: data.taskId,
      organizationId: data.organizationId,
      correlationId: jobData.correlationId,
    },
    'Task execution enqueued'
  );

  return { jobId: job.id ?? jobId };
}

/**
 * Gracefully close the queue and its connection.
 */
export interface QueueCounts {
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
  completed: number;
}

/** Bounded queue snapshot for operations/metrics (O(1) Redis calls). */
export async function getQueueCounts(): Promise<QueueCounts> {
  const q = getQueue();
  const counts = await q.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed');
  return {
    waiting: Number(counts.waiting ?? 0),
    active: Number(counts.active ?? 0),
    delayed: Number(counts.delayed ?? 0),
    failed: Number(counts.failed ?? 0),
    completed: Number(counts.completed ?? 0),
  };
}

export async function closeQueue(): Promise<void> {
  if (queue) {
    await queue.close();
    queue = null;
  }
  if (connection) {
    connection.disconnect();
    connection = null;
  }
}
