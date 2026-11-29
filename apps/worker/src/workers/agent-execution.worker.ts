// =============================================================================
// Agent Execution Worker — Invokes the Native Agent Runtime
// =============================================================================
// The worker is a thin transport adapter. All lifecycle logic lives in
// AgentRuntimeManager (packages/agent-runtime).

import type { Job } from 'bullmq';
import type { TaskExecutionJobData } from '@ai-coworker/shared';
import { createLogger } from '../lib/logger.js';
import { getRuntimeManager } from '../runtime/host.js';
import { runWithLogContext } from '../observability/context.js';
import { taskExecutions, taskDuration } from '../observability/metrics.js';

const logger = createLogger('agent-execution-worker');

export type AgentExecutionJobData = TaskExecutionJobData;

/**
 * Process agent execution jobs.
 * Task-level failures are recorded by the runtime, so we do not rethrow them
 * (rethrowing would trigger duplicate BullMQ retries of the same work).
 */
export async function agentExecutionProcessor(job: Job<TaskExecutionJobData>): Promise<void> {
  const { taskId, organizationId, correlationId } = job.data;

  if (!taskId || !organizationId) {
    // Poison payload — do not retry.
    logger.error({ jobId: job.id, data: job.data }, 'Invalid agent execution job payload');
    return;
  }

  return runWithLogContext(
    {
      correlationId,
      ...(job.data.requestId ? { requestId: job.data.requestId } : {}),
      taskId,
      organizationId,
      jobId: String(job.id ?? ''),
    },
    async () => {
      logger.info(
        { event: 'task.claimed', jobId: job.id, taskId, organizationId, correlationId },
        'Processing task execution'
      );

      const manager = getRuntimeManager();
      const startedAt = Date.now();

      try {
        const outcome = await manager.executeTask({ taskId, organizationId });
        const durationMs = outcome.durationMs ?? Date.now() - startedAt;

        taskExecutions.inc({ status: outcome.status });
        taskDuration.observe({ status: outcome.status }, durationMs / 1000);

        logger.info(
          {
            event:
              outcome.status === 'completed'
                ? 'task.completed'
                : outcome.status === 'cancelled'
                  ? 'task.cancelled'
                  : outcome.status === 'failed'
                    ? 'task.failed'
                    : 'task.suspended',
            jobId: job.id,
            taskId,
            status: outcome.status,
            stepsUsed: outcome.stepsUsed,
            durationMs,
            tokens: outcome.usage.totalTokens,
          },
          'Task execution finished'
        );
      } catch (error) {
        taskExecutions.inc({ status: 'failed' });
        // Unexpected infrastructure failure. The runtime marks the task failed;
        // we swallow so BullMQ does not replay a non-idempotent execution.
        logger.error(
          { event: 'task.failed', jobId: job.id, taskId, err: error },
          'Task execution threw unexpectedly'
        );
      }
    }
  );
}
