// =============================================================================
// Redis Connection Layer
// =============================================================================

import Redis from 'ioredis';
import { getRedisConfig } from '@ai-coworker/config';
import { createLogger } from './logger.js';

const logger = createLogger('redis');

let redisClient: Redis | null = null;

/**
 * Get or create Redis client
 */
export function getRedisClient(): Redis {
  if (redisClient) return redisClient;

  const config = getRedisConfig();

  redisClient = new Redis(config.url, {
    tls: config.tls ? {} : undefined,
    maxRetriesPerRequest: 3,
    retryStrategy: (times) => {
      const delay = Math.min(times * 200, 2000);
      logger.debug({ attempt: times, delay }, 'Redis retry attempt');
      return delay;
    },
    reconnectOnError: (err) => {
      const targetErrors = ['READONLY', 'ECONNREFUSED', 'ETIMEDOUT'];
      return targetErrors.some((e) => err.message.includes(e));
    },
  });

  redisClient.on('connect', () => {
    logger.info('Redis connected');
  });

  redisClient.on('error', (err) => {
    logger.error({ err }, 'Redis connection error');
  });

  redisClient.on('close', () => {
    logger.warn('Redis connection closed');
  });

  redisClient.on('reconnecting', (ms: number) => {
    logger.debug({ ms }, 'Redis reconnecting');
  });

  return redisClient;
}

/**
 * Create a dedicated Pub/Sub subscriber connection.
 * A connection in subscriber mode cannot run normal commands, so it must be
 * separate from the shared client. Callers own lifecycle and must quit it.
 */
export function createRedisSubscriber(): Redis {
  const config = getRedisConfig();
  const subscriber = new Redis(config.url, {
    tls: config.tls ? {} : undefined,
    // Subscribers must not give up retrying.
    maxRetriesPerRequest: null,
    retryStrategy: (times) => Math.min(times * 200, 3000),
    reconnectOnError: () => true,
  });

  subscriber.on('error', (err) => {
    logger.warn({ err: err.message }, 'Redis subscriber error');
  });
  subscriber.on('close', () => {
    logger.warn('Redis subscriber connection closed');
  });

  return subscriber;
}

/**
 * Connect to Redis (explicit connection check)
 */
export async function connectRedis(): Promise<void> {
  const client = getRedisClient();

  try {
    await client.ping();
    logger.info('Redis connection verified');
  } catch (error) {
    logger.error({ err: error }, 'Failed to connect to Redis');
    throw error;
  }
}

/**
 * Disconnect from Redis
 */
export async function disconnectRedis(): Promise<void> {
  if (!redisClient) return;

  try {
    await redisClient.quit();
    redisClient = null;
    logger.info('Redis disconnected');
  } catch (error) {
    logger.error({ err: error }, 'Error disconnecting from Redis');
    // Force disconnect
    redisClient?.disconnect();
    redisClient = null;
  }
}

/**
 * Check if Redis is connected
 */
export function isRedisConnected(): boolean {
  return redisClient?.status === 'ready';
}

/**
 * Get Redis health status
 */
export async function getRedisHealth(): Promise<{
  status: 'connected' | 'disconnected' | 'error';
  latencyMs?: number;
  error?: string;
}> {
  if (!redisClient || redisClient.status !== 'ready') {
    return { status: 'disconnected' };
  }

  try {
    const start = Date.now();
    await redisClient.ping();
    const latencyMs = Date.now() - start;
    return { status: 'connected', latencyMs };
  } catch (error) {
    return {
      status: 'error',
      error: error instanceof Error ? error.message : 'Unknown error',
    };
  }
}
