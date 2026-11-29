// =============================================================================
// INTEGRATION — Distributed security channel (cross-process, real Redis)
// =============================================================================
// A real child process subscribes with the same production channel code; the
// parent publishes events and observes delivery, dedupe and malformed rejection.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { connectTestDb, disconnectTestDb } from '../test-utils/db.js';
import { getRedisClient, disconnectRedis } from '../lib/redis.js';
import {
  SECURITY_CHANNEL,
  buildSecurityEvent,
  __resetSecurityChannelForTests,
} from '../realtime/security-channel.js';

let child: ChildProcess;
let output = '';

function waitFor(predicate: () => boolean, timeoutMs = 15_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate()) {
        clearInterval(timer);
        resolve();
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('timeout waiting for child output'));
      }
    }, 50);
  });
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('INTEGRATION: distributed security channel', () => {
  beforeAll(async () => {
    await connectTestDb();
    child = spawn(
      process.execPath,
      ['--import', 'tsx', path.resolve('src/test-utils/security-subscriber-child.ts')],
      {
        cwd: process.cwd(),
        env: { ...process.env, WS_SECURITY_CHANNEL_ENABLED: 'true' },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    child.stdout?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      output += chunk.toString();
    });

    await waitFor(() => output.includes('READY'));
  });

  afterAll(async () => {
    child?.kill('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (child && !child.killed) child.kill('SIGKILL');
    await __resetSecurityChannelForTests();
    await disconnectRedis();
    await disconnectTestDb();
  });

  it('delivers an event published by another process', async () => {
    const userId = randomUUID().replace(/-/g, '').slice(0, 24);
    const event = buildSecurityEvent({
      type: 'session.revoked',
      userId,
      sessionId: randomUUID().replace(/-/g, '').slice(0, 24),
    });
    event.sourceInstanceId = 'publisher-under-test';

    await getRedisClient().publish(SECURITY_CHANNEL, JSON.stringify(event));
    await waitFor(() => output.includes(event.eventId));

    expect(output).toContain(`EVENT ${event.eventId} session.revoked`);
  });

  it('handles a duplicate publication exactly once (idempotent consumer)', async () => {
    const userId = randomUUID().replace(/-/g, '').slice(0, 24);
    const event = buildSecurityEvent({
      type: 'user.sessions_revoked_all',
      userId,
    });
    event.sourceInstanceId = 'publisher-under-test';
    const payload = JSON.stringify(event);

    await getRedisClient().publish(SECURITY_CHANNEL, payload);
    await getRedisClient().publish(SECURITY_CHANNEL, payload);
    await waitFor(() => output.includes(event.eventId));
    await wait(250);

    const occurrences = output.split(`EVENT ${event.eventId}`).length - 1;
    expect(occurrences).toBe(1);
  });

  it('rejects a malformed event without crashing the subscriber', async () => {
    await getRedisClient().publish(SECURITY_CHANNEL, '{not-json');

    const invalid = {
      version: 1,
      eventId: 'invalid-event',
      type: 'unknown.type',
      userId: 'u1',
      occurredAt: new Date().toISOString(),
      sourceInstanceId: 'publisher-under-test',
    };
    await getRedisClient().publish(SECURITY_CHANNEL, JSON.stringify(invalid));
    await wait(250);

    expect(output).not.toContain('EVENT invalid-event');

    // The subscriber is still alive and processes the next valid event.
    const userId = randomUUID().replace(/-/g, '').slice(0, 24);
    const valid = buildSecurityEvent({ type: 'user.password_changed', userId });
    valid.sourceInstanceId = 'publisher-under-test';
    await getRedisClient().publish(SECURITY_CHANNEL, JSON.stringify(valid));
    await waitFor(() => output.includes(valid.eventId));
    expect(output).toContain(`EVENT ${valid.eventId} user.password_changed`);
  });
});
