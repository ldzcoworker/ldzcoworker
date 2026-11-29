// =============================================================================
// Recovery Service — Stuck Tasks, Expired Approvals, Orphaned Grants
// =============================================================================
// MongoDB state is authoritative. Every recovery action is a compare-and-set
// on a single document, so concurrent sweepers cannot double-recover a task
// and a completed/failed/cancelled task can never be overwritten.
//
// NOTE: the deployment is a standalone MongoDB (no replica set), therefore
// multi-document transactions are unavailable. All state transitions below are
// atomic per document and ordered so that a crash leaves a recoverable state.

import { allowedSourceStates } from '@ai-coworker/shared';
import { recoverPinnedExecution } from './provider-ledger-recovery.js';
import { parseProviderExecution } from '@ai-coworker/shared';
import {
  TaskModel,
  TaskEventModel,
  AgentSessionModel,
  ApprovalModel,
  ToolExecutionReceiptModel,
  WorkerHeartbeatModel,
  inspectBudget,
  reconcileExpiredBudgetLease,
  evaluateCheckpointResume,
  markCheckpointRestored,
  pruneOrphanCheckpointCandidates,
  RuntimeCheckpointModel,
} from '@ai-coworker/database';
import { AppError } from '../middleware/error-handler.js';
import { ERROR_CODES } from '@ai-coworker/shared';
import { enqueueTaskExecution } from '../lib/queue.js';
import {
  recoveryAttempts,
  recoveryFailures,
  reclaimedTasks,
  uncertainReceiptsMarked,
  recoveryDecisions,
  recoveryConvergence,
  expiredLeaseReconciliations,
  orphanCheckpointsPruned,
} from '../observability/metrics.js';
import { publishEvent, buildEvent } from '../realtime/publish.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('recovery');

export interface RecoverySettings {
  /** A task queued longer than this is re-enqueued (no execution started). */
  queuedTimeoutMs: number;
  /** A running task whose worker lease is dead for this long is failed. */
  leaseTimeoutMs: number;
  /** Upper bound of documents inspected per category per cycle. */
  batchSize: number;
  /** Re-enqueues allowed before a stuck queued task is cancelled. */
  maxRequeues: number;
  /** Approval rows expired per cycle. */
  approvalBatchSize: number;
  /** Grace before a crashed resume chain is continued (ms). */
  resumeContinuationGraceMs?: number;
  /** Retention for non-authoritative checkpoint candidates (ms). */
  checkpointRetentionMs?: number;
}

export const DEFAULT_RECOVERY_SETTINGS: RecoverySettings = {
  queuedTimeoutMs: 120_000,
  leaseTimeoutMs: 180_000,
  batchSize: 50,
  maxRequeues: 3,
  approvalBatchSize: 100,
};

export interface RecoveryReport {
  requeuedTasks: string[];
  failedTasks: string[];
  cancelledTasks: string[];
  expiredApprovals: string[];
  resumedTasks: string[];
  /** Approved executions that must be reconciled, never auto-retried. */
  reportUncertain: string[];
  skippedLiveLease: number;
  /** Tasks skipped because a tool side effect was in flight. */
  skippedActiveExecution: number;
  /** Tasks skipped because a budget lease is still live. */
  skippedBudgetLease: number;
  /** Budget reservations reconciled conservatively (P29-3g.3). */
  reconciledBudgets: string[];
  /** Tasks resumed from an authoritative runtime checkpoint (P29-3g.3). */
  resumedFromCheckpoint: string[];
  /** Tasks moved back to `waiting_for_input` because an approval is pending. */
  awaitingApproval: string[];
  /** Resumes abandoned permanently (expired deadline / unadoptable checkpoint). */
  abandonedResumes: string[];
  /** Non-authoritative checkpoint candidates removed (conservative retention). */
  prunedCheckpoints: number;
  errors: string[];
}

function emptyReport(): RecoveryReport {
  return {
    requeuedTasks: [],
    failedTasks: [],
    cancelledTasks: [],
    expiredApprovals: [],
    resumedTasks: [],
    reportUncertain: [],
    skippedLiveLease: 0,
    skippedActiveExecution: 0,
    skippedBudgetLease: 0,
    reconciledBudgets: [],
    resumedFromCheckpoint: [],
    awaitingApproval: [],
    abandonedResumes: [],
    prunedCheckpoints: 0,
    errors: [],
  };
}

async function recordTaskEvent(
  taskId: string,
  organizationId: string,
  eventType: string,
  payload: Record<string, unknown>
): Promise<void> {
  try {
    await TaskEventModel.create({
      taskId,
      organizationId,
      eventType,
      timestamp: new Date(),
      actorType: 'system',
      payload,
    });
  } catch {
    // Events are observability; never block recovery on them.
  }
}

async function publish(
  type: 'task.failed' | 'task.cancelled' | 'approval.required',
  organizationId: string,
  taskId: string,
  data: Record<string, unknown>
): Promise<void> {
  try {
    await publishEvent(
      buildEvent(type, organizationId, { taskId, data })
    );
  } catch {
    /* best effort */
  }
}

// -----------------------------------------------------------------------------
// Lease helpers
// -----------------------------------------------------------------------------

/**
 * A worker lease is valid when its heartbeat is recent and it is not stopped.
 * Missing worker identity is treated as "no lease" (dead), which is safe:
 * the session will have been abandoned by a crashed process.
 */
async function isWorkerLeaseValid(
  workerId: string | undefined,
  leaseTimeoutMs: number,
  now: Date,
  includeDraining = false
): Promise<boolean> {
  if (!workerId) return false;

  const worker = await WorkerHeartbeatModel.findOne({ workerId }).select('status lastHeartbeatAt').lean();
  if (!worker) return false;
  if (worker.status === 'stopped') return false;
  if (worker.status === 'draining' && !includeDraining) return false;

  return now.getTime() - worker.lastHeartbeatAt.getTime() <= leaseTimeoutMs;
}

// -----------------------------------------------------------------------------
// P29-3g.3 — recovery decisions for stuck running tasks
// -----------------------------------------------------------------------------

