// =============================================================================
// INTEGRATION — Durable Events: Sequence, Outbox, Replay (MongoDB + Redis)
// =============================================================================

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  connectTestDb,
  disconnectTestDb,
  clearTestDb,
  createActor,
} from '../test-utils/db.js';
import {
  appendEvent,
  allocateSequence,
  getLatestSequence,
  listEventsAfter,
  listUnpublished,
  markPublished,
  prunePublishedEvents,
  RealtimeEventModel,
  EventSequenceModel,
} from '@ai-coworker/database';
import { publishEvent, flushOutbox, buildEvent } from '../realtime/publish.js';
import { getRedisClient, disconnectRedis } from '../lib/redis.js';

describe('INTEGRATION: durable realtime events', () => {
  beforeAll(async () => {
    await connectTestDb();
    // Redis must be reachable for these assertions.
    await getRedisClient().ping();
  });

  afterAll(async () => {
    await disconnectRedis();
    await disconnectTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
    await RealtimeEventModel.deleteMany({});
    await EventSequenceModel.deleteMany({});
  });

  it('allocates strictly increasing sequences per organization', async () => {
    const a = await createActor({ email: 'seq-a@test' });
    const b = await createActor({ email: 'seq-b@test' });

    const a1 = await allocateSequence(a.organizationId);
    const a2 = await allocateSequence(a.organizationId);
    const b1 = await allocateSequence(b.organizationId);

    expect(a2).toBe(a1 + 1);
    expect(b1).toBe(1); // independent counter
    expect(await getLatestSequence(a.organizationId)).toBe(a2);
  });

  it('assigns a sequence when appending an event and is idempotent on eventId', async () => {
    const actor = await createActor({ email: 'append@test' });

    const first = await appendEvent({
      eventId: 'evt-1',
      organizationId: actor.organizationId,
      type: 'task.created',
      taskId: '507f1f77bcf86cd799439011',
      payload: { title: 'x' },
    });

    const again = await appendEvent({
      eventId: 'evt-1',
      organizationId: actor.organizationId,
      type: 'task.created',
    });

    expect(first.sequence).toBe(1);
    expect(again.sequence).toBe(1);
    expect(await RealtimeEventModel.countDocuments({ eventId: 'evt-1' })).toBe(1);
  });

  it('replays events after a cursor in sequence order', async () => {
    const actor = await createActor({ email: 'replay@test' });

    for (let i = 1; i <= 5; i += 1) {
      await appendEvent({
        eventId: `replay-${i}`,
        organizationId: actor.organizationId,
        type: 'task.progress',
        payload: { step: i },
      });
    }

    const after2 = await listEventsAfter(actor.organizationId, 2, 100);
    expect(after2.map((e) => e.sequence)).toEqual([3, 4, 5]);

    const limited = await listEventsAfter(actor.organizationId, 0, 2);
    expect(limited.map((e) => e.sequence)).toEqual([1, 2]);
  });

  it('never replays another organization’s events', async () => {
    const a = await createActor({ email: 'iso-a@test' });
    const b = await createActor({ email: 'iso-b@test' });

    await appendEvent({ eventId: 'a-1', organizationId: a.organizationId, type: 'task.created' });
    await appendEvent({ eventId: 'b-1', organizationId: b.organizationId, type: 'task.created' });

    const forB = await listEventsAfter(b.organizationId, 0, 100);
    expect(forB.map((e) => e.eventId)).toEqual(['b-1']);
  });

  it('persists, publishes to Redis and marks the event published', async () => {
    const actor = await createActor({ email: 'publish@test' });

    // Observe the Redis channel to prove an actual publish happened.
    const subscriber = getRedisClient().duplicate();
    const received: string[] = [];
    subscriber.on('message', (_c, payload) => received.push(payload));
    await subscriber.subscribe('ai-coworker:events');

    const event = buildEvent('task.created', actor.organizationId, {
      taskId: '507f1f77bcf86cd799439012',
      data: { title: 'published' },
    });
    const published = await publishEvent(event);

    await new Promise((r) => setTimeout(r, 300));

    expect(published.sequence).toBe(1);
    const stored = await RealtimeEventModel.findOne({ eventId: event.id }).lean();
    expect(stored?.publishedAt).toBeInstanceOf(Date);

    expect(received.length).toBeGreaterThan(0);
    const parsed = JSON.parse(received[received.length - 1]!);
    expect(parsed.id).toBe(event.id);
    expect(parsed.sequence).toBe(1);

    await subscriber.unsubscribe('ai-coworker:events');
    subscriber.disconnect();
  });

  it('retries unpublished events through the outbox sweeper', async () => {
    const actor = await createActor({ email: 'sweep@test' });

    // Simulate a crash between persist and publish.
    await appendEvent({
      eventId: 'unsent-1',
      organizationId: actor.organizationId,
      type: 'task.failed',
      payload: { error: 'boom' },
    });

    const pendingBefore = await listUnpublished(10);
    expect(pendingBefore).toHaveLength(1);

    const flushed = await flushOutbox(10);
    expect(flushed).toBe(1);

    const stored = await RealtimeEventModel.findOne({ eventId: 'unsent-1' }).lean();
    expect(stored?.publishedAt).toBeInstanceOf(Date);
    expect(await listUnpublished(10)).toHaveLength(0);
  });

  it('prunes only published events older than the cutoff', async () => {
    const actor = await createActor({ email: 'prune@test' });

    const old = await appendEvent({
      eventId: 'old-1',
      organizationId: actor.organizationId,
      type: 'task.completed',
    });
    await markPublished(old.eventId);
    await RealtimeEventModel.updateOne(
      { eventId: 'old-1' },
      { $set: { publishedAt: new Date(Date.now() - 8 * 24 * 3600 * 1000) } }
    );

    await appendEvent({
      eventId: 'fresh-1',
      organizationId: actor.organizationId,
      type: 'task.completed',
    });

    const removed = await prunePublishedEvents(new Date(Date.now() - 7 * 24 * 3600 * 1000));
    expect(removed).toBe(1);
    expect(await RealtimeEventModel.countDocuments({})).toBe(1);
  });
});
