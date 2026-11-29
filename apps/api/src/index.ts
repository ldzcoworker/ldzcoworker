// =============================================================================
// AI Coworker API Server Entry Point
// =============================================================================

import { createServer } from './server.js';
import { getEnvConfig } from '@ai-coworker/config';
import { createLogger } from './lib/logger.js';
import { connectDatabase } from './lib/database.js';
import { connectRedis } from './lib/redis.js';
import { attachRealtimeServer } from './realtime/ws-server.js';
import { startRealtimeBridge, startOutboxSweeper } from './realtime/publish.js';
import { startRecoveryScheduler } from './services/recovery.service.js';
import { configureSecurityChannel, startSecurityChannel } from './realtime/security-channel.js';
import { applyRealtimeSecurityEvent, revalidateRealtimeSessions } from './realtime/ws-server.js';

const logger = createLogger('api');

async function main() {
  try {
    // Load and validate environment configuration
    const config = getEnvConfig();
    logger.info({ nodeEnv: config.NODE_ENV, port: config.PORT }, 'Starting API server');

    // Connect to MongoDB
    await connectDatabase();
    logger.info('MongoDB connected');

    // Connect to Redis
    await connectRedis();
    logger.info('Redis connected');

    // Create and start HTTP server
    const app = createServer();
    const server = app.listen(config.PORT, () => {
      logger.info({ port: config.PORT }, `API server listening on port ${config.PORT}`);
    });

    // Realtime: WebSocket gateway + Redis fan-out bridge + outbox retry
    attachRealtimeServer(server);
    startRealtimeBridge();
    startOutboxSweeper();
    configureSecurityChannel({
      apply: applyRealtimeSecurityEvent,
      revalidate: async () => {
        await revalidateRealtimeSessions();
      },
    });
    const stopSecurityChannel = startSecurityChannel();
    logger.info('Realtime gateway attached at /ws');

    // Recovery: stuck tasks + expired approvals (MongoDB is authoritative)
    const recovery = startRecoveryScheduler({
      intervalMs: config.RECOVERY_SWEEP_INTERVAL_MS,
      settings: {
        queuedTimeoutMs: config.TASK_QUEUE_TIMEOUT_MS,
        leaseTimeoutMs: config.TASK_LEASE_TIMEOUT_MS,
        batchSize: config.RECOVERY_BATCH_SIZE,
        maxRequeues: config.RECOVERY_MAX_REQUEUES,
        approvalBatchSize: 100,
      },
    });
    logger.info(
      {
        intervalMs: config.RECOVERY_SWEEP_INTERVAL_MS,
        leaseTimeoutMs: config.TASK_LEASE_TIMEOUT_MS,
        queueTimeoutMs: config.TASK_QUEUE_TIMEOUT_MS,
      },
      'Recovery scheduler started'
    );

    // Graceful shutdown handling
    const shutdown = async (signal: string) => {
      logger.info({ signal }, 'Received shutdown signal');
      await recovery.stop().catch(() => {});
      await stopSecurityChannel().catch(() => {});
      server.close(async () => {
        logger.info('HTTP server closed');
        process.exit(0);
      });

      // Force close after 10 seconds
      setTimeout(() => {
        logger.error('Forced shutdown after timeout');
        process.exit(1);
      }, 10000);
    };

    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  } catch (error) {
    logger.fatal({ err: error }, 'Failed to start API server');
    process.exit(1);
  }
}

main();