/**
 * Explicit recovery outcomes. Every decision has documented preconditions and
 * is derived only from authoritative persisted state (task, session,
 * checkpoint pointer, budget, receipts, approvals). A missing receipt is never
 * treated as proof that a side effect happened or did not happen.
 */
export type StuckRecoveryDecision =
  | {
      action: 'RESUME_FROM_CHECKPOINT';
      checkpointGeneration: number;
      checkpointVersion: number;
      sessionId: string;
    }
  | { action: 'WAIT_FOR_APPROVAL' }
  | { action: 'WAIT_FOR_RECONCILIATION'; reason: string }
  | { action: 'BUDGET_EXHAUSTED'; reason: string }
  | { action: 'DEADLINE_EXPIRED'; reason: string }
  | { action: 'FAILED_PERMANENTLY'; reason: string };

/**
 * Decide what may happen to a stuck running task.
 *
 * Preconditions for RESUME_FROM_CHECKPOINT: the task pointer names an
 * authoritative checkpoint, its referenced progress is durably persisted, no
 * tool receipt is in flight/interrupted, and no approval is pending.
 *
 * A durable deadline always wins: an expired task never receives a new window.
 */
async function decideStuckRecovery(input: {
  taskId: string;
  organizationId: string;
  executionGeneration: number;
  budget: Awaited<ReturnType<typeof inspectBudget>>;
  deadlineAt?: Date | null;
  now: Date;
}): Promise<StuckRecoveryDecision> {
  // Deadline check first: reconciliation already ran, but no new work may start.
  if (input.deadlineAt && new Date(input.deadlineAt).getTime() <= input.now.getTime()) {
    return { action: 'DEADLINE_EXPIRED', reason: 'EXECUTION_DEADLINE_EXCEEDED' };
  }

  if (input.budget && input.budget.status === 'exhausted') {
    return {
      action: 'BUDGET_EXHAUSTED',
      reason: input.budget.exhaustedReason ?? 'BUDGET_EXHAUSTED',
    };
  }

  const evaluation = await evaluateCheckpointResume({
    taskId: input.taskId,
    organizationId: input.organizationId,
    executionGeneration: input.executionGeneration,
  });

  if (evaluation.adoptable && evaluation.checkpoint?.sessionId) {
    return {
      action: 'RESUME_FROM_CHECKPOINT',
      checkpointGeneration: evaluation.checkpoint.generation,
      checkpointVersion: evaluation.checkpoint.version,
      sessionId: evaluation.checkpoint.sessionId,
    };
  }

  if (evaluation.reason === 'UNRESOLVED_RECEIPT') {
    return { action: 'WAIT_FOR_RECONCILIATION', reason: 'UNRESOLVED_RECEIPT' };
  }
  if (evaluation.reason === 'POINTER_MISMATCH' || evaluation.reason === 'INCONSISTENT') {
    return { action: 'WAIT_FOR_RECONCILIATION', reason: evaluation.reason };
  }
  if (evaluation.reason === 'AWAITING_APPROVAL') {
    // Only keep the task alive when a human decision is actually outstanding.
    const pending = await ApprovalModel.exists({
      taskId: input.taskId,
      organizationId: input.organizationId,
      status: 'pending',
    });
    const approved = await ApprovalModel.exists({
      taskId: input.taskId,
      organizationId: input.organizationId,
      status: 'approved',
      consumedAt: { $exists: false },
    });
    if (pending || approved) return { action: 'WAIT_FOR_APPROVAL' };
    return { action: 'WAIT_FOR_RECONCILIATION', reason: 'APPROVAL_STATE_INCONSISTENT' };
  }

  return { action: 'FAILED_PERMANENTLY', reason: 'NO_COMMITTED_PROGRESS' };
}

// -----------------------------------------------------------------------------
// A2 — stuck running tasks
// -----------------------------------------------------------------------------

/** Durable marker: recovery authorised a checkpoint resume for this task. */
const RESUME_MARKER = 'metadata.recoveryResumeCheckpoint';

/**
 * Advance the recovery resume chain one step (idempotent, re-entrant).
 *
 * `running → failed → pending → queued` then enqueue. Every step is one
 * single-document CAS. The durable marker (`metadata.recoveryResumeCheckpoint`)
 * is written at the first step and cleared only after the job is published, so
 * a crash at *any* point leaves a state that either this function (next cycle)
 * or `sweepStuckQueuedTasks` can finish — no manual intervention is required for
 * an intermediate-transition crash (INV-09).
 */
async function advanceResumeChain(input: {
  taskId: string;
  organizationId: string;
  now: Date;
  checkpointGeneration: number;
  checkpointVersion: number;
}): Promise<'queued' | 'already_queued' | 'failed' | 'pending' | 'skipped'> {
  // running → failed (only here is the marker established)
  await TaskModel.findOneAndUpdate(
    {
      _id: input.taskId,
      organizationId: input.organizationId,
      status: { $in: allowedSourceStates('failed') },
    },
    {
      $set: {
        status: 'failed',
        failedAt: input.now,
        error: 'Execution interrupted; resuming from checkpoint',
        'metadata.recoveryResumeCheckpoint': input.checkpointVersion,
        'metadata.recoveryResumeGeneration': input.checkpointGeneration,
      },
    },
    { new: true }
  );

  // failed → pending
  await TaskModel.findOneAndUpdate(
    {
      _id: input.taskId,
      organizationId: input.organizationId,
      status: { $in: allowedSourceStates('pending') },
      [RESUME_MARKER]: { $exists: true },
    },
    { $set: { status: 'pending' }, $unset: { error: 1 } },
    { new: true }
  );

  // pending → queued (skipped when an earlier step already reached `queued`)
  await TaskModel.findOneAndUpdate(
    {
      _id: input.taskId,
      organizationId: input.organizationId,
      status: { $in: allowedSourceStates('queued') },
      [RESUME_MARKER]: { $exists: true },
    },
    { $set: { status: 'queued', updatedAt: input.now }, $unset: { error: 1 } },
    { new: true }
  );

  const current = await TaskModel.findOne({
    _id: input.taskId,
    organizationId: input.organizationId,
  })
    .select('status')
    .lean();

  if (!current) return 'skipped';
  if (current.status !== 'queued') return current.status === 'pending' ? 'pending' : 'failed';

  // Publish BEFORE clearing the marker: a crash between the two is retried
  // idempotently (the job id is deterministic and in-flight jobs de-duplicate).
  await enqueueTaskExecution({
    taskId: input.taskId,
    organizationId: input.organizationId,
    requestedAt: input.now.toISOString(),
  });

  // The marker clear is the unique claim: exactly one caller reports and
  // records the convergence, even when several recovery workers race the chain.
  const cleared = await TaskModel.updateOne(
    {
      _id: input.taskId,
      organizationId: input.organizationId,
      status: 'queued',
      [RESUME_MARKER]: { $exists: true },
    },
    { $unset: { [RESUME_MARKER]: 1, 'metadata.recoveryResumeGeneration': 1 } }
  );
  return (cleared.modifiedCount ?? 0) > 0 ? 'queued' : 'already_queued';
}

