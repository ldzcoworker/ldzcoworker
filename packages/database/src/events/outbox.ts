// =============================================================================
// Durable Event Store — Sequence Allocation, Outbox, Cursor Replay
// =============================================================================

import mongoose from 'mongoose';
import {
  RealtimeEventModel,
  EventSequenceModel,
  type IRealtimeEventDocument,
} from '../models/realtime-event.model.js';

export interface AppendEventInput {
  eventId: string;
  organizationId: string;
  type: string;
  taskId?: string;
  sessionId?: string;
  employeeId?: string;
  payload?: Record<string, unknown>;
}

export interface StoredEvent {
  eventId: string;
  organizationId: string;
  sequence: number;
  type: string;
  taskId?: string;
  sessionId?: string;
  employeeId?: string;
  payload?: Record<string, unknown>;
  createdAt: Date;
  publishedAt?: Date;
}

function toStored(doc: IRealtimeEventDocument): StoredEvent {
  return {
    eventId: doc.eventId,
    organizationId: doc.organizationId.toString(),
    sequence: doc.sequence,
    type: doc.type,
    ...(doc.taskId ? { taskId: doc.taskId.toString() } : {}),
    ...(doc.sessionId ? { sessionId: doc.sessionId.toString() } : {}),
    ...(doc.employeeId ? { employeeId: doc.employeeId.toString() } : {}),
    ...(doc.payload ? { payload: doc.payload } : {}),
    createdAt: doc.createdAt,
    ...(doc.publishedAt ? { publishedAt: doc.publishedAt } : {}),
  };
}

/**
 * Atomically allocate the next sequence number for an organization.
 * Sequences are per organization and strictly increasing.
 */
export async function allocateSequence(organizationId: string): Promise<number> {
  const doc = await EventSequenceModel.findOneAndUpdate(
    { organizationId: new mongoose.Types.ObjectId(organizationId) },
    { $inc: { sequence: 1 } },
    { upsert: true, new: true }
  ).lean();

  if (!doc) throw new Error('Failed to allocate event sequence');
  return doc.sequence;
}

/**
 * Persist an event durably before it is published.
 * Idempotent on `eventId` (unique index); a duplicate returns the stored event.
 */
export async function appendEvent(input: AppendEventInput): Promise<StoredEvent> {
  const existing = await RealtimeEventModel.findOne({ eventId: input.eventId }).lean();
  if (existing) return toStored(existing as unknown as IRealtimeEventDocument);

  const sequence = await allocateSequence(input.organizationId);

  const doc = await RealtimeEventModel.create({
    eventId: input.eventId,
    organizationId: input.organizationId,
    sequence,
    type: input.type,
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.employeeId ? { employeeId: input.employeeId } : {}),
    ...(input.payload ? { payload: input.payload } : {}),
    createdAt: new Date(),
    attempts: 0,
  });

  return toStored(doc);
}

export async function markPublished(eventId: string): Promise<void> {
  await RealtimeEventModel.updateOne(
    { eventId, publishedAt: { $exists: false } },
    { $set: { publishedAt: new Date() } }
  );
}

export async function markPublishFailure(eventId: string, error: string): Promise<void> {
  await RealtimeEventModel.updateOne(
    { eventId },
    { $inc: { attempts: 1 }, $set: { lastError: error.slice(0, 1000) } }
  );
}

/** Events to (re)publish: never published, or failed fewer than `maxAttempts` times. */
export async function listUnpublished(limit = 100, maxAttempts = 5): Promise<StoredEvent[]> {
  const docs = await RealtimeEventModel.find({
    publishedAt: { $exists: false },
    attempts: { $lt: maxAttempts },
  })
    .sort({ createdAt: 1 })
    .limit(limit)
    .lean();

  return docs.map((d) => toStored(d as unknown as IRealtimeEventDocument));
}

/** Cursor replay: events with `sequence > after`, oldest first. */
export async function listEventsAfter(
  organizationId: string,
  after: number,
  limit = 100
): Promise<StoredEvent[]> {
  const docs = await RealtimeEventModel.find({
    organizationId,
    sequence: { $gt: after },
  })
    .sort({ sequence: 1 })
    .limit(Math.min(Math.max(limit, 1), 200))
    .lean();

  return docs.map((d) => toStored(d as unknown as IRealtimeEventDocument));
}

/** Latest sequence for an organization (0 when no events exist yet). */
export async function getLatestSequence(organizationId: string): Promise<number> {
  const doc = await EventSequenceModel.findOne({ organizationId }).lean();
  return doc?.sequence ?? 0;
}

/**
 * Retention: delete published events older than `before`.
 * Returns the number removed.
 */
export async function prunePublishedEvents(before: Date): Promise<number> {
  const result = await RealtimeEventModel.deleteMany({
    publishedAt: { $exists: true, $lt: before },
  });
  return result.deletedCount ?? 0;
}
