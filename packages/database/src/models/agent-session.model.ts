// =============================================================================
// Agent Session Model — One Isolated Execution Session
// =============================================================================

import mongoose, { Schema, Document, Model } from 'mongoose';
import { assertAttemptIndexes } from '../agents/provider-attempts.js';

export type AgentSessionStatus = 'active' | 'suspended' | 'completed' | 'failed' | 'cancelled';

export interface IAgentSessionDocument extends Document {
  taskId: mongoose.Types.ObjectId;
  organizationId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  employeeVersion: number;
  status: AgentSessionStatus;
  currentStep: number;
  /** Set only on insert when every turn will use the non-expiring attempt ledger. */
  attemptHistoryFromStart?: boolean;
  startedAt: Date;
  lastActivityAt: Date;
  completedAt?: Date;
  metadata?: Record<string, unknown>;
}

const agentSessionSchema = new Schema<IAgentSessionDocument>(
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
      index: true,
    },
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Employee',
      required: true,
    },
    employeeVersion: { type: Number, required: true, default: 1 },
    status: {
      type: String,
      enum: ['active', 'suspended', 'completed', 'failed', 'cancelled'],
      default: 'active',
      index: true,
    },
    currentStep: { type: Number, default: 0 },
    attemptHistoryFromStart: { type: Boolean, immutable: true },
    startedAt: { type: Date, default: Date.now },
    lastActivityAt: { type: Date, default: Date.now, index: true },
    completedAt: { type: Date, default: undefined },
    metadata: { type: Schema.Types.Mixed, default: undefined },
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

// At most ONE active session per task — hard duplicate-execution guard.
agentSessionSchema.pre('save', async function () {
  if (this.isNew && this.attemptHistoryFromStart === true) await assertAttemptIndexes();
});

agentSessionSchema.index(
  { taskId: 1 },
  { unique: true, partialFilterExpression: { status: 'active' }, name: 'one_active_session_per_task' }
);
agentSessionSchema.index({ status: 1, lastActivityAt: 1 });

export const AgentSessionModel: Model<IAgentSessionDocument> =
  mongoose.models.AgentSession ||
  mongoose.model<IAgentSessionDocument>('AgentSession', agentSessionSchema);