/**
 * Finish resumes that a crashed recovery process left between transitions.
 *
 * Idempotent and convergent: repeated sweeps either complete the chain or
 * abandon it permanently (expired deadline, checkpoint no longer adoptable),
 * which is recorded, never retried forever.
 */
export async function sweepResumeContinuation(
  settings: RecoverySettings = DEFAULT_RECOVERY_SETTINGS,
  now: Date = new Date()
): Promise<Pick<RecoveryReport, 'resumedFromCheckpoint' | 'abandonedResumes' | 'errors'>> {
  const graceMs = settings.resumeContinuationGraceMs ?? 5_000;
  const cutoff = new Date(now.getTime() - graceMs);

  const candidates = await TaskModel.find({
    status: { $in: ['failed', 'pending', 'queued'] },
    providerLedgerSessionV1: { $exists: false },
    [RESUME_MARKER]: { $exists: true },
    updatedAt: { $lt: cutoff },
  })
    .select('_id organizationId deadlineAt executionGeneration')
    .limit(settings.batchSize)
    .lean();

  const resumedFromCheckpoint: string[] = [];
  const abandonedResumes: string[] = [];
  const errors: string[] = [];

  for (const task of candidates) {
    const taskId = task._id.toString();
    const organizationId = task.organizationId.toString();
    try {
      // Deadline is still authoritative during a resume (INV-07).
      if (task.deadlineAt && new Date(task.deadlineAt).getTime() <= now.getTime()) {
        await TaskModel.updateOne(
          { _id: task._id, organizationId },
          {
            $unset: { [RESUME_MARKER]: 1, 'metadata.recoveryResumeGeneration': 1 },
            $set: { error: 'Execution limit reached: EXECUTION_DEADLINE_EXCEEDED' },
          }
        );
        abandonedResumes.push(taskId);
        await recordTaskEvent(taskId, organizationId, 'task.failed', {
          recovered: true,
          decision: 'DEADLINE_EXPIRED',
          phase: 'RESUME_CONTINUATION',
        });
        continue;
      }

      // The checkpoint must still be adoptable before the chain continues.
      const evaluation = await evaluateCheckpointResume({
        taskId,
        organizationId,
        executionGeneration:
          (task as { executionGeneration?: number }).executionGeneration ?? 0,
      });
      if (!evaluation.adoptable) {
        await TaskModel.updateOne(
          { _id: task._id, organizationId },
          { $unset: { [RESUME_MARKER]: 1, 'metadata.recoveryResumeGeneration': 1 } }
        );
        abandonedResumes.push(taskId);
        await recordTaskEvent(taskId, organizationId, 'task.failed', {
          recovered: true,
          decision: 'WAIT_FOR_RECONCILIATION',
          reason: evaluation.reason,
          phase: 'RESUME_CONTINUATION',
        });
        logger.warn(
          { taskId, organizationId, reason: evaluation.reason },
          'Resume continuation abandoned: checkpoint no longer adoptable'
        );
        continue;
      }

      const outcome = await advanceResumeChain({
        taskId,
        organizationId,
        now,
        checkpointGeneration:
          evaluation.checkpoint?.generation ??
          ((task as { executionGeneration?: number }).executionGeneration ?? 0),
        checkpointVersion: evaluation.checkpoint?.version ?? 0,
      });

      if (outcome === 'queued') {
        resumedFromCheckpoint.push(taskId);
        await recordTaskEvent(taskId, organizationId, 'task.queued', {
          recovery: 'RESUME_CONTINUATION',
          recovered: true,
          decision: 'RESUME_FROM_CHECKPOINT',
          phase: 'RESUME_CONTINUATION',
        });
        logger.warn({ taskId, organizationId }, 'Completed a previously interrupted recovery resume');
      }
    } catch (error) {
      errors.push(`${taskId}: ${(error as Error).message}`);
      logger.error({ taskId, organizationId, err: error }, 'Resume continuation failed');
    }
  }

  return { resumedFromCheckpoint, abandonedResumes, errors };
}

/**
 * Recover running tasks whose owning worker lease is no longer valid.
 *
 * Order of operations per task (all single-document CAS):
 *   1. live tool side-effect lease            → skip
 *   2. live worker heartbeat                  → skip
 *   3. live budget lease                      → skip (its owner may settle)
 *   4. expired budget lease                   → conservative reconciliation
 *   5. exhausted budget                       → fail with the machine reason
 *   6. authoritative checkpoint adoptable     → resume through the queue
 *   7. pending approval                       → return to waiting_for_input
 *   8. unresolved receipt / inconsistent      → fail, reconciliation required
 *   9. no committed progress                  → fail (explicit retry required)
 *
 * Tasks owned by a live worker are never touched, and suspended tasks
 * (`waiting_for_input`) are handled by the approval sweeper instead.
 */
