// =============================================================================
// Realtime Security Channel — Distributed Session Revocation (P29-1b)
// =============================================================================
// Redis Pub/Sub is BEST-EFFORT. A missed event is covered by the authoritative
// periodic revalidation (WS_SESSION_REVALIDATE_MS) and an immediate revalidation
// on subscriber reconnect. No durable bus is introduced.
//
// The publisher applies the event locally first, then publishes it; its own
// echoed message is ignored via the eventId dedupe set.

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type Redis from 'ioredis';
import { getEnvConfig } from '@ai-coworker/config';
import { createRedisSubscriber } from '../lib/redis.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('security-channel');

export const SECURITY_CHANNEL = 'ai-coworker:security:v1';

export const SECURITY_EVENT_TYPES = [
  'session.revoked',
  'user.sessions_revoked_all',
  'user.password_changed',
  'user.token_generation_changed',
  'organization.membership_removed',
  'organization.membership_role_changed',
] as const;

export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[number];

const identifier = z.string().min(1).max(64);

export const SecurityEventSchema = z
  .object({
    version: z.literal(1),
    eventId: z.string().min(8).max(80),
    type: z.enum(SECURITY_EVENT_TYPES),
    userId: identifier,
    sessionId: identifier.optional(),
    organizationId: identifier.optional(),
    membershipId: identifier.optional(),
    occurredAt: z.string().datetime(),
    sourceInstanceId: z.string().min(1).max(80),
  })
  .strict();

export type RealtimeSecurityEvent = z.infer<typeof SecurityEventSchema>;

export interface SecurityEventInput {
  type: SecurityEventType;
  userId: string;
  sessionId?: string;
  organizationId?: string;
  membershipId?: string;
  occurredAt?: string;
}

export type SecurityEventHandler = (event: RealtimeSecurityEvent) => void | Promise<void>;

interface ChannelHandlers {
  apply: SecurityEventHandler;
  revalidate: () => void | Promise<void>;
}

let handlers: ChannelHandlers | null = null;
let subscriber: Redis | null = null;
let started = false;
let subscriberReady = false;
let instanceId = `api-${process.pid}-${randomUUID().slice(0, 8)}`;

/** Bounded eventId dedupe (LRU-ish via insertion order). */
const seenEvents = new Map<string, number>();
const SEEN_LIMIT = 1000;
const SEEN_MAX_AGE_MS = 10 * 60_000;

function rememberEvent(eventId: string): boolean {
  const now = Date.now();
  if (seenEvents.has(eventId)) return false;

  seenEvents.set(eventId, now);
  while (seenEvents.size > SEEN_LIMIT) {
    const oldest = seenEvents.keys().next().value;
    if (oldest === undefined) break;
    seenEvents.delete(oldest);
  }
  for (const [id, at] of seenEvents) {
    if (now - at > SEEN_MAX_AGE_MS) seenEvents.delete(id);
    else break;
  }
  return true;
}

export function getSecurityChannelInstanceId(): string {
  return instanceId;
}

/** Test hook: deterministic instance id and dedupe reset. */
export function __configureSecurityChannelForTests(options: { instanceId?: string } = {}): void {
  if (options.instanceId) instanceId = options.instanceId;
  seenEvents.clear();
}

/** Register the local and revalidation handlers (called by the API bootstrap). */
export function configureSecurityChannel(next: ChannelHandlers | null): void {
  handlers = next;
}

export function buildSecurityEvent(input: SecurityEventInput): RealtimeSecurityEvent {
  return {
    version: 1,
    eventId: randomUUID(),
    type: input.type,
    userId: input.userId,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.organizationId ? { organizationId: input.organizationId } : {}),
    ...(input.membershipId ? { membershipId: input.membershipId } : {}),
    occurredAt: input.occurredAt ?? new Date().toISOString(),
    sourceInstanceId: instanceId,
  };
}

