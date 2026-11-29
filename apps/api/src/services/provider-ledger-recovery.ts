import { decideDurableAttempt, inspectPinnedFrontier, LEDGER_V1_ATTEMPTS } from '@ai-coworker/agent-runtime';
import { parseProviderExecution } from '@ai-coworker/shared';
import { readProviderFrontier } from '@ai-coworker/database';
import { Types } from 'mongoose';
import { AgentMessageModel, AgentSessionModel, ApprovalModel, ExecutionBudgetModel, ProviderAttemptModel,
  SETTLEMENT_RECEIPT_LIMIT, TaskModel, ToolExecutionReceiptModel, assertAttemptIndexes, deriveAttemptId,
  evaluateCheckpointResume, exactSettlementReceipt, reconcileExpiredBudgetLease } from '@ai-coworker/database';
import { enqueueTaskExecution } from '../lib/queue.js';

type RecoveryScope = { taskId: string; organizationId: string; sessionId: string; executionGeneration: number; marker?: string };
type Inspection = { reason: string; resume: boolean; charged: boolean };

async function inspect(scope: RecoveryScope, now: Date): Promise<Inspection> {
  let charged = false;
  const stop = (reason: string): Inspection => ({ reason, resume: false, charged });
  const { taskId, organizationId, sessionId, executionGeneration } = scope;
  const owner = { taskId, organizationId };
  const session = await AgentSessionModel.findOne({ ...owner, _id: sessionId, attemptHistoryFromStart: true }).lean();
  if (!session) return stop('SESSION_COVERAGE_UNVERIFIED');
  await assertAttemptIndexes();
  const rows = await ProviderAttemptModel.find(owner).sort({ attemptOrdinal: 1 }).limit(SETTLEMENT_RECEIPT_LIMIT + 2).lean();
  if (rows.length > SETTLEMENT_RECEIPT_LIMIT + 1) return stop('HISTORY_OVERFLOW');
  const links = new Set<string>();
  const turns = new Map<number, typeof rows>();
  for (const row of rows) {
    const turn = Number(row.logicalTurnId.slice(sessionId.length + 1));
    if (String(row.sessionId) !== sessionId || !Number.isSafeInteger(turn) || turn < 1 ||
        row.logicalTurnId !== sessionId + ':' + turn || !Number.isSafeInteger(row.executionGeneration) ||
        row.executionGeneration < 1 || row.executionGeneration > executionGeneration ||
        row.attemptId !== deriveAttemptId({ ...scope, logicalTurnId: row.logicalTurnId,
          executionGeneration: row.executionGeneration, attemptOrdinal: row.attemptOrdinal }) ||
        !row.budgetReservationId || links.has(row.budgetReservationId)) return stop('HISTORY_IDENTITY_CONFLICT');
    const group = turns.get(turn) ?? [];
    if (row.attemptOrdinal !== group.length + 1 || row.attemptOrdinal > LEDGER_V1_ATTEMPTS) return stop('HISTORY_ORDINAL_CONFLICT');
    group.push(row); turns.set(turn, group); links.add(row.budgetReservationId);
  }
  let budget = await ExecutionBudgetModel.findOne(owner).lean();
  if (!budget) return stop('BUDGET_UNVERIFIED');
  if (budget.executionGeneration !== executionGeneration) return stop('BUDGET_GENERATION_CONFLICT');
  const lease = budget?.activeLease;
  if (lease) {
    const linked = rows.find(row => row.budgetReservationId === lease.leaseId);
    const origin = lease.executionGeneration;
    if (budget?.executionGeneration !== executionGeneration || lease.sessionId !== sessionId ||
        origin === undefined || !Number.isSafeInteger(origin) || origin < 1 || origin > executionGeneration ||
        (linked && (linked.executionGeneration !== origin || linked.dispatchState === 'settled')))
      return stop('LEASE_SCOPE_CONFLICT');
    const result = await reconcileExpiredBudgetLease({ ...owner, executionGeneration, now,
      expectedLease: { sessionId, executionGeneration: origin, leaseId: lease.leaseId }, reason: 'PINNED_WORKER_LOST' });
    charged = result.ok;
    budget = await ExecutionBudgetModel.findOne(owner).lean();
    if (!budget || budget.activeLease) return stop('LEASE_UNRESOLVED');
  }
  if (budget.executionGeneration !== executionGeneration) return stop('BUDGET_GENERATION_CONFLICT');
  const receipts = budget.settlementReceipts ?? [];
  if (!Array.isArray(receipts) || receipts.length > SETTLEMENT_RECEIPT_LIMIT) return stop('RECEIPTS_INVALID');
  let providerCalls = 0;
  for (const r of receipts) {
    if (!r || !r.executionGeneration || r.executionGeneration > executionGeneration || r.sessionId !== sessionId ||
        !exactSettlementReceipt(receipts, r.leaseId, sessionId, r.executionGeneration)) return stop('RECEIPT_SCOPE_UNVERIFIED');
    providerCalls += r.charged.providerCalls;
    if (r.charged.providerCalls > 0 && !links.has(r.leaseId)) return stop('ORPHAN_PROVIDER_RESERVATION');
  }
  if (providerCalls !== (budget?.consumed.providerCalls ?? 0)) return stop('ACCOUNTING_COVERAGE_UNVERIFIED');
  for (const row of rows) {
    const receipt = exactSettlementReceipt(receipts, row.budgetReservationId!, sessionId, row.executionGeneration);
    if (!receipt || receipt.sessionId !== sessionId) return stop('EXACT_RECEIPT_UNVERIFIED');
    if (receipt.disposition !== 'released_unused' && receipt.charged.providerCalls !== 1) return stop('ATTEMPT_CHARGE_UNVERIFIED');
    if (row.dispatchState !== 'settled') return stop(row.dispatchState.toUpperCase() + '_' + receipt.disposition.toUpperCase());
    if (row.outcome === 'retryable_failure' && receipt.disposition !== 'actual') return stop('RETRY_ACCOUNTING_UNVERIFIED');
    if (receipt.disposition === 'released_unused') return stop('SETTLEMENT_CONFLICT');
  }
  if (budget?.status === 'exhausted') return stop('BUDGET_EXHAUSTED');
  const checkpoint = await evaluateCheckpointResume(scope);
  if (!checkpoint.adoptable && (checkpoint.checkpoint || checkpoint.reason !== 'NONE')) return stop('CHECKPOINT_' + checkpoint.reason);
  const cp = checkpoint.checkpoint;
  if (cp && (cp.sessionId !== sessionId || cp.status !== 'in_progress')) return stop('CHECKPOINT_SCOPE_CONFLICT');
  const cursor = cp?.lastCommittedStep ?? 0;
  const messages = { ...owner, sessionId };
  if (await AgentMessageModel.countDocuments(messages) !== (cp?.messageCursor ?? 0) || session.currentStep !== cursor)
    return stop('CHECKPOINT_CURSOR_CONFLICT');
  if (cursor > turns.size || [...turns.keys()].some(t => t > cursor + 1)) return stop('CHECKPOINT_HISTORY_CONFLICT');
  for (let number = 1; number <= cursor; number++) {
    const group = turns.get(number);
    if (!group || group.at(-1)?.outcome !== 'success' ||
        group.slice(0,-1).some(r => r.outcome !== 'retryable_failure')) return stop('COMMITTED_OUTCOME_UNVERIFIED');
  }
  if (cp && (await AgentMessageModel.findOne(messages).sort({ timestamp: -1, _id: -1 }).select('role').lean())?.role !== 'tool')
    return stop('COMMITTED_RESULT_REQUIRES_RECONCILIATION');
  if (await ApprovalModel.exists({ ...owner, $or: [{ status: 'pending' }, { status: 'approved', consumedAt: { $exists: false } }] }))
    return stop('APPROVAL_REQUIRES_RECONCILIATION');
  const history = turns.get(cursor + 1) ?? [];
  if (scope.marker && parseProviderExecution(scope.marker).version === 2) {
    const targetScope = {...scope, logicalTurnId:sessionId+':'+(cursor+1)};
    const proposal = inspectPinnedFrontier(await readProviderFrontier(targetScope, true), targetScope);
    if (proposal.action === 'STOP') return stop(proposal.reason);
  }
  const last = history.at(-1);
  const effects = Boolean(await ToolExecutionReceiptModel.exists({ ...owner, $or: [
    { sessionId: { $ne: sessionId } }, { status: { $in: ['running','interrupted'] } }, { uncertain: true }] }));
  const decision = decideDurableAttempt({ history, historyComplete: true, maxPhysicalAttempts: LEDGER_V1_ATTEMPTS,
    ownershipValid: true, deadlineExpired: false, cancelled: false, sideEffectUncertain: effects,
    sideEffectStarted: (!cp || history.length > 0) && Boolean(await ToolExecutionReceiptModel.exists(owner)),
    budgetSettlement: last?.outcome === 'retryable_failure' ? { attemptId: last.attemptId, disposition: 'actual' } : null });
  return { reason: decision.reason, resume: decision.action === 'START_FIRST' || decision.action === 'CONTINUE_RETRY', charged };
}