export async function sweepStuckRunningTasks(
  settings: RecoverySettings = DEFAULT_RECOVERY_SETTINGS,
  now: Date = new Date()
): Promise<
  Pick<
    RecoveryReport,
    | 'failedTasks'
    | 'skippedLiveLease'
    | 'skippedActiveExecution'
    | 'skippedBudgetLease'
    | 'reconciledBudgets'
    | 'resumedFromCheckpoint'
    | 'resumedTasks'
    | 'awaitingApproval'
    | 'errors'
  >
> {
  const cutoff = new Date(now.getTime() - settings.leaseTimeoutMs);
  const candidates = await TaskModel.find({
    $or: [
      { status: 'running', $or: [{ startedAt: { $lt: cutoff } }, { startedAt: { $exists: false } }] },
      { status: { $in: ['failed', 'pending'] }, providerLedgerRecovery: 'resume' },
    ],
  })
    .select('_id organizationId startedAt executionLockedUntil executionGeneration deadlineAt providerLedgerSessionV1')
    .limit(settings.batchSize)
    .lean();

  const failedTasks: string[] = [];
  const reconciledBudgets: string[] = [];
  const resumedTasks: string[] = [];
  const resumedFromCheckpoint: string[] = [];
  const awaitingApproval: string[] = [];
  let skippedLiveLease = 0;
  let skippedActiveExecution = 0;
  let skippedBudgetLease = 0;
  const errors: string[] = [];

  for (const task of candidates) {
    const taskId = task._id.toString();
    const organizationId = task.organizationId.toString();
    const executionGeneration = (task as { executionGeneration?: number }).executionGeneration ?? 0;

    try {
      if (task.providerLedgerSessionV1 !== undefined) {
        const recovery = await recoverPinnedExecution({ taskId, organizationId, executionGeneration,
          sessionId: parseProviderExecution(String(task.providerLedgerSessionV1)).sessionId,
          marker: String(task.providerLedgerSessionV1) }, now, cutoff,
          workerId => isWorkerLeaseValid(workerId, settings.leaseTimeoutMs, now, true));
        if (recovery.charged) reconciledBudgets.push(taskId);
        if (recovery.action === 'live_lease') skippedBudgetLease++;
        if (recovery.action === 'blocked') failedTasks.push(taskId);
        if (recovery.action === 'queued') resumedTasks.push(taskId);
        if (recovery.action === 'blocked' || recovery.action === 'queued') {
          await recordTaskEvent(taskId, organizationId, recovery.action === 'blocked' ? 'task.failed' : 'task.queued',
            { recovery: 'PINNED_PROVIDER', reason: recovery.reason, executionGeneration });
        }
        continue;
      }
      const session = await AgentSessionModel.findOne({
        taskId,
        organizationId,
        status: 'active',
      })
        .select('_id metadata lastActivityAt')
        .lean();

      const workerId = (session?.metadata as { workerId?: string } | undefined)?.workerId;

      // A tool side effect is in flight: reclaiming now would race an external
      // action that may already have happened.
      const lockedUntil = (task as { executionLockedUntil?: Date | null }).executionLockedUntil;
      if (lockedUntil && new Date(lockedUntil).getTime() > now.getTime()) {
        skippedActiveExecution += 1;
        logger.info(
          { taskId, organizationId, sessionId: session?._id?.toString(), workerId, lockedUntil },
          'Recovery skipped: tool side effect in flight'
        );
        continue;
      }

      if (await isWorkerLeaseValid(workerId, settings.leaseTimeoutMs, now)) {
        skippedLiveLease += 1;
        logger.debug({ taskId, sessionId: session?._id?.toString(), workerId }, 'Skipping live lease');
        continue;
      }

      // --- Durable budget (P29-3g.3) -------------------------------------
      let budget = await inspectBudget({ taskId, organizationId, now });
      if (budget?.lease) {
        if (!budget.lease.expired) {
          // The owning attempt may still settle: never steal a live lease.
          skippedBudgetLease += 1;
          logger.info(
            { taskId, organizationId, leaseExpiresAt: budget.lease.expiresAt },
            'Recovery skipped: budget lease still live'
          );
          continue;
        }

        const reconciliation = await reconcileExpiredBudgetLease({
          taskId,
          organizationId,
          executionGeneration,
          now,
          reason: 'RECOVERY_EXPIRED_LEASE',
        });

        if (reconciliation.ok) {
          reconciledBudgets.push(taskId);
          expiredLeaseReconciliations.inc();
          await recordTaskEvent(taskId, organizationId, 'task.updated', {
            recovery: 'BUDGET_RECONCILED',
            recovered: true,
            leaseId: reconciliation.leaseId,
            outcome: reconciliation.outcome,
            charged: reconciliation.charged,
          });
          logger.warn(
            {
              taskId,
              organizationId,
              leaseId: reconciliation.leaseId,
              charged: reconciliation.charged,
            },
            'Reconciled expired budget lease conservatively (usage unknown)'
          );
          budget = await inspectBudget({ taskId, organizationId, now });
        } else if (
          reconciliation.reason === 'LEASE_ACTIVE' ||
          reconciliation.reason === 'NOT_CURRENT_GENERATION'
        ) {
          skippedBudgetLease += 1;
          continue;
        }
        // NO_LEASE / LOST_RACE / NOT_FOUND: re-read and continue.
        if (budget?.lease) budget = await inspectBudget({ taskId, organizationId, now });
      }

      const decision = await decideStuckRecovery({
        taskId,
        organizationId,
        executionGeneration,
        budget,
        deadlineAt: (task as { deadlineAt?: Date | null }).deadlineAt ?? null,
        now,
      });
      recoveryDecisions.inc({ decision: decision.action });

      // --- Resume from an authoritative checkpoint -----------------------
      if (decision.action === 'RESUME_FROM_CHECKPOINT') {
        if (session) {
          await AgentSessionModel.updateOne(
            { _id: session._id, status: 'active' },
            {
              $set: {
                status: 'failed',
                completedAt: now,
                lastActivityAt: now,
                'metadata.resumeDeferred': true,
              },
            }
          );
        }
        await markCheckpointRestored({
          taskId,
          organizationId,
          executionGeneration: decision.checkpointGeneration,
          version: decision.checkpointVersion,
        });

        // The task state machine has no `running → queued` edge; resuming is the
        // documented explicit-retry chain. Each step is one CAS and the chain is
        // re-entrant: if this process dies between steps, the continuation sweep
        // (`sweepResumeContinuation`) finishes it from the durable marker.
        const outcome = await advanceResumeChain({
          taskId,
          organizationId,
          now,
          checkpointGeneration: decision.checkpointGeneration,
          checkpointVersion: decision.checkpointVersion,
        });

        if (outcome !== 'queued') {
          logger.warn(
            { taskId, organizationId, status: outcome },
            'Recovery resume paused between transitions; continuation sweep will finish it'
          );
          continue;
        }

        resumedFromCheckpoint.push(taskId);
        const failedAtMs = (task as { failedAt?: Date | null }).failedAt
          ? new Date((task as { failedAt?: Date }).failedAt as Date).getTime()
          : now.getTime();
        recoveryConvergence.observe(
          { outcome: 'resumed' },
          Math.max(0, (now.getTime() - failedAtMs) / 1000)
        );
        await recordTaskEvent(taskId, organizationId, 'task.queued', {
          recovery: 'RESUME_FROM_CHECKPOINT',
          recovered: true,
          decision: decision.action,
          checkpointGeneration: decision.checkpointGeneration,
          checkpointVersion: decision.checkpointVersion,
          sessionId: decision.sessionId,
        });
        logger.warn(
          {
            taskId,
            organizationId,
            checkpointVersion: decision.checkpointVersion,
            checkpointGeneration: decision.checkpointGeneration,
          },
          'Resumed stuck task from authoritative checkpoint'
        );
        continue;
      }

      // --- A human decision is still outstanding -------------------------
      if (decision.action === 'WAIT_FOR_APPROVAL') {
        const waiting = await TaskModel.findOneAndUpdate(
          {
            _id: task._id,
            organizationId,
            status: { $in: allowedSourceStates('waiting_for_input') },
          },
          {
            $set: {
              status: 'waiting_for_input',
              error: undefined,
              prompt: 'Awaiting human approval',
            },
          },
          { new: true }
        );

        if (waiting) {
          if (session) {
            await AgentSessionModel.updateOne(
              { _id: session._id, status: 'active' },
              { $set: { status: 'suspended', lastActivityAt: now } }
            );
          }
          awaitingApproval.push(taskId);
          await recordTaskEvent(taskId, organizationId, 'task.waiting_for_input', {
            recovered: true,
            decision: decision.action,
          });
          logger.info(
            { taskId, organizationId, sessionId: session?._id?.toString() },
            'Recovery preserved a pending approval'
          );
        }
        continue;
      }

      // --- Fail (reconciliation required, or no committed progress) ------
      const reason =
        decision.action === 'DEADLINE_EXPIRED'
          ? 'Execution limit reached: EXECUTION_DEADLINE_EXCEEDED'
          : decision.action === 'BUDGET_EXHAUSTED'
            ? `Execution limit reached: ${decision.reason}`
            : decision.action === 'WAIT_FOR_RECONCILIATION'
            ? `RECOVERY_RECONCILIATION_REQUIRED: ${decision.reason}`
            : session
              ? workerId
                ? `Execution interrupted: worker '${workerId}' lease expired`
                : 'Execution interrupted: session has no worker lease'
              : 'Execution interrupted: no active session';

      // CAS: only a task that is still running may be failed here.
      const failed = await TaskModel.findOneAndUpdate(
        { _id: task._id, organizationId, status: { $in: allowedSourceStates('failed') } },
        {
          $set: {
            status: 'failed',
            failedAt: now,
            error: reason,
            ...(decision.action === 'BUDGET_EXHAUSTED'
              ? { 'metadata.budgetExhaustedReason': decision.reason }
              : {}),
          },
        },
        { new: true }
      );

      if (!failed) {
        logger.info({ taskId, organizationId }, 'Recovery skipped: task no longer running');
        continue;
      }

      if (session) {
        await AgentSessionModel.updateOne(
          { _id: session._id, status: 'active' },
          { $set: { status: 'failed', completedAt: now, lastActivityAt: now } }
        );
      }

      // A tool may have been mid-execution when the worker died. Its side
      // effect could already have happened, so the receipt must never look
      // retryable: mark it interrupted + uncertain.
      const interrupted = await ToolExecutionReceiptModel.updateMany(
        { taskId: task._id, organizationId, status: 'running' },
        {
          $set: {
            status: 'interrupted',
            errorCode: 'INTERRUPTED',
            uncertain: true,
            completedAt: now,
          },
        }
      );

      if ((interrupted.modifiedCount ?? 0) > 0) {
        logger.warn(
          { taskId, organizationId, receipts: interrupted.modifiedCount },
          'Marked in-flight tool receipts as uncertain during recovery'
        );
      }

      failedTasks.push(taskId);
      await recordTaskEvent(taskId, organizationId, 'task.failed', {
        recovered: true,
        reason,
        decision: decision.action,
        ...(workerId ? { workerId } : {}),
        ...(session?._id ? { sessionId: session._id.toString() } : {}),
      });
      await publish('task.failed', organizationId, taskId, { error: reason, recovered: true });

      logger.warn(
        {
          taskId,
          organizationId,
          sessionId: session?._id?.toString(),
          workerId,
          reason,
          decision: decision.action,
        },
        'Recovered stuck running task'
      );
    } catch (error) {
      errors.push(`${taskId}: ${(error as Error).message}`);
      logger.error({ taskId, organizationId, err: error }, 'Recovery of running task failed');
    }
  }

  return {
    failedTasks,
    skippedLiveLease,
    skippedActiveExecution,
    skippedBudgetLease,
    reconciledBudgets,
    resumedTasks,
    resumedFromCheckpoint,
    awaitingApproval,
    errors,
  };
}

