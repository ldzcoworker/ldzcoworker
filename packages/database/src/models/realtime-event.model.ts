// =============================================================================
// Realtime Event Outbox + Per-Organization Sequence (Durable Events)
// =============================================================================
// Redis pub/sub is fan-out only; this collection is the durable record used for
// replay after reconnects and for re-publishing after a crash.

import mongoose, { Schema, Document, Model } from 'mongoose';

export interface IRealtimeEventDocument extends Document {
  eventId: string;
  organizationId: mongoose.Types.ObjectId;
  sequence: number;
  type: string;
  taskId?: mongoose.Types.ObjectId;
  sessionId?: mongoose.Types.ObjectId;
  employeeId?: mongoose.Types.ObjectId;
  payload?: Record<string, unknown>;
  createdAt: Date;
  publishedAt?: Date;
  attempts: number;
  lastError?: string;
}

const realtimeEventSchema = new Schema<IRealtimeEventDocument>(
  {
    eventId: { type: String, required: true, unique: true, maxlength: 100 },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    sequence: { type: Number, required: true },
    type: { type: String, required: true, maxlength: 100 },
    taskId: { type: mongoose.Schema.Types.ObjectId, default: undefined },
    sessionId: { type: mongoose.Schema.Types.ObjectId, default: undefined },
    employeeId: { type: mongoose.Schema.Types.ObjectId, default: undefined },
    payload: { type: Schema.Types.Mixed, default: undefined },
    createdAt: { type: Date, default: Date.now },
    publishedAt: { type: Date, default: undefined },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: undefined, maxlength: 1000 },
  },
  { timestamps: false }
);

// Cursor replay: fetch events after a sequence for one organization.
realtimeEventSchema.index({ organizationId: 1, sequence: 1 }, { unique: true });
// Publisher sweeper: unpublished events ordered by creation.
realtimeEventSchema.index({ publishedAt: 1, createdAt: 1 });

export const RealtimeEventModel: Model<IRealtimeEventDocument> =
  mongoose.models.RealtimeEvent ||
  mongoose.model<IRealtimeEventDocument>('RealtimeEvent', realtimeEventSchema);

// -----------------------------------------------------------------------------
// Sequence counters
// -----------------------------------------------------------------------------

export interface IEventSequenceDocument extends Document {
  organizationId: mongoose.Types.ObjectId;
  sequence: number;
}

const eventSequenceSchema = new Schema<IEventSequenceDocument>(
  {
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      unique: true,
    },
    sequence: { type: Number, required: true, default: 0 },
  },
  { timestamps: false }
);

export const EventSequenceModel: Model<IEventSequenceDocument> =
  mongoose.models.EventSequence ||
  mongoose.model<IEventSequenceDocument>('EventSequence', eventSequenceSchema);
