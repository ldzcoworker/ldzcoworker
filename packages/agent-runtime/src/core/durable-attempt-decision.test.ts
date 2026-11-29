import { describe, it, expect } from 'vitest';
import {
  decideDurableAttempt,
  deriveLogicalTurnId,
  nextOrdinalFromHistory,
  type DurableAttemptDecisionInput,
  type DurableAttemptRecord,
} from './durable-attempt-decision.js';

const base: DurableAttemptDecisionInput = {
  history: [],
  historyComplete: true,
  maxPhysicalAttempts: 3,
  ownershipValid: true,
  deadlineExpired: false,
  cancelled: false,
  budgetSettlement: null,
  sideEffectStarted: false,
  sideEffectUncertain: false,
};

const settled = (ordinal: number, outcome: DurableAttemptRecord['outcome']): DurableAttemptRecord => ({
  attemptId: `attempt-${ordinal}`,
  attemptOrdinal: ordinal,
  dispatchState: 'settled',
  outcome,
});

const unresolved = (
  ordinal: number,
  dispatchState: 'intent' | 'dispatched' | 'uncertain'
): DurableAttemptRecord => ({ attemptOrdinal: ordinal, dispatchState });

const decide = (overrides: Partial<DurableAttemptDecisionInput> = {}) => {
  const attemptId = overrides.history?.at(-1)?.attemptId;
  return decideDurableAttempt({
    ...base, budgetSettlement: attemptId ? { attemptId, disposition: 'actual' } : null, ...overrides,
  });
};

describe('durable attempt decision — eligibility', () => {
  it('1. allows the first attempt with no history', () => {
    expect(decide()).toMatchObject({ action: 'START_FIRST', nextOrdinal: 1 });
  });

  it('2. allows a retry after one settled retryable failure', () => {
    const decision = decide({ history: [settled(1, 'retryable_failure')] });
    expect(decision).toMatchObject({ action: 'CONTINUE_RETRY', nextOrdinal: 2, previousOrdinal: 1 });
  });

  it('3. allows a retry after multiple settled retryable failures', () => {
    const decision = decide({
      history: [settled(1, 'retryable_failure'), settled(2, 'retryable_failure')],
    });
    expect(decision).toMatchObject({ action: 'CONTINUE_RETRY', nextOrdinal: 3 });
  });

  it('4. stops when the durable ceiling is reached', () => {
    const decision = decide({
      maxPhysicalAttempts: 2,
      history: [settled(1, 'retryable_failure'), settled(2, 'retryable_failure')],
    });
    expect(decision).toMatchObject({ action: 'STOP_EXHAUSTED', maxPhysicalAttempts: 2 });
  });

  it('5–7. blocks on every unresolved durable state', () => {
    for (const state of ['intent', 'dispatched', 'uncertain'] as const) {
      expect(decide({ history: [unresolved(1, state)] })).toMatchObject({
        action: 'BLOCK_AMBIGUOUS',
        state,
        attemptOrdinal: 1,
      });
    }
  });

  it('8. stops on a settled permanent failure', () => {
    expect(decide({ history: [settled(1, 'permanent_failure')] })).toMatchObject({
      action: 'STOP_PERMANENT',
    });
  });

  it('9. stops on a settled success (checkpoint authority must resolve it)', () => {
    expect(decide({ history: [settled(1, 'success')] })).toMatchObject({
      action: 'STOP_ALREADY_SUCCEEDED',
      attemptOrdinal: 1,
    });
  });

  it('10. stops with a distinct fence-loss reason', () => {
    const decision = decide({ ownershipValid: false, history: [settled(1, 'retryable_failure')] });
    expect(decision).toMatchObject({ action: 'STOP_FENCE_LOST', reason: 'OWNERSHIP_LOST' });
    expect(decision.action).not.toBe('CONTINUE_RETRY');
  });

  it('11–12. stops on cancellation and deadline before any other consideration', () => {
    expect(decide({ cancelled: true })).toMatchObject({ action: 'STOP_UNSAFE', reason: 'CANCELLED' });
    expect(decide({ deadlineExpired: true })).toMatchObject({
      action: 'STOP_UNSAFE',
      reason: 'DEADLINE_EXPIRED',
    });
  });

  it('13. stops when a tool side effect has started or is uncertain', () => {
    expect(decide({ sideEffectStarted: true })).toMatchObject({
      action: 'STOP_UNSAFE',
      reason: 'SIDE_EFFECT_STARTED',
    });
    expect(decide({ sideEffectUncertain: true })).toMatchObject({
      action: 'STOP_UNSAFE',
      reason: 'SIDE_EFFECT_UNCERTAIN',
    });
  });

  it('14. refuses a retry when settlement evidence is missing', () => {
    expect(
      decide({ history: [settled(1, 'retryable_failure')], budgetSettlement: null })
    ).toMatchObject({ action: 'STOP_UNSAFE', reason: 'SETTLEMENT_UNVERIFIED' });
  });
});