// -----------------------------------------------------------------------------
// A2 — stuck queued tasks
// -----------------------------------------------------------------------------

/**
 * Re-enqueue queued tasks whose job was lost (no execution started yet, so
 * retrying is safe). Exceeding the requeue budget cancels the task instead of
 * looping forever.
 */
export async function sweepStuckQueuedTasks(
  settings: RecoverySettings = DEFAULT_RECOVERY_SETTINGS,
  now: Date = new Date()
): Promise<Pick<RecoveryReport, 'requeuedTasks' | 'cancelledTasks' | 'errors'>> {
  const cutoff = new Date(now.getTime() - settings.queuedTimeoutMs);
  const candidates = await TaskModel.find({ status: 'queued', providerLedgerRecovery: { $exists: false }, updatedAt: { $lt: cutoff } })
    .select('_id organizationId metadata')
    .limit(settings.batchSize)
    .lean();

  const requeuedTasks: string[] = [];
  const cancelledTasks: string[] = [];
  const errors: string[] = [];

  for (const task of candidates) {
    const taskId = task._id.toString();
    const organizationId = task.organizationId.toString();

    try {
      const attempts =
        ((task.metadata as { recoveryAttempts?: number } | undefined)?.recoveryAttempts ?? 0) + 1;

      // CAS: claim this specific queued document before doing anything.
      const bumped = await TaskModel.findOneAndUpdate(
        { _id: task._id, organizationId, status: 'queued' },
        { $inc: { 'metadata.recoveryAttempts': 1 }, $set: { updatedAt: now } },
        { new: true }
      );

      if (!bumped) continue;

      if (attempts > settings.maxRequeues) {
        const cancelled = await TaskModel.findOneAndUpdate(
          { _id: task._id, organizationId, status: 'queued' },
          {
            $set: {
              status: 'cancelled',
              cancelledAt: now,
              error: `Cancelled after ${settings.maxRequeues} failed queue attempts`,
            },
          },
          { new: true }
        );

        if (cancelled) {
          cancelledTasks.push(taskId);
          await recordTaskEvent(taskId, organizationId, 'task.cancelled', {
            recovered: true,
            reason: 'requeue budget exhausted',
          });
          await publish('task.cancelled', organizationId, taskId, {
            reason: 'requeue budget exhausted',
          });
          logger.warn({ taskId, organizationId, attempts }, 'Cancelled stuck queued task');
        }
        continue;
      }

      await enqueueTaskExecution({
        taskId,
        organizationId,
        requestedAt: now.toISOString(),
      });

      requeuedTasks.push(taskId);
      await recordTaskEvent(taskId, organizationId, 'task.queued', {
        recovered: true,
        attempt: attempts,
      });
      logger.info({ taskId, organizationId, attempt: attempts }, 'Re-enqueued stuck task');
    } catch (error) {
      errors.push(`${taskId}: ${(error as Error).message}`);
      logger.error({ taskId, organizationId, err: error }, 'Recovery of queued task failed');
    }
  }

  return { requeuedTasks, cancelledTasks, errors };
}

