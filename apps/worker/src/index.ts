// =============================================================================
// AI Coworker Worker Process Entry Point
// =============================================================================

import { getEnvConfig } from '@ai-coworker/config';
import { createLogger } from './lib/logger.js';
import { connectDatabase, disconnectDatabase, isDatabaseConnected } from './lib/database.js';
import { connectRedis, disconnectRedis, getRedisClient } from './lib/redis.js';
import { startWorkers, stopWorkers, getMetricQueues } from './workers/index.js';
import { getRuntimeManager, getWorkerRegistry } from './runtime/host.js';
import { startObservabilityServer } from './observability/server.js';
import {
  refreshQueueMetrics,
  refreshRuntimeMetrics,
  recoveryAttempts,
  recoveryFailures,
  reclaimedTasks,
} from './observability/metrics.js';

const logger = createLogger('worker');

async function main() {
  try {
    // Load and validate environment configuration
    const config = getEnvConfig();
    logger.info({ nodeEnv: config.NODE_ENV }, 'Starting worker process');

    // Connect to MongoDB
    await connectDatabase();
    logger.info('MongoDB connected');

    // Connect to Redis
    await connectRedis();
    logger.info('Redis connected');

    // Register this process and start heartbeating before claiming work.
    const workerRegistry = getWorkerRegistry(config.WORKER_CONCURRENCY);
    await workerRegistry.start();
    logger.info({ workerId: workerRegistry.workerId }, 'Worker registered');

    // Observability server starts before work is accepted so probes reflect init.
    let workersStarted = false;
    const observability = await startObservabilityServer(async () => {
      const mongoReady = isDatabaseConnected();
      const redisReady = getRedisClient().status === 'ready';
      const registryStatus = getWorkerRegistry().getStatus();
      const ready = mongoReady && redisReady && registryStatus === 'ready' && workersStarted;
      return {
        ready,
        details: {
          dependencies: {
            mongodb: { status: mongoReady ? 'connected' : 'disconnected' },
            redis: { status: redisReady ? 'connected' : 'disconnected' },
          },
          worker: {
            workerId: getWorkerRegistry().workerId,
            status: registryStatus,
            activeJobs: getWorkerRegistry().getActiveJobs(),
            started: workersStarted,
          },
        },
      };
    });

    // Start BullMQ workers
    const redisClient = getRedisClient();
    await startWorkers(redisClient, config.WORKER_CONCURRENCY);
    workersStarted = true;
    logger.info({ concurrency: config.WORKER_CONCURRENCY }, 'Workers started');

    const metricsTimer = setInterval(() => {
      void refreshQueueMetrics(getMetricQueues());
      refreshRuntimeMetrics(getWorkerRegistry());
    }, 10_000);
    metricsTimer.unref?.();
    void refreshQueueMetrics(getMetricQueues());
    refreshRuntimeMetrics(getWorkerRegistry());

    // Recover executions interrupted by a previous worker crash.
    try {
      recoveryAttempts.inc({ sweep: 'interrupted_executions' });
      const runtime = getRuntimeManager();
      const { recovered } = await runtime.recoverInterrupted();
      if (recovered > 0) {
        reclaimedTasks.inc(recovered);
        logger.warn({ event: 'task.recovery_completed', recovered }, 'Recovered interrupted agent executions');
      }
    } catch (error) {
      recoveryFailures.inc({ sweep: 'interrupted_executions' });
      logger.error({ event: 'task.recovery_failed', err: error }, 'Execution recovery failed');
    }

    // Graceful shutdown handling
    let isShuttingDown = false;
    const shutdown = async (signal: string) => {
      if (isShuttingDown) return;
      isShuttingDown = true;

      logger.info({ signal }, 'Received shutdown signal');

      try {
        // Stop accepting new jobs, then abort in-flight executions.
        await workerRegistry.setStatus('draining');
        clearInterval(metricsTimer);
        await stopWorkers();
        await observability.close();
        logger.info('Workers stopped');

        await getRuntimeManager().shutdown();
        logger.info('Runtime shut down');

        await workerRegistry.stop();
        logger.info('Worker deregistered');

        // Disconnect from databases
        await disconnectRedis();
        await disconnectDatabase();
        logger.info('Connections closed');

        process.exit(0);
      } catch (error) {
        logger.error({ err: error }, 'Error during shutdown');
        process.exit(1);
      }
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));

    // Keep the process alive
    logger.info('Worker process running. Press Ctrl+C to stop.');
  } catch (error) {
    logger.fatal({ err: error }, 'Failed to start worker process');
    process.exit(1);
  }
}

main();
