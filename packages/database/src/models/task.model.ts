// =============================================================================
// Task Mongoose Model — Durable Business Object
// =============================================================================

import mongoose, { Schema, Document, Model } from 'mongoose';
import { readTaskDelegation, type TaskDelegationFields } from './task-delegation.js';
import { parseProviderExecution } from '@ai-coworker/shared';
import type { TaskStatus, TaskPriority, TaskExecutionMode } from '@ai-coworker/shared';

export interface ITaskDocument extends Document, TaskDelegationFields {
  organizationId: mongoose.Types.ObjectId;
  createdBy: mongoose.Types.ObjectId;
  assignedEmployeeId?: mongoose.Types.ObjectId;
  title: string;
  description: string;
  input: Record<string, unknown>;
  status: TaskStatus;
  priority: TaskPriority;
  executionMode: TaskExecutionMode;
  scheduledAt?: Date;
  startedAt?: Date;
  completedAt?: Date;
  cancelledAt?: Date;
  failedAt?: Date;
  result?: Record<string, unknown>;
  error?: string;
  progress?: number;
  metadata?: Record<string, unknown>;
  /** Monotonic fencing token; incremented on every successful claim. */
  executionGeneration: number;
  /** Opt-in at task creation only. Legacy BSON session id or versioned fallback execution marker. */
  providerLedgerSessionV1?: mongoose.Types.ObjectId | string;
  /** A pinned task cannot be claimed while recovery owns or has quarantined it. */
  providerLedgerRecovery?: 'inspecting' | 'resume' | 'blocked';
  /** Worker that currently owns the execution. */
  executionOwner?: string;
  /** Short lease held while a tool side effect is in flight. */
  executionLockedUntil?: Date;
  /**
   * Durable ABSOLUTE execution deadline (P29-3g.4). Set once, before execution,
   * and never reset by a retry, takeover or checkpoint restore.
   */
  deadlineAt?: Date;
  /**
   * Authoritative runtime-checkpoint pointer (P29-3g.2).
   *
   * The checkpoint document is written first; advancing this pointer is the
   * single-document CAS that makes it authoritative. A checkpoint is only
   * trustworthy while this pointer names its exact (id, generation, version),
   * so a stale worker's write can never be selected for recovery.
   */
  activeCheckpoint?: {
    generation: number;
    version: number;
    checkpointId: mongoose.Types.ObjectId;
    lastCommittedStep: number;
    activatedAt: Date;
  };
  idempotencyKey?: string;
  createdAt: Date;
  updatedAt: Date;
}

const taskSchema = new Schema<ITaskDocument>(
  {
    // Preserve raw BSON until the complete marked shape is validated together.
    delegationVersion: { type: Schema.Types.Mixed, immutable: true },
    rootTaskId: { type: Schema.Types.Mixed, immutable: true },
    parentTaskId: { type: Schema.Types.Mixed, immutable: true },
    delegationDepth: { type: Schema.Types.Mixed, immutable: true },
    delegatedBySessionId: { type: Schema.Types.Mixed, immutable: true },
    delegationRequestId: { type: Schema.Types.Mixed, immutable: true },
    issuingGeneration: { type: Schema.Types.Mixed, immutable: true },
    slot: { type: Schema.Types.Mixed, immutable: true },
    waveId: { type: Schema.Types.Mixed, immutable: true },
    targetPin: { type: Schema.Types.Mixed, immutable: true },
    tree: { type: Schema.Types.Mixed },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    assignedEmployeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Employee',
      default: undefined,
    },
    title: {
      type: String,
      required: true,
      trim: true,
      minlength: 1,
      maxlength: 500,
    },
    description: {
      type: String,
      required: true,
      minlength: 1,
      maxlength: 10000,
    },
    input: {
      type: Schema.Types.Mixed,
      default: {},
    },
    status: {
      type: String,
      enum: ['draft', 'pending', 'queued', 'running', 'waiting_for_input', 'completed', 'failed', 'cancelled'],
      default: 'draft',
      index: true,
    },
    priority: {
      type: String,
      enum: ['low', 'normal', 'high', 'urgent'],
      default: 'normal',
    },
    executionMode: {
      type: String,
      enum: ['immediate', 'scheduled', 'manual'],
      default: 'immediate',
    },
    scheduledAt: { type: Date, default: undefined },
    startedAt: { type: Date, default: undefined },
    completedAt: { type: Date, default: undefined },
    cancelledAt: { type: Date, default: undefined },
    failedAt: { type: Date, default: undefined },
    result: { type: Schema.Types.Mixed, default: undefined },
    error: { type: String, default: undefined, maxlength: 5000 },
    progress: { type: Number, min: 0, max: 100, default: undefined },
    metadata: { type: Schema.Types.Mixed, default: undefined },
    executionGeneration: { type: Number, default: 0, required: true },
    providerLedgerSessionV1: { type: Schema.Types.Mixed, immutable: true,
      set(value: unknown) {
        if (value === undefined || value instanceof mongoose.Types.ObjectId) return value;
        if (typeof value !== 'string') throw new Error('INVALID_PROVIDER_PROTOCOL');
        // Preserve the original BSON representation and casting for v1 queries.
        if (mongoose.Types.ObjectId.isValid(value)) return new mongoose.Types.ObjectId(value);
        parseProviderExecution(value);
        return value;
      } },
    providerLedgerRecovery: { type: String, enum: ['inspecting', 'resume', 'blocked'] },
    executionOwner: { type: String, default: undefined },
    executionLockedUntil: { type: Date, default: undefined },
    deadlineAt: { type: Date, default: undefined },
    activeCheckpoint: {
      type: new Schema(
        {
          generation: { type: Number, required: true, min: 0 },
          version: { type: Number, required: true, min: 1 },
          checkpointId: { type: Schema.Types.ObjectId, required: true },
          lastCommittedStep: { type: Number, default: 0, min: 0 },
          activatedAt: { type: Date, required: true },
        },
        { _id: false }
      ),
      default: undefined,
    },
    // Declared without per-path index options: the unique sparse index is
    // created explicitly below. Declaring both produced an index-name conflict
    // (`idempotencyKey_1` with mismatched options) that broke index creation.
    idempotencyKey: { type: String, default: undefined },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc: any, ret: any) => {
        if (ret.__v !== undefined) delete ret.__v;
        return ret;
      },
    },
  }
);

taskSchema.pre('validate', function () {
  readTaskDelegation(this);
});

// Indexes
taskSchema.index({ organizationId: 1, status: 1 });
taskSchema.index({ status: 1, executionGeneration: 1 });
taskSchema.index({ organizationId: 1, assignedEmployeeId: 1 });
taskSchema.index({ organizationId: 1, priority: 1 });
taskSchema.index({ organizationId: 1, createdAt: -1 });
taskSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });

export const TaskModel: Model<ITaskDocument> =
  mongoose.models.Task || mongoose.model<ITaskDocument>('Task', taskSchema);