/** Called exclusively by the existing dead-owner sweep. No provider or provenance writer is reachable here. */
export async function recoverPinnedExecution(scope: RecoveryScope, now: Date, cutoff: Date,
  live: (workerId: string | undefined) => Promise<boolean>) {
  const { taskId, organizationId, sessionId, executionGeneration } = scope;
  const identity = { _id: taskId, organizationId, executionGeneration, providerLedgerSessionV1:
    scope.marker && parseProviderExecution(scope.marker).version === 2 ? scope.marker : new Types.ObjectId(sessionId) };
  const task = await TaskModel.findOne(identity).lean();
  const result = { action: 'skipped', charged: false, reason: '' };
  if (!task || task.providerLedgerRecovery === 'blocked') return result;
  if (task.status === 'running') {
    if ((task.startedAt && task.startedAt >= cutoff) || (task.executionLockedUntil && task.executionLockedUntil > now) ||
        await live(task.executionOwner)) return result;
    const budget = await ExecutionBudgetModel.findOne({ taskId, organizationId }).select('activeLease.expiresAt').lean();
    if (budget?.activeLease && budget.activeLease.expiresAt > now) return { ...result, action: 'live_lease' };
    const fenced = await TaskModel.findOneAndUpdate({ ...identity, status: 'running',
      executionOwner: task.executionOwner ?? { $exists: false },
      providerLedgerRecovery: task.providerLedgerRecovery ?? { $exists: false },
      $or: [{ executionLockedUntil: { $exists: false } }, { executionLockedUntil: null }, { executionLockedUntil: { $lte: now } }],
    }, { $unset: { executionOwner: 1 }, $set: { providerLedgerRecovery: 'inspecting' } });
    if (!fenced) return result;
    const inspected = await inspect(scope, now);
    result.charged = inspected.charged;
    const expired = task.deadlineAt && task.deadlineAt <= now;
    const resume = inspected.resume && !expired;
    result.reason = expired ? inspected.reason + ':DEADLINE_EXPIRED' : inspected.reason;
    // Close only this generation's pinned session. A resumed session carries its new generation.
    await AgentSessionModel.updateOne({ _id: sessionId, taskId, organizationId, status: 'active',
      $or: [{ 'metadata.providerLedgerGeneration': executionGeneration }, { 'metadata.providerLedgerGeneration': { $exists: false } }] },
      { $set: { status: 'failed', completedAt: now, lastActivityAt: now } });
    const updated = await TaskModel.updateOne({ ...identity, status: 'running', providerLedgerRecovery: 'inspecting' },
      { $set: { status: 'failed', failedAt: now, providerLedgerRecovery: resume ? 'resume' : 'blocked',
        error: 'PINNED_RECOVERY: ' + result.reason } });
    if (!updated.modifiedCount || !resume) return { ...result, action: updated.modifiedCount ? 'blocked' : 'skipped' };
  } else if (!['failed', 'pending'].includes(task.status) || task.providerLedgerRecovery !== 'resume') return result;
  // Re-entrant failed -> pending -> queued. The claim guard opens only in the queued CAS.
  const permit = { ...identity, providerLedgerRecovery: 'resume' };
  if (task.deadlineAt && task.deadlineAt <= now) {
    await TaskModel.updateOne({ ...permit, status: { $in: ['failed','pending'] } },
      { $set: { status: 'failed', providerLedgerRecovery: 'blocked', error: 'EXECUTION_DEADLINE_EXCEEDED' } });
    return { ...result, action: 'blocked' };
  }
  await TaskModel.updateOne({ ...permit, status: 'failed' }, { $set: { status: 'pending' } });
  const queued = await TaskModel.updateOne({ ...permit, status: 'pending',
    $or: [{ deadlineAt: { $exists: false } }, { deadlineAt: { $gt: now } }] },
    { $set: { status: 'queued' }, $unset: { providerLedgerRecovery: 1, error: 1 } });
  if (!queued.modifiedCount) return result;
  await enqueueTaskExecution({ taskId, organizationId, requestedAt: now.toISOString() });
  return { ...result, action: 'queued' };
}
