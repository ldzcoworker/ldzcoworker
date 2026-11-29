// =============================================================================
// Worker Checkpoint Adapter (P29-3g.2, crash seams P29-3g.6)
// =============================================================================
// Adapts the authoritative commit protocol (packages/database) to the runtime's
// `RuntimeCheckpointPort`. The worker identity — the fencing owner — is added
// here, so the runtime core never has to know it.
//
// P29-3g.6 adds two TEST-ONLY crash barriers around this adapter:
//   • `checkpoint-commit`            — after settlement, before the checkpoint
//                                      document is written (ordinal-gated so it
//                                      can target the 1st or 2nd commit);
//   • `checkpoint-before-activation` — after the candidate document exists,
//                                      before `Task.activeCheckpoint` is CAS'd.
// Both are inert unless `NODE_ENV=test` AND `CRASH_HOOKS=1` (see crash-hooks.ts).

import type {
  CheckpointCommitInput,
  CheckpointCommitResult,
  CheckpointResumeInput,
  CheckpointResumeState,
  RuntimeCheckpointPort,
} from '@ai-coworker/agent-runtime';
import {
  commitCheckpoint,
  evaluateCheckpointResume,
} from '@ai-coworker/database';
import { getWorkerIdentity } from './ports.js';
import { crashBarrier, crashHooksEnabled, createOrdinalBarrier } from './crash-hooks.js';

export interface WorkerCheckpointPortDeps {
  /** Identity recorded on the task; must match `executionOwner`. */
  workerId: () => string | undefined;
}

type CrashPoint = 'none' | 'checkpoint-commit' | 'checkpoint-before-activation';

function crashPointFromEnv(): CrashPoint {
  if (!crashHooksEnabled()) return 'none';
  const point = process.env.CRASH_HOOK_POINT;
  if (point === 'checkpoint-commit' || point === 'checkpoint-before-activation') return point;
  return 'none';
}

function ordinalFromEnv(): number {
  const raw = Number(process.env.CRASH_HOOK_ORDINAL ?? '1');
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
}

export function createCheckpointPort(deps: WorkerCheckpointPortDeps): RuntimeCheckpointPort {
  const crashPoint = crashPointFromEnv();
  const hitsCommitBarrier = createOrdinalBarrier(ordinalFromEnv());

  return {
    async commit(input: CheckpointCommitInput): Promise<CheckpointCommitResult> {
      const workerId = deps.workerId();
      if (!workerId) {
        // No fencing identity means no authority: never write a checkpoint.
        return { ok: false, reason: 'NOT_OWNER' };
      }

      if (crashPoint === 'checkpoint-commit' && hitsCommitBarrier()) {
        await crashBarrier('checkpoint-commit');
      }

      return commitCheckpoint(
        {
          taskId: input.taskId,
          organizationId: input.organizationId,
          executionGeneration: input.executionGeneration,
          workerId,
          ...(input.version !== undefined ? { version: input.version } : {}),
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
          lastCommittedStep: input.lastCommittedStep,
          messageCursor: input.messageCursor,
          ...(input.lastReceiptId ? { lastReceiptId: input.lastReceiptId } : {}),
          ...(input.pendingApprovalId ? { pendingApprovalId: input.pendingApprovalId } : {}),
          ...(input.budgetVersion !== undefined ? { budgetVersion: input.budgetVersion } : {}),
          ...(input.status ? { status: input.status } : {}),
        },
        crashPoint === 'checkpoint-before-activation'
          ? { beforeActivation: () => crashBarrier('checkpoint-before-activation') }
          : undefined
      );
    },

    async getResumeState(input: CheckpointResumeInput): Promise<CheckpointResumeState> {
      return evaluateCheckpointResume({
        taskId: input.taskId,
        organizationId: input.organizationId,
        executionGeneration: input.executionGeneration,
      });
    },
  };
}

/** Process-wide adapter bound to this worker's fencing identity. */
export const checkpointPort: RuntimeCheckpointPort = createCheckpointPort({
  workerId: () => getWorkerIdentity(),
});
