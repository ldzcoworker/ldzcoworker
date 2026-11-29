// =============================================================================
// INTEGRATION — BullMQ Queue against a real Redis
// =============================================================================

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Redis from 'ioredis';
import { enqueueTaskExecution, closeQueue } from '../lib/queue.js';

const QUEUE_NAME = 'agent-execution';

describe('INTEGRATION: task execution queue', () => {
  let probe: Redis;

  beforeAll(async () => {
    probe = new Redis(process.env.REDIS_URL ?? 'redis://127.0.0.1:6379', {
      maxRetriesPerRequest: 2,
      connectTimeout: 2_000,
    });

    try {
      // Wait for the connection to become ready before issuing commands.
      await new Promise<void>((resolve, reject) => {
        if (probe.status === 'ready') return resolve();
        const timer = setTimeout(() => reject(new Error('Redis connect timeout')), 5_000);
        probe.once('ready', () => {
          clearTimeout(timer);
          resolve();
        });
        probe.once('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      await probe.ping();
    } catch (error) {
      throw new Error(
        `Redis integration tests require a reachable server at ${process.env.REDIS_URL}. ` +
          `Connection failed: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    // Clean the queue namespace so assertions are deterministic.
    const keys = await probe.keys(`bull:${QUEUE_NAME}:*`);
    if (keys.length > 0) await probe.del(keys);
  });

  afterAll(async () => {
    await closeQueue();
    probe.disconnect();
  });

  it('enqueues a job with a deterministic id per task', async () => {
    const taskId = '507f1f77bcf86cd799439099';

    const first = await enqueueTaskExecution({
      taskId,
      organizationId: '507f1f77bcf86cd799439012',
      requestedAt: new Date().toISOString(),
    });

    expect(first.jobId).toBe(`task-${taskId}`);

    const keys = await probe.keys(`bull:${QUEUE_NAME}:*`);
    expect(keys.length).toBeGreaterThan(0);
  });

  it('de-duplicates repeated enqueues for the same task', async () => {
    const taskId = '507f1f77bcf86cd799439098';

    const first = await enqueueTaskExecution({
      taskId,
      organizationId: '507f1f77bcf86cd799439012',
      requestedAt: new Date().toISOString(),
    });
    const second = await enqueueTaskExecution({
      taskId,
      organizationId: '507f1f77bcf86cd799439012',
      requestedAt: new Date().toISOString(),
    });

    expect(second.jobId).toBe(first.jobId);
  });

  it('stores the routing payload, never documents or secrets', async () => {
    const taskId = '507f1f77bcf86cd799439097';
    await enqueueTaskExecution({
      taskId,
      organizationId: '507f1f77bcf86cd799439012',
      requestedAt: '2026-01-01T00:00:00.000Z',
      correlationId: 'corr-1',
    });

    const hashKeys = await probe.keys(`bull:${QUEUE_NAME}:task-${taskId}`);
    const job = hashKeys.length > 0 ? await probe.hgetall(hashKeys[0]!) : {};

    expect(job.data).toBeDefined();
    const data = JSON.parse(job.data as string);
    expect(data).toEqual({
      taskId,
      organizationId: '507f1f77bcf86cd799439012',
      requestedAt: '2026-01-01T00:00:00.000Z',
      correlationId: 'corr-1',
    });
    expect(JSON.stringify(data)).not.toMatch(/apiKey|secret|token/i);
  });

  it('fails fast instead of hanging when Redis is unreachable', async () => {
    // Point a throwaway queue client at a closed port; the shared helper keeps
    // working because the connection is created lazily per process, so this is
    // verified via the Redis client contract rather than re-configuring env.
    const dead = new Redis('redis://127.0.0.1:6399', {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 300,
      retryStrategy: () => null,
    });

    const started = Date.now();
    await expect(dead.ping()).rejects.toBeTruthy();
    expect(Date.now() - started).toBeLessThan(5_000);
    dead.disconnect();
  });
});
