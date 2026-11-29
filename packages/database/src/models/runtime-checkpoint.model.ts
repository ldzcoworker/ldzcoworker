// =============================================================================
// Runtime Checkpoint Model — Fenced, versioned, tenant-scoped (P29-3)
// =============================================================================
// One checkpoint per task. Checkpoints never contain prompts, tool arguments or
// outputs; they store cursors/references and the execution generation that wrote
// them.

import mongoose, { Schema, Document, Model } from 'mongoose';

export interface IRuntimeCheckpointDocument extends Document {
  taskId: mongoose.Types.ObjectId;
  organizationId: mongoose.Types.ObjectId;
  executionGeneration: number;
  version: number;
  sessionId?: mongoose.Types.ObjectId;
  lastCommittedStep: number;
  messageCursor: number;
  lastReceiptId?: string;
  pendingApprovalId?: string;
  budgetVersion: number;
  status: 'in_progress' | 'awaiting_approval' | 'completed' | 'uncertain';
  restoredAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const checkpointSchema = new Schema<IRuntimeCheckpointDocument>(
  {
    taskId: { type: Schema.Types.ObjectId, ref: 'Task', required: true, unique: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    executionGeneration: { type: Number, required: true },
    version: { type: Number, required: true, default: 1 },
    sessionId: { type: Schema.Types.ObjectId, ref: 'AgentSession' },
    lastCommittedStep: { type: Number, default: 0, min: 0 },
    messageCursor: { type: Number, default: 0, min: 0 },
    lastReceiptId: { type: String, maxlength: 100 },
    pendingApprovalId: { type: String, maxlength: 100 },
    budgetVersion: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ['in_progress', 'awaiting_approval', 'completed', 'uncertain'],
      default: 'in_progress',
      index: true,
    },
    restoredAt: { type: Date },
  },
  { timestamps: true }
);

checkpointSchema.index({ organizationId: 1, status: 1 });

export const RuntimeCheckpointModel: Model<IRuntimeCheckpointDocument> =
  mongoose.models.RuntimeCheckpoint ||
  mongoose.model<IRuntimeCheckpointDocument>('RuntimeCheckpoint', checkpointSchema);
