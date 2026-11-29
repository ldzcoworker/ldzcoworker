// =============================================================================
// Durable Realtime Publisher — Persist → Publish → Mark
// =============================================================================
// Every event is written to the outbox first, so a crash between persist and
// publish is recoverable by the sweeper. Redis is fan-out, not the record.

import { randomUUID } from 'node:crypto';
import type { RealtimeEvent, RealtimeEventType } from '@ai-coworker/shared';
import {
  appendEvent,
  markPublished,
  markPublishFailure,
  listUnpublished,
} from '@ai-coworker/database';
import { getRedisClient } from '../lib/redis.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('realtime-publish');

export const REALTIME_CHANNEL = 'ai-coworker:events';

export interface BuildEventFields {
  taskId?: string;
  sessionId?: string;
  employeeId?: string;
  data?: Record<string, unknown>;
}

/** Build the event envelope (id/timestamp) without persisting it. */
export function buildEvent(
  type: RealtimeEventType,
  organizationId: string,
  fields: BuildEventFields = {}
): RealtimeEvent {
  return {
    id: randomUUID(),
    type,
    organizationId,
    timestamp: new Date().toISOString(),
    ...(fields.taskId ? { taskId: fields.taskId } : {}),
    ...(fields.sessionId ? { sessionId: fields.sessionId } : {}),
    ...(fields.employeeId ? { employeeId: fields.employeeId } : {}),
    ...(fields.data ? { data: fields.data } : {}),
  };
}

/**
 * Persist an event durably, then publish it. Publication failure is recorded
 * (attempts/lastError) and retried by the sweeper; it never fails the caller.
 */
export async function publishEvent(event: RealtimeEvent): Promise<RealtimeEvent> {
  let stored;
  try {
    stored = await appendEvent({
      eventId: event.id,
      organizationId: event.organizationId,
      type: event.type,
      ...(event.taskId ? { taskId: event.taskId } : {}),
      ...(event.sessionId ? { sessionId: event.sessionId } : {}),
      ...(event.employeeId ? { employeeId: event.employeeId } : {}),
      ...(event.data ? { payload: event.data } : {}),
    });
  } catch (error) {
    logger.error({ err: error, type: event.type }, 'Failed to persist realtime event');
    return event;
  }

  const withSequence: RealtimeEvent = { ...event, sequence: stored.sequence };

  try {
    await getRedisClient().publish(REALTIME_CHANNEL, JSON.stringify(withSequence));
    await markPublished(event.id);
  } catch (error) {
    await markPublishFailure(event.id, error instanceof Error ? error.message : String(error));
    logger.warn({ err: error, type: event.type }, 'Realtime publish failed (queued for retry)');
  }

  return withSequence;
}

let sweeper: ReturnType<typeof setInterval> | null = null;

/**
 * Retry unpublished events. Started by the API process; safe to run in
 * multiple processes because publishing is idempotent for consumers
 * (clients dedupe by event id / sequence).
 */
export async function flushOutbox(limit = 100): Promise<number> {
  const pending = await listUnpublished(limit);
  let flushed = 0;

  for (const evt of pending) {
    const envelope: RealtimeEvent = {
      id: evt.eventId,
      type: evt.type as RealtimeEventType,
      organizationId: evt.organizationId,
      sequence: evt.sequence,
      timestamp: evt.createdAt.toISOString(),
      ...(evt.taskId ? { taskId: evt.taskId } : {}),
      ...(evt.sessionId ? { sessionId: evt.sessionId } : {}),
      ...(evt.employeeId ? { employeeId: evt.employeeId } : {}),
      ...(evt.payload ? { data: evt.payload } : {}),
    };

    try {
      await getRedisClient().publish(REALTIME_CHANNEL, JSON.stringify(envelope));
      await markPublished(evt.eventId);
      flushed += 1;
    } catch (error) {
      await markPublishFailure(evt.eventId, error instanceof Error ? error.message : String(error));
    }
  }

  return flushed;
}

/** Start the periodic outbox sweeper (API process). */
export function startOutboxSweeper(intervalMs = 10_000): void {
  if (sweeper) return;
  sweeper = setInterval(() => {
    void flushOutbox().catch(() => {});
  }, intervalMs);
  sweeper.unref?.();
}

export function stopOutboxSweeper(): void {
  if (sweeper) clearInterval(sweeper);
  sweeper = null;
}

// -----------------------------------------------------------------------------
// Redis → local WebSocket fan-out
// -----------------------------------------------------------------------------

let bridgeStarted = false;

export function startRealtimeBridge(): void {
  if (bridgeStarted) return;
  bridgeStarted = true;

  const subscriber = getRedisClient().duplicate();

  subscriber.on('message', (channel, payload) => {
    if (channel !== REALTIME_CHANNEL) return;
    try {
      const event = JSON.parse(payload) as RealtimeEvent;
      // Imported lazily to avoid a cycle with the ws-server module.
      void import('./ws-server.js').then(({ getBroadcaster }) => {
        getBroadcaster().broadcast(event);
      });
    } catch {
      logger.warn('Dropped malformed realtime event');
    }
  });

  subscriber
    .subscribe(REALTIME_CHANNEL)
    .then(() => logger.info({ channel: REALTIME_CHANNEL }, 'Realtime bridge subscribed'))
    .catch((error) => logger.error({ err: error }, 'Failed to subscribe to realtime channel'));
}

export async function stopRealtimeBridge(): Promise<void> {
  bridgeStarted = false;
}