// -----------------------------------------------------------------------------
// B2 — approval expiration
// -----------------------------------------------------------------------------

/**
 * Expire pending approvals whose window has passed and cancel the waiting
 * tasks. Runs independently of any worker; MongoDB is the source of truth.
 */
export async function sweepExpiredApprovals(
  settings: RecoverySettings = DEFAULT_RECOVERY_SETTINGS,
  now: Date = new Date()
): Promise<Pick<RecoveryReport, 'expiredApprovals' | 'cancelledTasks' | 'errors'>> {
  const expiredApprovals: string[] = [];
  const cancelledTasks: string[] = [];
  const errors: string[] = [];

  const due = await ApprovalModel.find({ status: 'pending', expiresAt: { $lte: now } })
    .select('_id taskId organizationId expiresAt')
    .limit(settings.approvalBatchSize)
    .lean();

  for (const approval of due) {
    const approvalId = approval._id.toString();
    const taskId = approval.taskId.toString();
    const organizationId = approval.organizationId.toString();

    try {
      // CAS per document: a concurrent approve/reject wins and we skip.
      const expired = await ApprovalModel.findOneAndUpdate(
        { _id: approval._id, status: 'pending', expiresAt: { $lte: now } },
        {
          $set: {
            status: 'expired',
            decidedAt: now,
            decisionNote: 'Expired automatically',
          },
        },
        { new: true }
      );

      if (!expired) continue;
      expiredApprovals.push(approvalId);

      // waiting_for_input -> cancelled is the only valid terminal transition.
      const cancelled = await TaskModel.findOneAndUpdate(
        {
          _id: taskId,
          organizationId,
          status: { $in: allowedSourceStates('cancelled') },
        },
        {
          $set: {
            status: 'cancelled',
            cancelledAt: now,
            error: 'Approval request expired before a decision was made',
          },
        },
        { new: true }
      );

      if (cancelled) {
        cancelledTasks.push(taskId);
        await recordTaskEvent(taskId, organizationId, 'task.cancelled', {
          reason: 'approval expired',
          approvalId,
        });
        await publish('task.cancelled', organizationId, taskId, {
          reason: 'approval expired',
        });
      }

      logger.info({ approvalId, taskId, organizationId }, 'Expired approval request');
    } catch (error) {
      errors.push(`${approvalId}: ${(error as Error).message}`);
      logger.error({ approvalId, taskId, err: error }, 'Approval expiration failed');
    }
  }

  return { expiredApprovals, cancelledTasks, errors };
}

/**
 * Recovery for "approved but never resumed" (e.g. the API crashed between the
 * decision and the enqueue). Re-queues waiting tasks that hold a valid grant.
 * The grant itself stays unconsumed and is bound to its original session and
 * tool call, so this can never authorize a different action.
 */
