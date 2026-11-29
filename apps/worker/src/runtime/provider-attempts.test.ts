import { describe, it, expect } from 'vitest';
import {
  ATTEMPT_RETENTION_MS,
  canTransition,
  decideUnresolvedAttempt,
  deriveAttemptId,
  isRetentionEligible,
} from '@ai-coworker/database';

const identity = {
  organizationId: '6b0000000000000000000001',
  taskId: '6b0000000000000000000002',
  sessionId: '6b0000000000000000000003',
  executionGeneration: 2,
  logicalTurnId: 'turn-1',
  attemptOrdinal: 1,
};

describe('provider attempt identity', () => {
  it('is deterministic for the same dispatch', () => {
    expect(deriveAttemptId(identity)).toBe(deriveAttemptId({ ...identity }));
    expect(deriveAttemptId(identity)).toHaveLength(48);
  });

  it('changes for a new physical dispatch', () => {
    expect(deriveAttemptId(identity)).not.toBe(
      deriveAttemptId({ ...identity, attemptOrdinal: 2 })
    );
    expect(deriveAttemptId(identity)).not.toBe(
      deriveAttemptId({ ...identity, logicalTurnId: 'turn-2' })
    );
    expect(deriveAttemptId(identity)).not.toBe(
      deriveAttemptId({ ...identity, executionGeneration: 3 })
    );
  });

  it('contains no secret material', () => {
    const id = deriveAttemptId(identity);
    expect(id).toMatch(/^[a-f0-9]{48}$/);
  });
});

describe('provider attempt state machine', () => {
  it('allows exactly the documented transitions', () => {
    expect(canTransition('intent', 'dispatched')).toBe(true);
    expect(canTransition('intent', 'uncertain')).toBe(true);
    expect(canTransition('dispatched', 'settled')).toBe(true);
    expect(canTransition('dispatched', 'uncertain')).toBe(true);
    expect(canTransition('uncertain', 'settled')).toBe(true);
  });

  it('rejects replay and history rewrites', () => {
    expect(canTransition('settled', 'dispatched')).toBe(false);
    expect(canTransition('settled', 'uncertain')).toBe(false);
    expect(canTransition('uncertain', 'dispatched')).toBe(false);
    expect(canTransition('intent', 'settled')).toBe(false);
    expect(canTransition('dispatched', 'intent')).toBe(false);
  });

  it('rejects unknown statuses', () => {
    expect(canTransition('nonsense' as never, 'dispatched')).toBe(false);
  });
});

describe('unresolved attempt decision (conservative)', () => {
  it('never returns a replay decision', () => {
    const decisions = [
      decideUnresolvedAttempt({ state: 'intent', ageMs: 0, leaseTtlMs: 1000, budgetSettled: false, budgetUncertain: false }),
      decideUnresolvedAttempt({ state: 'intent', ageMs: 5000, leaseTtlMs: 1000, budgetSettled: false, budgetUncertain: false }),
      decideUnresolvedAttempt({ state: 'dispatched', ageMs: 0, leaseTtlMs: 1000, budgetSettled: false, budgetUncertain: false }),
      decideUnresolvedAttempt({ state: 'dispatched', ageMs: 5000, leaseTtlMs: 1000, budgetSettled: false, budgetUncertain: true }),
      decideUnresolvedAttempt({ state: 'dispatched', ageMs: 5000, leaseTtlMs: 1000, budgetSettled: true, budgetUncertain: false }),
      decideUnresolvedAttempt({ state: 'uncertain', ageMs: 0, leaseTtlMs: 1000, budgetSettled: false, budgetUncertain: false }),
    ];
    for (const decision of decisions) {
      expect(['none', 'await_lease', 'mark_uncertain', 'reconcile_settled', 'reconcile_required']).toContain(
        decision.action
      );
    }
  });

  it('waits for the budget lease before declaring uncertainty', () => {
    expect(
      decideUnresolvedAttempt({ state: 'intent', ageMs: 10, leaseTtlMs: 1000, budgetSettled: false, budgetUncertain: false })
    ).toEqual({ action: 'await_lease', reason: 'INTENT_LEASE_HELD' });
    expect(
      decideUnresolvedAttempt({ state: 'intent', ageMs: 2000, leaseTtlMs: 1000, budgetSettled: false, budgetUncertain: false })
    ).toEqual({ action: 'mark_uncertain', reason: 'INTENT_UNRESOLVED' });
  });

  it('reconciles from authoritative budget evidence only', () => {
    expect(
      decideUnresolvedAttempt({ state: 'dispatched', ageMs: 10, leaseTtlMs: 1000, budgetSettled: true, budgetUncertain: false })
    ).toEqual({ action: 'reconcile_settled', reason: 'BUDGET_AUTHORITATIVE' });
    expect(
      decideUnresolvedAttempt({ state: 'dispatched', ageMs: 10, leaseTtlMs: 1000, budgetSettled: false, budgetUncertain: true })
    ).toEqual({ action: 'mark_uncertain', reason: 'BUDGET_UNCERTAIN' });
    expect(
      decideUnresolvedAttempt({ state: 'uncertain', ageMs: 10, leaseTtlMs: 1000, budgetSettled: true, budgetUncertain: false })
    ).toEqual({ action: 'reconcile_required', reason: 'UNCERTAIN_NEEDS_EVIDENCE' });
  });
});

describe('retention eligibility', () => {
  it('arms only terminal attempts and never unresolved ones', () => {
    expect(isRetentionEligible({ dispatchState: 'settled', expiresAt: new Date() })).toBe(true);
    expect(isRetentionEligible({ dispatchState: 'settled' })).toBe(false);
    expect(isRetentionEligible({ dispatchState: 'intent', expiresAt: new Date() })).toBe(false);
    expect(isRetentionEligible({ dispatchState: 'dispatched', expiresAt: new Date() })).toBe(false);
    expect(isRetentionEligible({ dispatchState: 'uncertain', expiresAt: new Date() })).toBe(false);
    expect(ATTEMPT_RETENTION_MS).toBeGreaterThan(7 * 24 * 60 * 60 * 1000);
  });
});
