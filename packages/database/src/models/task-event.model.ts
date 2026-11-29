// =============================================================================
// Task Event Model — Append-Only Audit/History Trail
// =============================================================================

import mongoose, { Schema, Document, Model } from 'mongoose';
import type { TaskEventType, TaskEventActorType } from '@ai-coworker/shared';

export interface ITaskEventDocument extends Document {
  taskId: mongoose.Types.ObjectId;
  organizationId: mongoose.Types.ObjectId;
  eventType: TaskEventType;
  timestamp: Date;
  actorType: TaskEventActorType;
  actorId?: mongoose.Types.ObjectId;
  payload?: Record<string, unknown>;
}

const taskEventSchema = new Schema<ITaskEventDocument>(
  {
    taskId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Task',
      required: true,
      index: true,
    },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
    },
    eventType: {
      type: String,
      enum: [
        'task.created', 'task.updated', 'task.assigned', 'task.queued',
        'task.started', 'task.progress', 'task.waiting_for_input',
        'task.completed', 'task.failed', 'task.cancelled', 'task.retried',
      ],
      required: true,
    },
    timestamp: {
      type: Date,
      default: Date.now,
    },
    actorType: {
      type: String,
      enum: ['user', 'system', 'employee'],
      required: true,
    },
    actorId: {
      type: mongoose.Schema.Types.ObjectId,
      default: undefined,
    },
    payload: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
  },
  {
    timestamps: false,
    toJSON: {
      transform: (_doc: any, ret: any) => {
        if (ret.__v !== undefined) delete ret.__v;
        return ret;
      },
    },
  }
);

// Index for efficient task history queries
taskEventSchema.index({ taskId: 1, timestamp: -1 });
taskEventSchema.index({ organizationId: 1, timestamp: -1 });

export const TaskEventModel: Model<ITaskEventDocument> =
  mongoose.models.TaskEvent || mongoose.model<ITaskEventDocument>('TaskEvent', taskEventSchema);
