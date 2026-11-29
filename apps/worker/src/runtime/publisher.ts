// =============================================================================
// Worker Realtime Publisher — Durable Outbox + Redis Fan-out
// =============================================================================

import { randomUUID } from 'node:crypto';
import Redis from 'ioredis';
import { getRedisConfig } from '@ai-coworker/config';
import type { RealtimeEvent, RealtimeEventType } from '@ai-coworker/shared';
import type { RuntimeEvent } from '@ai-coworker/agent-runtime';
import {
  appendEvent,
  markPublished,
  markPublishFailure,
  listUnpublished,
} from '@ai-coworker/database';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('realtime-publisher');

const REALTIME_CHANNEL = 'ai-coworker:events';

let client: Redis | null = null;

function getClient(): Redis {
  if (client) return client;
  const config = getRedisConfig();
  client = new Redis(config.url, {
    tls: config.tls ? {} : undefined,
    maxRetriesPerRequest: 2,
    enableOfflineQueue: false,
    connectTimeout: 2_000,
    retryStrategy: (times) => (times > 3 ? null : Math.min(times * 200, 1_000)),
  });
  client.on('error', (err) => logger.warn({ err: err.message }, 'Realtime publisher Redis error'));
  return client;
}

async function rawPublish(envelope: RealtimeEvent): Promise<void> {
  await getClient().publish(REALTIME_CHANNEL, JSON.stringify(envelope));
}

/**
 * Persist then publish. Publication failures are recorded and retried by the
 * outbox sweeper; they never interrupt task execution.
 */
export async function publishEvent(
  type: RealtimeEventType,
  organizationId: string,
  fields: Omit<Partial<RealtimeEvent>, 'id' | 'type' | 'organizationId' | 'timestamp'> = {}
): Promise<void> {
  const id = randomUUID();
  const timestamp = new Date().toISOString();

  let sequence: number | undefined;
  try {
    const stored = await appendEvent({
      eventId: id,
      organizationId,
      type,
      ...(fields.taskId ? { taskId: fields.taskId } : {}),
      ...(fields.sessionId ? { sessionId: fields.sessionId } : {}),
      ...(fields.employeeId ? { employeeId: fields.employeeId } : {}),
      ...(fields.data ? { payload: fields.data } : {}),
    });
    sequence = stored.sequence;
  } catch (error) {
    logger.error({ err: error, type }, 'Failed to persist realtime event');
    return;
  }

  const envelope: RealtimeEvent = {
    id,
    type,
    organizationId,
    ...(sequence !== undefined ? { sequence } : {}),
    timestamp,
    ...(fields.taskId ? { taskId: fields.taskId } : {}),
    ...(fields.sessionId ? { sessionId: fields.sessionId } : {}),
    ...(fields.employeeId ? { employeeId: fields.employeeId } : {}),
    ...(fields.data ? { data: fields.data } : {}),
  };

  try {
    await rawPublish(envelope);
    await markPublished(id);
  } catch (error) {
    await markPublishFailure(id, error instanceof Error ? error.message : String(error));
    logger.warn({ err: error, type }, 'Realtime publish failed (queued for retry)');
  }
}

/** Re-publish events that were persisted but never delivered. */
export async function flushOutbox(limit = 100): Promise<number> {
  const pending = await listUnpublished(limit);
  let flushed = 0;

  for (const evt of pending) {
    try {
      await rawPublish({
        id: evt.eventId,
        type: evt.type as RealtimeEventType,
        organizationId: evt.organizationId,
        sequence: evt.sequence,
        timestamp: evt.createdAt.toISOString(),
        ...(evt.taskId ? { taskId: evt.taskId } : {}),
        ...(evt.sessionId ? { sessionId: evt.sessionId } : {}),
        ...(evt.employeeId ? { employeeId: evt.employeeId } : {}),
        ...(evt.payload ? { data: evt.payload } : {}),
      });
      await markPublished(evt.eventId);
      flushed += 1;
    } catch (error) {
      await markPublishFailure(evt.eventId, error instanceof Error ? error.message : String(error));
    }
  }

  return flushed;
}

/**
 * Map an internal runtime event to a public realtime event.
 * Terminal task events are published by the task ports instead, so they are
 * intentionally not mapped here (avoids duplicates).
 */
export function mapRuntimeEvent(event: RuntimeEvent): {
  type: RealtimeEventType;
  fields: Omit<Partial<RealtimeEvent>, 'id' | 'type' | 'organizationId' | 'timestamp'>;
} | null {
  const base = {
    taskId: event.taskId,
    sessionId: event.sessionId,
    ...(event.stepNumber !== undefined ? { data: { step: event.stepNumber } } : {}),
  };

  switch (event.type) {
    case 'runtime.step.completed':
      return {
        type: 'task.progress',
        fields: {
          ...base,
          data: {
            step: event.stepNumber,
            stepType: event.data?.stepType,
            status: event.data?.status,
          },
        },
      };

    case 'runtime.tool.requested':
      return {
        type: 'tool.started',
        fields: {
          ...base,
          data: {
            tool: event.data?.tool,
            toolCallId: event.data?.toolCallId,
            step: event.stepNumber,
          },
        },
      };

    case 'runtime.tool.completed':
      return {
        type: 'tool.completed',
        fields: {
          ...base,
          data: {
            tool: event.data?.tool,
            toolCallId: event.data?.toolCallId,
            isError: event.data?.isError,
            durationMs: event.data?.durationMs,
            approvalRequired: event.data?.approvalRequired,
          },
        },
      };

    case 'runtime.approval.required':
      return {
        type: 'approval.required',
        fields: {
          ...base,
          data: {
            approvalId: event.data?.approvalId,
            tool: event.data?.tool,
          },
        },
      };

    default:
      return null;
  }
}

/** Forward a runtime event to subscribers. */
export async function publishRuntimeEvent(
  event: RuntimeEvent,
  organizationId: string
): Promise<void> {
  const mapped = mapRuntimeEvent(event);
  if (!mapped) return;
  await publishEvent(mapped.type, organizationId, mapped.fields);
}

export async function closePublisher(): Promise<void> {
  if (!client) return;
  try {
    await client.quit();
  } catch {
    client.disconnect();
  }
  client = null;
}
