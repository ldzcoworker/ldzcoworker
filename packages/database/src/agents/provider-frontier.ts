import { parseProviderExecution, readProviderPolicy } from '@ai-coworker/shared';
import { AgentSessionModel } from '../models/agent-session.model.js';
import { TaskModel } from '../models/task.model.js';
import { ExecutionBudgetModel } from '../models/execution-budget.model.js';
import { ProviderAttemptModel } from '../models/provider-attempt.model.js';
import { assertAttemptIndexes, deriveAttemptId } from './provider-attempts.js';
import { exactSettlementReceipt, SETTLEMENT_RECEIPT_LIMIT } from '../execution/budget-leases.js';
import { loadActiveAgentVersion } from './agent-versions.js';

export async function readProviderFrontier(
  scope: {
    taskId: string;
    organizationId: string;
    sessionId: string;
    logicalTurnId: string;
    executionGeneration: number;
  },
  requireOpenTurn = false
) {
  const { taskId, organizationId, sessionId, executionGeneration } = scope;
  const owner = { taskId, organizationId };
  const task = await TaskModel.findOne({ _id: taskId, organizationId, executionGeneration }).lean();
  const pin = parseProviderExecution(String(task?.providerLedgerSessionV1));
  if (
    pin.version !== 2 ||
    pin.sessionId !== sessionId ||
    String(task?.assignedEmployeeId) !== pin.employeeId
  )
    throw new Error('FALLBACK_SCOPE_MISMATCH');
  const snapshot = await loadActiveAgentVersion({
    organizationId,
    employeeId: pin.employeeId,
    version: pin.employeeVersion,
  });
  if (!snapshot || snapshot.fingerprint !== pin.fingerprint)
    throw new Error('FALLBACK_SNAPSHOT_UNVERIFIED');
  const { primary, policy } = readProviderPolicy(
    snapshot.snapshot,
    snapshot.fingerprintSchemaVersion
  );
  await assertAttemptIndexes();
  if (
    !(await AgentSessionModel.exists({
      ...owner,
      _id: sessionId,
      employeeId: pin.employeeId,
      employeeVersion: pin.employeeVersion,
      attemptHistoryFromStart: true,
    }))
  )
    throw new Error('FALLBACK_COVERAGE_UNVERIFIED');
  const budget = await ExecutionBudgetModel.findOne(owner).lean();
  if (!budget || budget.executionGeneration !== executionGeneration)
    throw new Error('FALLBACK_BUDGET_UNVERIFIED');
  if (budget.activeLease) throw new Error('FALLBACK_LEASE_UNRESOLVED');
  const docs = await ProviderAttemptModel.find(owner).sort({ attemptOrdinal: 1 }).limit(514).lean();
  if (docs.length > 513) throw new Error('FALLBACK_HISTORY_OVERFLOW');
  const links = new Set<string>();
  const history: (Pick<
    (typeof docs)[number],
    'attemptId' | 'attemptOrdinal' | 'providerType' | 'modelId' | 'dispatchState' | 'outcome'
  > &
    typeof scope & { budgetReservationId: string })[] = [];
  const accounting: (NonNullable<ReturnType<typeof exactSettlementReceipt>> &
    typeof scope & { attemptId: string })[] = [];
  const receipts = budget.settlementReceipts ?? [];
  const cursor = task?.activeCheckpoint?.lastCommittedStep ?? 0;
  if (
    requireOpenTurn &&
    (cursor > docs.length || scope.logicalTurnId !== sessionId + ':' + (cursor + 1))
  )
    throw new Error('FALLBACK_CHECKPOINT_CONFLICT');
  if (
    receipts.length > SETTLEMENT_RECEIPT_LIMIT ||
    receipts.some(
      (r) =>
        !r.executionGeneration ||
        r.executionGeneration > executionGeneration ||
        r.sessionId !== sessionId ||
        !exactSettlementReceipt(receipts, r.leaseId, sessionId, r.executionGeneration)
    )
  )
    throw new Error('FALLBACK_RECEIPT_UNVERIFIED');
  for (const doc of docs) {
    const original = {
      ...scope,
      logicalTurnId: doc.logicalTurnId,
      executionGeneration: doc.executionGeneration,
    };
    const lease = doc.budgetReservationId;
    if (
      String(doc.sessionId) !== sessionId ||
      !lease ||
      links.has(lease) ||
      doc.attemptId !== deriveAttemptId({ ...original, attemptOrdinal: doc.attemptOrdinal }) ||
      doc.executionGeneration < 1 ||
      doc.executionGeneration > executionGeneration
    )
      throw new Error('FALLBACK_ATTEMPT_UNVERIFIED');
    links.add(lease);
    if (requireOpenTurn) {
      const turn = Number(doc.logicalTurnId.slice(sessionId.length + 1));
      if (
        !Number.isSafeInteger(turn) ||
        turn < 1 ||
        turn > cursor + 1 ||
        doc.logicalTurnId !== sessionId + ':' + turn ||
        doc.attemptOrdinal > 3
      )
        throw new Error('FALLBACK_TURN_UNVERIFIED');
    }
    history.push({
      ...original,
      attemptId: doc.attemptId,
      attemptOrdinal: doc.attemptOrdinal,
      providerType: doc.providerType,
      modelId: doc.modelId,
      budgetReservationId: lease,
      dispatchState: doc.dispatchState,
      ...(doc.outcome && { outcome: doc.outcome }),
    });
    const receipt = exactSettlementReceipt(receipts, lease, sessionId, doc.executionGeneration);
    if (
      doc.dispatchState === 'settled' &&
      (!receipt ||
        receipt.sessionId !== sessionId ||
        receipt.charged.providerCalls !== 1 ||
        receipt.disposition === 'released_unused' ||
        (receipt.disposition === 'actual' &&
          ((doc.usage?.tokensIn !== undefined &&
            doc.usage.tokensIn !== receipt.charged.inputTokens) ||
            (doc.usage?.tokensOut !== undefined &&
              doc.usage.tokensOut !== receipt.charged.outputTokens))))
    )
      throw new Error('FALLBACK_RECEIPT_UNVERIFIED');
    if (receipt) accounting.push({ ...receipt, ...original, attemptId: doc.attemptId });
  }
  if (
    receipts.some((r) => r.charged.providerCalls > 0 && !links.has(r.leaseId)) ||
    receipts.reduce((sum, r) => sum + r.charged.providerCalls, 0) !== budget.consumed.providerCalls
  )
    throw new Error('FALLBACK_UNMATCHED_ACCOUNTING');
  const forTurn = (logicalTurnId: string) => ({
    history: history.filter((row) => row.logicalTurnId === logicalTurnId),
    accounting: accounting.filter((row) => row.logicalTurnId === logicalTurnId),
  });
  return {
    ...forTurn(scope.logicalTurnId),
    committed: Array.from({ length: requireOpenTurn ? cursor : 0 }, (_, i) => {
      const logicalTurnId = sessionId + ':' + (i + 1);
      return { logicalTurnId, ...forTurn(logicalTurnId) };
    }),
    historyComplete: true,
    pinned: {
      primary,
      fingerprintSchemaVersion: snapshot.fingerprintSchemaVersion,
      ...(snapshot.snapshot.providerFallback !== undefined && {
        providerFallback: snapshot.snapshot.providerFallback,
      }),
    },
    chain: [primary, ...(policy.enabled ? policy.candidates : [])],
  };
}