describe('durable attempt decision — history integrity', () => {
  it('15. fails closed on a duplicate ordinal', () => {
    expect(decide({ history: [settled(1, 'retryable_failure'), settled(1, 'retryable_failure')] })).toMatchObject(
      { action: 'STOP_INCONSISTENT', reason: 'ORDINAL_SEQUENCE_INVALID' }
    );
  });

  it('16. fails closed on an ordinal gap or invalid shape', () => {
    expect(decide({ history: [settled(1, 'retryable_failure'), settled(3, 'retryable_failure')] })).toMatchObject(
      { action: 'STOP_INCONSISTENT' }
    );
    expect(decide({ history: [{ attemptOrdinal: 1, dispatchState: 'settled' }] })).toMatchObject({
      action: 'STOP_INCONSISTENT',
      reason: 'SETTLED_WITHOUT_OUTCOME',
    });
    expect(
      decide({
        history: [settled(1, 'success'), settled(2, 'retryable_failure')],
      })
    ).toMatchObject({ action: 'STOP_INCONSISTENT', reason: 'ATTEMPT_AFTER_TERMINAL_OUTCOME' });
  });
});

describe('durable attempt decision — identity and ordinals', () => {
  it('17. keeps logical turn identity stable across recovery generations', () => {
    const before = deriveLogicalTurnId('sess-1', 3);
    const afterRecovery = deriveLogicalTurnId('sess-1', 3);
    expect(before).toBe(afterRecovery);
    expect(before).toBe('sess-1:3');
    // A different turn can never collide.
    expect(deriveLogicalTurnId('sess-1', 4)).not.toBe(before);
    expect(deriveLogicalTurnId('sess-2', 3)).not.toBe(before);
  });

  it('18. a new physical attempt receives the next durable ordinal', () => {
    expect(nextOrdinalFromHistory([])).toBe(1);
    expect(nextOrdinalFromHistory([settled(1, 'retryable_failure')])).toBe(2);
    expect(
      nextOrdinalFromHistory([settled(1, 'retryable_failure'), settled(2, 'retryable_failure')])
    ).toBe(3);
    const decision = decide({ history: [settled(1, 'retryable_failure')] });
    expect(decision).toMatchObject({ nextOrdinal: 2 });
  });

  it('19. persistence retry of the same attempt does not imply a new dispatch', () => {
    // A duplicated persistence write is the SAME durable record, so history does
    // not grow and the decision is unchanged.
    const history = [settled(1, 'retryable_failure')];
    const first = decide({ history });
    const replayedWrite = decide({ history: [...history] });
    expect(replayedWrite).toEqual(first);
    expect(replayedWrite).toMatchObject({ action: 'CONTINUE_RETRY', nextOrdinal: 2 });
  });

  it('20. the decision is pure and does not mutate its input', () => {
    const history = [settled(1, 'retryable_failure')];
    const frozen = Object.freeze([...history]) as DurableAttemptRecord[];
    expect(() => decide({ history: frozen })).not.toThrow();
    expect(history).toHaveLength(1);
    expect(decide({ history })).toEqual(decide({ history }));
  });
});