export async function sweepApprovedAwaitingResume(
  settings: RecoverySettings = DEFAULT_RECOVERY_SETTINGS,
  now: Date = new Date()
): Promise<Pick<RecoveryReport, 'resumedTasks' | 'reportUncertain' | 'errors'>> {
  const resumedTasks: string[] = [];
  const reportUncertain: string[] = [];
  const errors: string[] = [];

  const grants = await ApprovalModel.find({
    status: 'approved',
    consumedAt: { $exists: false },
    expiresAt: { $gt: now },
  })
    .select('_id taskId organizationId sessionId')
    .limit(settings.batchSize)
    .lean();

  for (const grant of grants) {
    const taskId = grant.taskId.toString();
    const organizationId = grant.organizationId.toString();

    try {
      const task = await TaskModel.findOne({
        _id: taskId,
        organizationId,
        status: 'waiting_for_input',
      })
        .select('_id')
        .lean();

      if (!task) continue;

      // A crash during the approved tool call leaves a receipt whose outcome is
      // unknown. Never re-run such an execution automatically.
      const uncertainReceipt = await ToolExecutionReceiptModel.exists({
        taskId,
        organizationId,
        status: { $in: ['interrupted', 'running'] },
      });

      if (uncertainReceipt) {
        const message =
          'Approved tool execution outcome is uncertain (interrupted receipt); reconciliation is required';
        // waiting_for_input may only move to queued or cancelled by policy.
        const cancelled = await TaskModel.findOneAndUpdate(
          { _id: task._id, organizationId, status: { $in: allowedSourceStates('cancelled') } },
          { $set: { status: 'cancelled', cancelledAt: now, error: message } },
          { new: true }
        );

        if (cancelled) {
          reportUncertain.push(taskId);
          await recordTaskEvent(taskId, organizationId, 'task.failed', {
            recovered: true,
            reason: 'uncertain approved execution',
            approvalId: grant._id.toString(),
          });
          logger.warn(
            {
              taskId,
              organizationId,
              approvalId: grant._id.toString(),
              sessionId: grant.sessionId?.toString(),
            },
            'Refusing automatic retry of uncertain approved execution'
          );
        }
        continue;
      }

      const queued = await TaskModel.findOneAndUpdate(
        { _id: task._id, organizationId, status: { $in: allowedSourceStates('queued') } },
        { $set: { status: 'queued', updatedAt: now } },
        { new: true }
      );
      if (!queued) continue;

      await enqueueTaskExecution({
        taskId,
        organizationId,
        requestedAt: now.toISOString(),
      });

      resumedTasks.push(taskId);
      await recordTaskEvent(taskId, organizationId, 'task.updated', {
        recovered: true,
        reason: 'approved grant awaiting resume',
        approvalId: grant._id.toString(),
      });

      logger.info(
        {
          taskId,
          organizationId,
          approvalId: grant._id.toString(),
          sessionId: grant.sessionId?.toString(),
        },
        'Re-queued task with approved grant'
      );
    } catch (error) {
      errors.push(`${taskId}: ${(error as Error).message}`);
      logger.error({ taskId, organizationId, err: error }, 'Grant resume recovery failed');
    }
  }

  return { resumedTasks, reportUncertain, errors };
}

// -----------------------------------------------------------------------------
// Orchestration
// -----------------------------------------------------------------------------

export async function runRecoveryCycle(
  settings: RecoverySettings = DEFAULT_RECOVERY_SETTINGS,
  now: Date = new Date()
): Promise<RecoveryReport> {
  const report = emptyReport();
  recoveryAttempts.inc({ sweep: 'cycle' });

  logger.debug({ event: 'recovery.started', settings }, 'Recovery cycle started');

  const approvals = await sweepExpiredApprovals(settings, now);
  report.expiredApprovals.push(...approvals.expiredApprovals);
  report.cancelledTasks.push(...approvals.cancelledTasks);
  report.errors.push(...approvals.errors);

  const resume = await sweepApprovedAwaitingResume(settings, now);
  report.resumedTasks.push(...resume.resumedTasks);
  report.reportUncertain.push(...(resume.reportUncertain ?? []));
  report.errors.push(...resume.errors);

  const running = await sweepStuckRunningTasks(settings, now);
  report.failedTasks.push(...running.failedTasks);
  report.skippedLiveLease += running.skippedLiveLease;
  report.skippedActiveExecution += running.skippedActiveExecution;
  report.skippedBudgetLease += running.skippedBudgetLease;
  report.reconciledBudgets.push(...running.reconciledBudgets);
  report.resumedTasks.push(...running.resumedTasks);
  report.resumedFromCheckpoint.push(...running.resumedFromCheckpoint);
  report.awaitingApproval.push(...running.awaitingApproval);
  report.errors.push(...running.errors);

  const continuation = await sweepResumeContinuation(settings, now);
  report.resumedFromCheckpoint.push(...continuation.resumedFromCheckpoint);
  report.abandonedResumes.push(...continuation.abandonedResumes);
  report.errors.push(...continuation.errors);

  const cleanup = await sweepOrphanCheckpoints(settings, now);
  report.prunedCheckpoints += cleanup.prunedCheckpoints;
  report.errors.push(...cleanup.errors);

  const queued = await sweepStuckQueuedTasks(settings, now);
  report.requeuedTasks.push(...queued.requeuedTasks);
  report.cancelledTasks.push(...queued.cancelledTasks);
  report.errors.push(...queued.errors);

  if (
    report.failedTasks.length ||
    report.requeuedTasks.length ||
    report.expiredApprovals.length ||
    report.resumedTasks.length ||
    report.resumedFromCheckpoint.length ||
    report.reconciledBudgets.length ||
    report.errors.length
  ) {
    logger.info(
      {
        failedTasks: report.failedTasks.length,
        requeuedTasks: report.requeuedTasks.length,
        expiredApprovals: report.expiredApprovals.length,
        resumedTasks: report.resumedTasks.length,
        resumedFromCheckpoint: report.resumedFromCheckpoint.length,
        reconciledBudgets: report.reconciledBudgets.length,
        awaitingApproval: report.awaitingApproval.length,
        uncertainExecutions: report.reportUncertain.length,
        skippedLiveLease: report.skippedLiveLease,
        skippedActiveExecution: report.skippedActiveExecution,
        skippedBudgetLease: report.skippedBudgetLease,
        errors: report.errors.length,
      },
      'Recovery cycle completed'
    );
  }

  reclaimedTasks.inc(
    report.requeuedTasks.length + report.resumedTasks.length + report.resumedFromCheckpoint.length
  );
  uncertainReceiptsMarked.inc(report.reportUncertain.length);
  if (report.errors.length > 0) recoveryFailures.inc({ sweep: 'cycle' });

  logger.info(
    {
      event: 'recovery.completed',
      failedTasks: report.failedTasks.length,
      requeuedTasks: report.requeuedTasks.length,
      resumedTasks: report.resumedTasks.length,
      uncertainExecutions: report.reportUncertain.length,
      errors: report.errors.length,
    },
    'Recovery cycle finished'
  );

  return report;
}

