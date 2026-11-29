// =============================================================================
// Tool Execution Receipt Model — Idempotency & Audit Trail
// =============================================================================

import mongoose, { Schema, Document, Model } from 'mongoose';

export type ReceiptStatus = 'running' | 'completed' | 'failed' | 'interrupted';

export interface IToolExecutionReceiptDocument extends Document {
  organizationId: mongoose.Types.ObjectId;
  taskId: mongoose.Types.ObjectId;
  sessionId: mongoose.Types.ObjectId;
  employeeId: mongoose.Types.ObjectId;
  toolName: string;
  toolVersion: string;
  argumentsHash: string;
  idempotencyKey: string;
  status: ReceiptStatus;
  startedAt: Date;
  completedAt?: Date;
  /** Bounded, sanitized output preview. Never secrets. */
  outputPreview?: string;
  errorCode?: string;
  retryCount: number;
  /** Fencing generation that wrote this receipt. */
  executionGeneration?: number;
  /**
   * True when the runtime cannot prove whether the side effect happened
   * (crash/stale lease). Such receipts are never auto-retried for
   * non-idempotent tools and require operator reconciliation.
   */
  uncertain?: boolean;
  reconciliation?: {
    outcome: 'completed' | 'failed';
    note?: string;
    at: Date;
  };
}

const receiptSchema = new Schema<IToolExecutionReceiptDocument>(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    taskId: { type: mongoose.Schema.Types.ObjectId, ref: 'Task', required: true, index: true },
    sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'AgentSession', required: true, index: true },
    employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'Employee', required: true },
    toolName: { type: String, required: true, maxlength: 200 },
    toolVersion: { type: String, required: true, maxlength: 50 },
    argumentsHash: { type: String, required: true, maxlength: 128 },
    idempotencyKey: { type: String, required: true, maxlength: 512, unique: true },
    status: {
      type: String,
      enum: ['running', 'completed', 'failed', 'interrupted'],
      default: 'running',
      required: true,
    },
    startedAt: { type: Date, default: Date.now },
    completedAt: { type: Date, default: undefined },
    outputPreview: { type: String, default: undefined, maxlength: 4000 },
    errorCode: { type: String, default: undefined, maxlength: 100 },
    retryCount: { type: Number, default: 0 },
    executionGeneration: { type: Number, default: undefined },
    uncertain: { type: Boolean, default: false },
    reconciliation: {
      type: {
        outcome: { type: String, enum: ['completed', 'failed'] },
        note: { type: String, maxlength: 1000 },
        at: { type: Date },
      },
      default: undefined,
    },
  },
  { timestamps: false }
);

receiptSchema.index({ taskId: 1, startedAt: -1 });
receiptSchema.index({ status: 1, startedAt: 1 });
receiptSchema.index({ organizationId: 1, status: 1, startedAt: -1 });

export const ToolExecutionReceiptModel: Model<IToolExecutionReceiptDocument> =
  mongoose.models.ToolExecutionReceipt ||
  mongoose.model<IToolExecutionReceiptDocument>('ToolExecutionReceipt', receiptSchema);
