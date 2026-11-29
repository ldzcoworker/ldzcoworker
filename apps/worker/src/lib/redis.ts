// =============================================================================
// Redis Connection Layer (Worker)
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
    maxRetriesPerRequest: null, // Required for BullMQ
    retryStrategy: (times) => {
      const delay = Math.min(times * 200, 2000);
      logger.debug({ attempt: times, delay }, 'Redis retry attempt');
      return delay;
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

  return redisClient;
}

/**
 * Connect to Redis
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
    redisClient?.disconnect();
    redisClient = null;
  }
}
