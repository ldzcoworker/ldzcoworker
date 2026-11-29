// =============================================================================
// Runtime Checkpoint Port — Authoritative Progress Boundary (P29-3g.2)
// =============================================================================
// The runtime core depends on this interface only. The durable protocol
// (checkpoint document + single-document activation CAS on the Task) lives in
// the host, so the core stays free of Mongoose.
//
// Contract:
//   • `commit`      — persist progress and make it authoritative for the
//                     caller's execution generation. A commit that the
//                     generation no longer owns must fail; it must never
//                     overwrite or re-activate newer progress.
//   • `getResumeState` — report whether the currently authoritative checkpoint
//                     may be adopted by a new attempt. Refusals are explicit
//                     (unresolved side effect, pending approval, inconsistency).
//
// The port never receives prompts, outputs, tool arguments or credentials: it
// carries cursors and references only.

export type CheckpointStatus = 'in_progress' | 'awaiting_approval' | 'completed' | 'uncertain';

export type CheckpointResumeReason =
  | 'NONE'
  | 'STALE_GENERATION'
  | 'POINTER_MISMATCH'
  | 'AWAITING_APPROVAL'
  | 'UNRESOLVED_RECEIPT'
  | 'INCONSISTENT';

/** Progress known to be durably committed. */
export interface CheckpointSnapshot {
  generation: number;
  version: number;
  sessionId?: string;
  lastCommittedStep: number;
  messageCursor: number;
  status: CheckpointStatus;
  budgetVersion: number;
}

export interface CheckpointCommitInput {
  taskId: string;
  organizationId: string;
  executionGeneration: number;
  /** Version the caller last observed (omitted for the first commit). */
  version?: number;
  sessionId?: string;
  lastCommittedStep: number;
  /** Number of messages already persisted for the session. */
  messageCursor: number;
  lastReceiptId?: string;
  pendingApprovalId?: string;
  budgetVersion?: number;
  status?: CheckpointStatus;
}

export type CheckpointCommitFailureReason =
  | 'STALE_GENERATION'
  | 'VERSION_CONFLICT'
  | 'NOT_OWNER'
  | 'NOT_ACTIVATED';

export type CheckpointCommitResult =
  | { ok: true; version: number; checkpointId: string }
  | {
      ok: false;
      reason: CheckpointCommitFailureReason;
      /** Latest persisted version, when the implementation knows it. */
      currentVersion?: number;
    };

export interface CheckpointResumeState {
  adoptable: boolean;
  reason?: CheckpointResumeReason;
  checkpoint?: CheckpointSnapshot;
}

export interface CheckpointResumeInput {
  taskId: string;
  organizationId: string;
  /** Generation of the attempt that would adopt the checkpoint. */
  executionGeneration: number;
}

export interface RuntimeCheckpointPort {
  commit(input: CheckpointCommitInput): Promise<CheckpointCommitResult>;
  getResumeState(input: CheckpointResumeInput): Promise<CheckpointResumeState>;
}

/**
 * Reasons that must stop an attempt instead of falling back to a fresh start:
 * the durable state says a side effect or a human decision is unresolved.
 */
export function isBlockingResumeReason(reason: CheckpointResumeReason | undefined): boolean {
  return reason === 'UNRESOLVED_RECEIPT' || reason === 'INCONSISTENT';
}
