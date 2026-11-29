// =============================================================================
// Health Check Routes
// =============================================================================

import { Router, Request, Response, type Router as RouterType } from 'express';
import { getDatabaseHealth } from '../lib/database.js';
import { getRedisHealth } from '../lib/redis.js';
import { getS3Health } from '../lib/storage.js';
import type { HealthStatus } from '@ai-coworker/shared';
import { evaluateReadiness } from '../observability/readiness.js';
import { getSecurityChannelHealth } from '../realtime/security-channel.js';

export const healthRouter: RouterType = Router();

/**
 * GET /health - Basic health check
 */
healthRouter.get('/', async (_req: Request, res: Response) => {
  try {
    const [mongodb, redis, s3] = await Promise.all([
      getDatabaseHealth(),
      getRedisHealth(),
      getS3Health(),
    ]);

    // Determine overall status
    const statuses = [mongodb.status, redis.status, s3.status];
    let status: HealthStatus['status'] = 'healthy';

    if (statuses.some((s) => s === 'error' || s === 'disconnected')) {
      status = 'unhealthy';
    } else if (statuses.some((s) => s !== 'connected')) {
      status = 'degraded';
    }

    const healthStatus: HealthStatus = {
      status,
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      version: '0.1.0',
      dependencies: {
        mongodb,
        redis,
        s3,
      },
    };

    const statusCode = status === 'healthy' ? 200 : status === 'degraded' ? 200 : 503;
    res.status(statusCode).json(healthStatus);
  } catch (error) {
    res.status(503).json({
      status: 'unhealthy',
      timestamp: new Date().toISOString(),
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});

/**
 * GET /health/live - Liveness probe (always returns 200 if server is running)
 */
healthRouter.get('/live', (_req: Request, res: Response) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
  });
});

/**
 * GET /health/ready - Readiness probe (checks dependencies)
 */
healthRouter.get('/ready', async (_req: Request, res: Response) => {
  try {
    const securityChannel = getSecurityChannelHealth();

    const readiness = await evaluateReadiness([
      { name: 'mongodb', required: true, check: () => getDatabaseHealth() },
      { name: 'redis', required: true, check: () => getRedisHealth() },
      {
        name: 'realtime_security_channel',
        required: securityChannel.enabled,
        check: async () => ({
          status:
            !securityChannel.enabled
              ? 'disabled'
              : securityChannel.started && securityChannel.subscriberReady
                ? 'connected'
                : 'disconnected',
        }),
      },
    ]);

    res.status(readiness.ready ? 200 : 503).json({
      status: readiness.status,
      timestamp: new Date().toISOString(),
      dependencies: readiness.checks,
      securityChannel,
    });
  } catch (error) {
    res.status(503).json({
      status: 'not_ready',
      timestamp: new Date().toISOString(),
      error: error instanceof Error ? error.message : 'Unknown error',
    });
  }
});
