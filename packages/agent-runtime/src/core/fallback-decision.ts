import { ProviderFallbackCandidateSchema, ProviderFallbackPolicySchema } from '@ai-coworker/shared';
import { LEDGER_V1_ATTEMPTS } from './durable-provider-turn.js';
import {
  decideDurableAttempt,
  type AttemptLedgerHistoryEntry,
  type AttemptLedgerScope,
  type DurableAttemptDecisionInput,
  type VerifiedAttemptAccounting,
} from './durable-attempt-decision.js';

type Target = { providerType: string; modelId: string };
type Row = AttemptLedgerHistoryEntry & AttemptLedgerScope & { budgetReservationId: string };
export interface FallbackDecisionInput extends Pick<
  DurableAttemptDecisionInput,
  'cancelled' | 'ownershipValid' | 'deadlineExpired' | 'historyComplete' | 'sideEffectStarted'
> {
  sideEffectUncertain: boolean;
  scope: AttemptLedgerScope;
  // Raw configuration from the fingerprint-verified EmployeeVersion, before normalization.
  pinned: { fingerprintSchemaVersion?: number; primary: Target; providerFallback?: unknown };
  history: Row[];
  accounting: readonly VerifiedAttemptAccounting[];
  budgetAdmitted: boolean;
  // Positive request-specific credential AND capability evidence from this organization.
  eligible: readonly (Target & { organizationId: string })[];
}

type Selection =
  | {
      action: 'KEEP_PRIMARY' | 'RETRY_CURRENT' | 'ADVANCE_CANDIDATE';
      target: Target;
      nextOrdinal: number;
    }
  | { action: 'STOP'; reason: string };
const stop = (reason: string): Selection => ({ action: 'STOP', reason });
const same = (a: Target, b: Target) => a.providerType === b.providerType && a.modelId === b.modelId;

/** Advisory only. The caller supplies history with attempt IDs authenticated by the scoped ledger reader. */
export function decideFallback(input: FallbackDecisionInput): Selection {
  const { pinned, scope, history } = input;
  const prefix = scope.sessionId + ':';
  if (
    !scope.logicalTurnId.startsWith(prefix) ||
    !/^[1-9]\d*$/.test(scope.logicalTurnId.slice(prefix.length))
  )
    return stop('INVALID_TURN_SCOPE');
  const version =
    pinned.fingerprintSchemaVersion === undefined ? 1 : pinned.fingerprintSchemaVersion;
  if (version !== 1 && version !== 2) return stop('UNKNOWN_FINGERPRINT_VERSION');
  if (version === 1 && pinned.providerFallback !== undefined) return stop('UNSIGNED_V1_POLICY');
  const primary = ProviderFallbackCandidateSchema.safeParse(pinned.primary);
  const policy = ProviderFallbackPolicySchema.safeParse(
    pinned.providerFallback === undefined ? {} : pinned.providerFallback
  );
  if (
    !primary.success ||
    !same(primary.data, pinned.primary) ||
    !policy.success ||
    policy.data.candidates.some((candidate) => same(candidate, primary.data))
  )
    return stop('INVALID_PINNED_POLICY');

  const chain = [primary.data, ...(policy.data.enabled ? policy.data.candidates : [])];
  const ids = new Set<string>(),
    leases = new Set<string>();
  let generation = 0;
  let settlement: VerifiedAttemptAccounting | null = null;
  if (!Number.isSafeInteger(scope.executionGeneration) || scope.executionGeneration < 1)
    return stop('INVALID_GENERATION');
  for (const [index, row] of history.entries()) {
    const expected = chain[policy.data.enabled ? index : 0];
    if (!expected || !same(expected, row)) return stop('INVALID_CANDIDATE_SEQUENCE');
    if (
      row.organizationId !== scope.organizationId ||
      row.taskId !== scope.taskId ||
      row.sessionId !== scope.sessionId ||
      row.logicalTurnId !== scope.logicalTurnId ||
      !Number.isSafeInteger(row.executionGeneration) ||
      row.executionGeneration < 1 ||
      row.executionGeneration < generation ||
      row.executionGeneration > scope.executionGeneration ||
      !row.attemptId ||
      ids.has(row.attemptId) ||
      !row.budgetReservationId ||
      leases.has(row.budgetReservationId)
    )
      return stop('INVALID_HISTORY_IDENTITY');
    ids.add(row.attemptId);
    leases.add(row.budgetReservationId);
    generation = row.executionGeneration;
    settlement = null;
    if (row.dispatchState === 'settled' && row.outcome === 'retryable_failure') {
      const matches = input.accounting.filter(
        (r) => r.attemptId === row.attemptId || r.leaseId === row.budgetReservationId
      );
      const receipt = matches[0];
      if (
        matches.length !== 1 ||
        !receipt ||
        receipt.attemptId !== row.attemptId ||
        receipt.leaseId !== row.budgetReservationId ||
        receipt.organizationId !== scope.organizationId ||
        receipt.taskId !== scope.taskId ||
        receipt.sessionId !== scope.sessionId ||
        receipt.executionGeneration !== generation ||
        receipt.disposition !== 'actual' ||
        receipt.schemaVersion !== 1 ||
        receipt.charged.providerCalls !== 1
      )
        return stop('SETTLEMENT_UNVERIFIED');
      settlement = receipt;
    }
  }
  // This evidence set is scoped to one turn. An unmatched receipt cannot establish an empty frontier.
  if (input.accounting.some((r) => !ids.has(r.attemptId) || !leases.has(r.leaseId)))
    return stop('UNMATCHED_ACCOUNTING');
  const decision = decideDurableAttempt({
    ...input,
    maxPhysicalAttempts: LEDGER_V1_ATTEMPTS,
    budgetSettlement: settlement,
  });
  if (decision.action !== 'START_FIRST' && decision.action !== 'CONTINUE_RETRY')
    return stop(decision.reason);
  if (!input.budgetAdmitted) return stop('BUDGET_REFUSED');
  const target = chain[policy.data.enabled ? history.length : 0];
  if (
    !target ||
    !input.eligible.some((e) => e.organizationId === scope.organizationId && same(e, target))
  )
    return stop('NO_ELIGIBLE_CANDIDATE');
  return {
    action:
      history.length === 0
        ? 'KEEP_PRIMARY'
        : policy.data.enabled
          ? 'ADVANCE_CANDIDATE'
          : 'RETRY_CURRENT',
    target,
    nextOrdinal: decision.nextOrdinal,
  };
}
