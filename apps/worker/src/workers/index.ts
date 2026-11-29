// =============================================================================
// BullMQ Workers Setup
// =============================================================================

import { Worker, Queue } from 'bullmq';
import type Redis from 'ioredis';
import { QUEUES } from '@ai-coworker/shared';
import { createLogger } from '../lib/logger.js';
import { orchestrationProcessor } from './orchestration.worker.js';
import { agentExecutionProcessor } from './agent-execution.worker.js';
import { jobsProcessed, jobDuration } from '../observability/metrics.js';

const logger = createLogger('workers');

const workers: Worker[] = [];
const metricQueues: Queue[] = [];

/** Queue handles used by the metrics refresher (not by producers). */
export function getMetricQueues(): Queue[] {
  return metricQueues;
}

/**
 * Start all BullMQ workers
 */
export async function startWorkers(redisClient: Redis, concurrency: number): Promise<void> {
  const connection = redisClient;

  // Orchestration worker - handles task planning and coordination
  const orchestrationWorker = new Worker(QUEUES.ORCHESTRATION, orchestrationProcessor, {
    connection,
    concurrency,
    limiter: {
      max: 10,
      duration: 1000,
    },
  });

  orchestrationWorker.on('completed', (job) => {
    jobsProcessed.inc({ queue: QUEUES.ORCHESTRATION, status: 'completed' });
    if (job.processedOn) jobDuration.observe({ queue: QUEUES.ORCHESTRATION }, (Date.now() - job.processedOn) / 1000);
    logger.debug({ event: 'queue.job_completed', jobId: job.id, queue: QUEUES.ORCHESTRATION }, 'Job completed');
  });

  orchestrationWorker.on('failed', (job, err) => {
    jobsProcessed.inc({ queue: QUEUES.ORCHESTRATION, status: 'failed' });
    logger.error(
      { event: 'queue.job_failed', jobId: job?.id, err, queue: QUEUES.ORCHESTRATION },
      'Job failed'
    );
  });

  workers.push(orchestrationWorker);

  // Agent execution worker - handles individual agent runs
  const agentExecutionWorker = new Worker(QUEUES.AGENT_EXECUTION, agentExecutionProcessor, {
    connection,
    concurrency,
    limiter: {
      max: 5,
      duration: 1000,
    },
  });

  agentExecutionWorker.on('completed', (job) => {
    jobsProcessed.inc({ queue: QUEUES.AGENT_EXECUTION, status: 'completed' });
    if (job.processedOn) jobDuration.observe({ queue: QUEUES.AGENT_EXECUTION }, (Date.now() - job.processedOn) / 1000);
    logger.debug({ event: 'queue.job_completed', jobId: job.id, queue: QUEUES.AGENT_EXECUTION }, 'Job completed');
  });

  agentExecutionWorker.on('failed', (job, err) => {
    jobsProcessed.inc({ queue: QUEUES.AGENT_EXECUTION, status: 'failed' });
    logger.error(
      { event: 'queue.job_failed', jobId: job?.id, err, queue: QUEUES.AGENT_EXECUTION },
      'Job failed'
    );
  });

  workers.push(agentExecutionWorker);

  for (const name of [QUEUES.ORCHESTRATION, QUEUES.AGENT_EXECUTION]) {
    metricQueues.push(new Queue(name, { connection }));
  }

  logger.info(
    { queues: [QUEUES.ORCHESTRATION, QUEUES.AGENT_EXECUTION], concurrency },
    'Workers initialized'
  );
}

/**
 * Stop all workers gracefully
 */
export async function stopWorkers(): Promise<void> {
  logger.info('Stopping workers...');

  await Promise.all(workers.map((worker) => worker.close()));
  workers.length = 0;
  await Promise.all(metricQueues.map((queue) => queue.close().catch(() => undefined)));
  metricQueues.length = 0;

  logger.info('All workers stopped');
}