export function parseSecurityEvent(raw: string): RealtimeSecurityEvent | null {
  try {
    const value = JSON.parse(raw) as unknown;
    const parsed = SecurityEventSchema.safeParse(value);
    if (!parsed.success) {
      logger.warn({ issues: parsed.error.issues.length }, 'Rejected malformed security event');
      return null;
    }
    return parsed.data;
  } catch {
    logger.warn('Rejected unparseable security event');
    return null;
  }
}

export async function applySecurityEventLocally(
  event: RealtimeSecurityEvent
): Promise<void> {
  if (!handlers) return;
  try {
    await handlers.apply(event);
  } catch (error) {
    logger.error({ type: event.type, err: (error as Error).message }, 'Local security event failed');
  }
}

/**
 * Apply locally, then publish to other instances. Publish failure is logged but
 * never fails the authoritative security mutation (revalidation covers it).
 */
export async function publishSecurityEvent(input: SecurityEventInput): Promise<void> {
  const event = buildSecurityEvent(input);

  // Local instance must not depend on receiving its own Pub/Sub message.
  await applySecurityEventLocally(event);

  try {
    const { getRedisClient } = await import('../lib/redis.js');
    await getRedisClient().publish(SECURITY_CHANNEL, JSON.stringify(event));
  } catch (error) {
    logger.warn(
      { type: event.type, err: (error as Error).message },
      'Security event publish failed; periodic revalidation remains active'
    );
  }
}

/**
 * Start the subscriber. Returns a stop function.
 * On (re)connect the authoritative revalidation runs immediately.
 */
export function startSecurityChannel(): () => Promise<void> {
  if (started) return stopSecurityChannel;

  const config = getEnvConfig();
  if (!config.WS_SECURITY_CHANNEL_ENABLED) {
    logger.warn('Realtime security channel disabled by configuration');
    return stopSecurityChannel;
  }

  const localSubscriber = createRedisSubscriber();
  subscriber = localSubscriber;
  started = true;

  localSubscriber.on('ready', () => {
    subscriberReady = true;
    logger.info({ instanceId }, 'Realtime security channel subscriber ready');
    void Promise.resolve(handlers?.revalidate()).catch((error) => {
      logger.error({ err: (error as Error).message }, 'Security revalidation on reconnect failed');
    });
  });

  localSubscriber.on('message', (channel, payload) => {
    if (channel !== SECURITY_CHANNEL) return;
    const event = parseSecurityEvent(payload);
    if (!event) return;
    if (event.sourceInstanceId === instanceId) return;
    if (!rememberEvent(event.eventId)) return;
    void applySecurityEventLocally(event);
  });

  void localSubscriber
    .subscribe(SECURITY_CHANNEL)
    .catch((error) =>
      logger.error({ err: (error as Error).message }, 'Security channel subscribe failed')
    );

  logger.info({ channel: SECURITY_CHANNEL, instanceId }, 'Realtime security channel started');

  return stopSecurityChannel;
}

export async function stopSecurityChannel(): Promise<void> {
  if (!started) return;
  started = false;
  subscriberReady = false;
  const current = subscriber;
  subscriber = null;

  if (current) {
    try {
      await current.unsubscribe(SECURITY_CHANNEL);
    } catch {
      /* ignore */
    }
    try {
      await current.quit();
    } catch {
      current.disconnect();
    }
  }
  logger.info('Realtime security channel stopped');
}

export function getSecurityChannelHealth(): {
  enabled: boolean;
  started: boolean;
  subscriberReady: boolean;
} {
  return {
    enabled: getEnvConfig().WS_SECURITY_CHANNEL_ENABLED,
    started,
    subscriberReady,
  };
}

/** Test hook: clear subscriber/handlers/dedupe. */
export async function __resetSecurityChannelForTests(): Promise<void> {
  await stopSecurityChannel();
  handlers = null;
  seenEvents.clear();
}
