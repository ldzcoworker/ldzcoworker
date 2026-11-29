// =============================================================================
// Execution Budget Model — Durable, single-document CAS (P29-3)
// =============================================================================
// One document per task. Budgets never increase after creation ($min on limits),
// so retries/recovery cannot reset or expand consumed budget.

import mongoose, { Schema, Document, Model } from 'mongoose';
import type { LeaseSettlementReceipt } from '@ai-coworker/shared';

export interface BudgetDimensions {
  turns: number;
  providerCalls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  /** Estimated cost in micro-USD (integer; never float currency). */
  costMicros: number;
  toolCalls: number;
}

export interface BudgetLease {
  leaseId: string;
  executionGeneration?: number;
  sessionId?: string;
  estimated: Partial<BudgetDimensions>;
  createdAt: Date;
  expiresAt: Date;
}

export interface IExecutionBudgetDocument extends Document {
  taskId: mongoose.Types.ObjectId;
  organizationId: mongoose.Types.ObjectId;
  executionGeneration: number;
  limits: BudgetDimensions;
  consumed: BudgetDimensions;
  activeLease: BudgetLease | null;
  settlementReceipts?: LeaseSettlementReceipt<BudgetDimensions>[];
  /** True when a lease settled with unknown usage (conservative charge). */
  uncertain: boolean;
  /**
   * Audit trail of the last abandoned-lease reconciliation (P29-3g.3). Present
   * only after recovery charged an expired reservation; the values are bounded
   * shape data (ids, timestamps, charged dimensions), never payloads.
   */
  lastReconciled?: {
    leaseId: string;
    at: Date;
    outcome: 'UNKNOWN_USAGE' | 'CONFIRMED_USAGE' | 'CONFIRMED_UNUSED';
    reason?: string;
    charged?: Partial<BudgetDimensions>;
  };
  exhaustedReason?: string;
  status: 'active' | 'exhausted' | 'completed';
  version: number;
}

const dimensions = {
  turns: { type: Number, default: 0, min: 0 },
  providerCalls: { type: Number, default: 0, min: 0 },
  inputTokens: { type: Number, default: 0, min: 0 },
  outputTokens: { type: Number, default: 0, min: 0 },
  totalTokens: { type: Number, default: 0, min: 0 },
  costMicros: { type: Number, default: 0, min: 0 },
  toolCalls: { type: Number, default: 0, min: 0 },
};

const budgetSchema = new Schema<IExecutionBudgetDocument>(
  {
    taskId: { type: Schema.Types.ObjectId, ref: 'Task', required: true, unique: true },
    organizationId: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    executionGeneration: { type: Number, required: true, default: 1 },
    limits: { type: new Schema(dimensions, { _id: false }), required: true },
    consumed: { type: new Schema(dimensions, { _id: false }), required: true },
    activeLease: {
      type: new Schema(
        {
          leaseId: { type: String, required: true, maxlength: 100 },
          executionGeneration: Number,
          sessionId: { type: String, maxlength: 100 },
          estimated: { type: new Schema(dimensions, { _id: false }) },
          createdAt: { type: Date, required: true },
          expiresAt: { type: Date, required: true },
        },
        { _id: false }
      ),
      default: null,
    },
    uncertain: { type: Boolean, default: false },
    settlementReceipts: {
      type: [new Schema({
        schemaVersion: { type: Number, required: true, enum: [1] },
        leaseId: { type: String, required: true, maxlength: 100 },
        executionGeneration: { type: Number, default: null },
        sessionId: { type: String, maxlength: 100 },
        disposition: { type: String, required: true, enum: ['actual', 'conservative', 'released_unused'] },
        charged: { type: new Schema(dimensions, { _id: false }), required: true },
        settledAt: { type: Date, required: true },
      }, { _id: false })],
      default: undefined,
    },
    lastReconciled: {
      type: new Schema(
        {
          leaseId: { type: String, required: true, maxlength: 100 },
          at: { type: Date, required: true },
          outcome: {
            type: String,
            enum: ['UNKNOWN_USAGE', 'CONFIRMED_USAGE', 'CONFIRMED_UNUSED'],
            required: true,
          },
          reason: { type: String, maxlength: 100 },
          charged: { type: new Schema(dimensions, { _id: false }) },
        },
        { _id: false }
      ),
      default: undefined,
    },
    exhaustedReason: { type: String, maxlength: 100 },
    status: { type: String, enum: ['active', 'exhausted', 'completed'], default: 'active' },
    version: { type: Number, default: 0 },
  },
  { timestamps: true }
);

budgetSchema.index({ organizationId: 1, status: 1 });

export const ExecutionBudgetModel: Model<IExecutionBudgetDocument> =
  mongoose.models.ExecutionBudget ||
  mongoose.model<IExecutionBudgetDocument>('ExecutionBudget', budgetSchema);
