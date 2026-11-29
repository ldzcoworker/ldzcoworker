import mongoose, { Document, Schema } from 'mongoose';

/**
 * One PHYSICAL provider dispatch attempt (P29-5.2B.1).
 *
 * This is the attempt-PROVENANCE authority. It is deliberately not an accounting
 * authority: `ExecutionBudget` remains authoritative for consumption. The ledger
 * answers "which provider/model was dispatched, in which state, with what
 * outcome", and it exists so a crash cannot erase that knowledge.
 *
 * No credentials, prompts, request bodies or response bodies are stored.
 */
export type ProviderAttemptDispatchState = 'intent' | 'dispatched' | 'settled' | 'uncertain';
export type ProviderAttemptOutcome =
  | 'success'
  | 'retryable_failure'
  | 'permanent_failure'
  | 'cancelled'
  | 'unknown';

export interface IProviderAttemptDocument extends Document {
  attemptId: string;
  organizationId: mongoose.Types.ObjectId;
  taskId: mongoose.Types.ObjectId;
  sessionId: mongoose.Types.ObjectId;
  executionGeneration: number;
  logicalTurnId: string;
  attemptOrdinal: number;
  providerType: string;
  modelId: string;
  dispatchState: ProviderAttemptDispatchState;
  outcome?: ProviderAttemptOutcome;
  budgetReservationId?: string;
  usage?: { tokensIn?: number; tokensOut?: number; costUsd?: number };
  /** Sanitized, bounded classification (never a raw provider body). */
  errorCode?: string;
  createdAt: Date;
  dispatchedAt?: Date;
  settledAt?: Date;
  /** Legacy TTL timestamp. Retained rows may carry it after the index is removed. */
  expiresAt?: Date;
}

const providerAttemptSchema = new Schema<IProviderAttemptDocument>(
  {
    attemptId: { type: String, required: true, unique: true, maxlength: 64 },
    organizationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    taskId: { type: mongoose.Schema.Types.ObjectId, ref: 'Task', required: true },
    sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'AgentSession', required: true },
    executionGeneration: { type: Number, required: true, min: 0 },
    logicalTurnId: { type: String, required: true, maxlength: 120 },
    attemptOrdinal: { type: Number, required: true, min: 1 },
    providerType: { type: String, required: true, maxlength: 64 },
    modelId: { type: String, required: true, maxlength: 200 },
    dispatchState: {
      type: String,
      enum: ['intent', 'dispatched', 'settled', 'uncertain'],
      required: true,
      default: 'intent',
    },
    outcome: {
      type: String,
      enum: ['success', 'retryable_failure', 'permanent_failure', 'cancelled', 'unknown'],
    },
    budgetReservationId: { type: String, maxlength: 120 },
    usage: {
      tokensIn: { type: Number, min: 0 },
      tokensOut: { type: Number, min: 0 },
      costUsd: { type: Number, min: 0 },
    },
    errorCode: { type: String, maxlength: 80 },
    dispatchedAt: { type: Date },
    settledAt: { type: Date },
    expiresAt: { type: Date, default: undefined },
  },
  { timestamps: { createdAt: true, updatedAt: false }, autoIndex: false }
);

// One identity per physical dispatch: (org, task, session, generation, turn, ordinal).
providerAttemptSchema.index(
  {
    organizationId: 1,
    taskId: 1,
    sessionId: 1,
    executionGeneration: 1,
    logicalTurnId: 1,
    attemptOrdinal: 1,
  },
  { unique: true }
);
// A takeover shares ordinal space with previous generations of the same turn.
export const TURN_ORDINAL_KEY = {
  organizationId: 1, taskId: 1, sessionId: 1, logicalTurnId: 1, attemptOrdinal: 1,
} as const;
providerAttemptSchema.index(TURN_ORDINAL_KEY, { unique: true, name: 'unique_turn_ordinal' });

// Task/session history.
providerAttemptSchema.index({ organizationId: 1, taskId: 1, createdAt: 1 });
// Recovery: unresolved attempts, bounded and ordered.
providerAttemptSchema.index({ organizationId: 1, dispatchState: 1, createdAt: 1 });

export const ProviderAttemptModel = mongoose.model<IProviderAttemptDocument>(
  'ProviderAttempt',
  providerAttemptSchema
);