export interface RecoverySchedulerHandle {
  stop: () => Promise<void>;
  /** Exposed for tests/ops: run one cycle now. */
  runOnce: () => Promise<RecoveryReport>;
}

/**
 * Start the periodic recovery loop. Overlapping cycles are skipped.
 * The interval is a trigger only; MongoDB state remains authoritative.
 */
export function startRecoveryScheduler(options: {
  intervalMs: number;
  settings?: RecoverySettings;
}): RecoverySchedulerHandle {
  let running = false;
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const runOnce = async (): Promise<RecoveryReport> => {
    const settings = options.settings ?? DEFAULT_RECOVERY_SETTINGS;
    return runRecoveryCycle(settings);
  };

  const tick = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      await runOnce();
    } catch (error) {
      logger.error({ err: error }, 'Recovery cycle failed');
    } finally {
      running = false;
    }
  };

  timer = setInterval(() => void tick(), Math.max(options.intervalMs, 1_000));
  timer.unref?.();

  void tick();

  return {
    runOnce,
    stop: async () => {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
      // Allow an in-flight cycle to finish.
      const deadline = Date.now() + 5_000;
      while (running && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    },
  };
}

/**
 * Reconciliation query for uncertain tool executions: receipts that started
 * but never reported an outcome. Operators must review these — the runtime
 * never auto-retries them for non-idempotent tools.
 */
export async function listUncertainReceipts(
  organizationId: string,
  limit = 50
): Promise<Array<{ receiptId: string; taskId: string; toolName: string; startedAt: Date }>> {
  if (!/^[a-f0-9]{24}$/i.test(organizationId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');
  }

  const docs = await ToolExecutionReceiptModel.find({
    organizationId,
    status: 'interrupted',
  })
    .sort({ startedAt: -1 })
    .limit(Math.min(Math.max(limit, 1), 200))
    .lean();

  return docs.map((doc) => ({
    receiptId: doc._id.toString(),
    taskId: doc.taskId.toString(),
    toolName: doc.toolName,
    startedAt: doc.startedAt,
  }));
}

export { isWorkerLeaseValid };

/**
 * Operator reconciliation for an uncertain execution. The runtime cannot know
 * whether the side effect happened; the operator states the outcome and the
 * receipt records who decided what. Reconciliation never re-executes.
 */
export async function reconcileUncertainReceipt(
  receiptId: string,
  organizationId: string,
  input: { outcome: 'completed' | 'failed'; note?: string }
): Promise<{ receiptId: string; outcome: string }> {
  if (!/^[a-f0-9]{24}$/i.test(receiptId) || !/^[a-f0-9]{24}$/i.test(organizationId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid receipt or organization ID');
  }

  const now = new Date();
  const updated = await ToolExecutionReceiptModel.findOneAndUpdate(
    { _id: receiptId, organizationId, status: 'interrupted' },
    {
      $set: {
        status: input.outcome,
        uncertain: true,
        completedAt: now,
        reconciliation: {
          outcome: input.outcome,
          ...(input.note ? { note: input.note.slice(0, 1000) } : {}),
          at: now,
        },
      },
    },
    { new: true }
  );

  if (!updated) {
    const current = await ToolExecutionReceiptModel.findOne({ _id: receiptId, organizationId })
      .select('status')
      .lean();
    if (!current) throw new AppError(ERROR_CODES.NOT_FOUND, 'Receipt not found');
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `Receipt is '${current.status}', not 'interrupted'`
    );
  }

  logger.info(
    { receiptId, organizationId, outcome: input.outcome },
    'Reconciled uncertain tool execution'
  );

  return { receiptId, outcome: input.outcome };
}

/**
 * Conservative orphan-candidate cleanup (P29-3g.5).
 *
 * Only non-authoritative checkpoint documents of TERMINAL tasks, older than the
 * retention window, are removed. Authoritative documents are never touched and
 * candidates of running tasks are kept (an activation may be in flight).
 */
export async function sweepOrphanCheckpoints(
  settings: RecoverySettings = DEFAULT_RECOVERY_SETTINGS,
  now: Date = new Date()
): Promise<Pick<RecoveryReport, 'prunedCheckpoints' | 'errors'>> {
  const retentionMs = settings.checkpointRetentionMs ?? 7 * 24 * 60 * 60 * 1000;
  const olderThan = new Date(now.getTime() - retentionMs);
  let prunedCheckpoints = 0;
  const errors: string[] = [];

  try {
    const organizations = await RuntimeCheckpointModel.distinct('organizationId', {
      updatedAt: { $lt: olderThan },
    });
    // Bounded per cycle; the next cycle continues if there are more tenants.
    for (const organizationId of organizations.slice(0, 20)) {
      try {
        const result = await pruneOrphanCheckpointCandidates({
          organizationId: String(organizationId),
          olderThan,
          limit: 100,
        });
        if (result.deleted.length > 0) {
          prunedCheckpoints += result.deleted.length;
          orphanCheckpointsPruned.inc(result.deleted.length);
          logger.info(
            { organizationId: String(organizationId), deleted: result.deleted.length },
            'Pruned orphan checkpoint candidates'
          );
        }
      } catch (error) {
        errors.push(`${String(organizationId)}: ${(error as Error).message}`);
      }
    }
  } catch (error) {
    errors.push(`checkpoint-prune: ${(error as Error).message}`);
  }

  return { prunedCheckpoints, errors };
}
