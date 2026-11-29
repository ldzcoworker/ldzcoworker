import { describe, expect, it } from 'vitest';
import { decideFallback, type FallbackDecisionInput } from './fallback-decision.js';

const primary = { providerType: 'deepseek', modelId: 'deepseek-chat' };
const next = { providerType: 'qwen', modelId: 'qwen-max' };
const third = { providerType: 'openai', modelId: 'gpt-test' };
const chain = [primary, next, third];
function example(count = 1): FallbackDecisionInput {
  const scope = {
    organizationId: 'org',
    taskId: 'task',
    sessionId: 'session',
    logicalTurnId: 'session:1',
    executionGeneration: 3,
  };
  const history = Array.from({ length: count }, (_, i) => ({
    ...scope,
    ...chain[i]!,
    attemptOrdinal: i + 1,
    executionGeneration: i + 1,
    attemptId: 'id' + i,
    budgetReservationId: 'lease' + i,
    dispatchState: 'settled' as const,
    outcome: 'retryable_failure' as const,
  }));
  return {
    scope,
    pinned: {
      primary,
      fingerprintSchemaVersion: 2,
      providerFallback: { enabled: true, candidates: [next, third] },
    },
    history,
    accounting: history.map((row) => ({
      ...scope,
      schemaVersion: 1,
      sessionId: scope.sessionId,
      leaseId: row.budgetReservationId,
      attemptId: row.attemptId,
      executionGeneration: row.executionGeneration,
      disposition: 'actual',
      settledAt: new Date(0),
      charged: {
        providerCalls: 1,
        turns: 1,
        toolCalls: 0,
        inputTokens: 4,
        outputTokens: 1,
        totalTokens: 5,
        costMicros: 3,
      },
    })),
    eligible: chain.map((t) => ({ ...t, organizationId: scope.organizationId })),
    historyComplete: true,
    ownershipValid: true,
    cancelled: false,
    deadlineExpired: false,
    sideEffectStarted: false,
    sideEffectUncertain: false,
    budgetAdmitted: true,
  };
}
describe('inert fallback selection', () => {
  it('cannot start a turn with unmatched accounting evidence', () => {
    const i = example();
    i.history = [];
    expect(decideFallback(i)).toEqual({ action: 'STOP', reason: 'UNMATCHED_ACCOUNTING' });
  });
  it('refuses another session’s logical turn', () => {
    const i = example(0);
    i.scope.logicalTurnId = 'foreign:1';
    expect(decideFallback(i)).toEqual({ action: 'STOP', reason: 'INVALID_TURN_SCOPE' });
  });
  const retry = { action: 'RETRY_CURRENT', target: primary, nextOrdinal: 2 };
  it('D1 disabled keeps the primary', () => {
    const i = example();
    i.pinned.providerFallback = { enabled: false, candidates: [next] };
    expect(decideFallback(i)).toEqual(retry);
  });
  it('D2 legacy snapshot remains primary-only', () => {
    const i = example();
    i.pinned = { primary };
    expect(decideFallback(i)).toEqual(retry);
  });
  it('D3 metered retryable rejection proposes candidate', () => {
    expect(decideFallback(example())).toEqual({
      action: 'ADVANCE_CANDIDATE',
      target: next,
      nextOrdinal: 2,
    });
  });
  it('D4 pinned order governs even when eligibility order differs', () => {
    const i = example();
    i.eligible = [...i.eligible].reverse();
    expect(decideFallback(i)).toMatchObject({ target: next });
  });
  it('D5 switching cannot buy a fourth call', () => {
    expect(decideFallback(example(3))).toMatchObject({
      reason: 'PHYSICAL_ATTEMPT_CEILING_REACHED',
    });
  });
  it('D6 takeover continues global ordinal', () => {
    expect(decideFallback(example(2))).toEqual({
      action: 'ADVANCE_CANDIDATE',
      target: third,
      nextOrdinal: 3,
    });
  });
  type Change = (i: FallbackDecisionInput) => void;
  const stops: [string, number, Change, string][] = [
    [
      'D7 unresolved primary',
      1,
      (i) => {
        i.history[0]!.dispatchState = 'intent';
      },
      'UNRESOLVED_INTENT',
    ],
    [
      'D8 unresolved fallback',
      2,
      (i) => {
        i.history[1]!.dispatchState = 'dispatched';
      },
      'UNRESOLVED_DISPATCHED',
    ],
    [
      'D9 conservative',
      1,
      (i) => {
        i.accounting[0]!.disposition = 'conservative';
      },
      'SETTLEMENT_UNVERIFIED',
    ],
    [
      'D10 missing actual',
      1,
      (i) => {
        i.accounting = [];
      },
      'SETTLEMENT_UNVERIFIED',
    ],
    [
      'D11 released',
      1,
      (i) => {
        i.accounting[0]!.disposition = 'released_unused';
      },
      'SETTLEMENT_UNVERIFIED',
    ],
    [
      'D12 permanent',
      1,
      (i) => {
        i.history[0]!.outcome = 'permanent_failure';
      },
      'TERMINAL_PERMANENT_FAILURE',
    ],
    [
      'D13 authentication rejection persisted as permanent',
      1,
      (i) => {
        i.history[0]!.outcome = 'permanent_failure';
        i.accounting = [];
      },
      'TERMINAL_PERMANENT_FAILURE',
    ],
    [
      'D14 cancellation',
      1,
      (i) => {
        i.cancelled = true;
      },
      'CANCELLED',
    ],
    [
      'D15 deadline',
      1,
      (i) => {
        i.deadlineExpired = true;
      },
      'DEADLINE_EXPIRED',
    ],
    [
      'D16 budget',
      1,
      (i) => {
        i.budgetAdmitted = false;
      },
      'BUDGET_REFUSED',
    ],
    [
      'D17 ownership',
      1,
      (i) => {
        i.ownershipValid = false;
      },
      'OWNERSHIP_LOST',
    ],
    [
      'D18 tool receipt',
      1,
      (i) => {
        i.sideEffectUncertain = true;
      },
      'SIDE_EFFECT_UNCERTAIN',
    ],
    [
      'D19 foreign model',
      1,
      (i) => {
        i.history[0]!.modelId = 'other';
      },
      'INVALID_CANDIDATE_SEQUENCE',
    ],
    [
      'D20 duplicate ordinal',
      2,
      (i) => {
        i.history[1]!.attemptOrdinal = 1;
      },
      'ORDINAL_SEQUENCE_INVALID',
    ],
    [
      'D21 primary revisit',
      2,
      (i) => {
        Object.assign(i.history[1]!, primary);
      },
      'INVALID_CANDIDATE_SEQUENCE',
    ],
    [
      'D22 successful turn',
      1,
      (i) => {
        i.history[0]!.outcome = 'success';
      },
      'CHECKPOINT_AUTHORITY_REQUIRED',
    ],
    [
      'D23 malformed Mixed',
      0,
      (i) => {
        i.pinned.providerFallback = { enabled: 'true' };
      },
      'INVALID_PINNED_POLICY',
    ],
    [
      'D24 unknown schema',
      0,
      (i) => {
        i.pinned.fingerprintSchemaVersion = 3;
      },
      'UNKNOWN_FINGERPRINT_VERSION',
    ],
    [
      'D25 absent credential cannot reset ceiling',
      3,
      (i) => {
        i.eligible = [];
      },
      'PHYSICAL_ATTEMPT_CEILING_REACHED',
    ],
    [
      'D26 chain exhausted',
      2,
      (i) => {
        i.pinned.providerFallback = { enabled: true, candidates: [next] };
      },
      'NO_ELIGIBLE_CANDIDATE',
    ],
    [
      'foreign accounting',
      2,
      (i) => {
        i.accounting[0]!.organizationId = 'foreign';
      },
      'SETTLEMENT_UNVERIFIED',
    ],
    [
      'future generation',
      1,
      (i) => {
        i.history[0]!.executionGeneration = 4;
      },
      'INVALID_HISTORY_IDENTITY',
    ],
    [
      'duplicate primary',
      0,
      (i) => {
        i.pinned.providerFallback = { enabled: true, candidates: [primary] };
      },
      'INVALID_PINNED_POLICY',
    ],
    [
      'candidate unavailable',
      1,
      (i) => {
        i.eligible = [{ ...third, organizationId: 'org' }];
      },
      'NO_ELIGIBLE_CANDIDATE',
    ],
  ];
  it.each(stops)('%s', (_label, count, change, reason) => {
    const i = example(count);
    change(i);
    expect(decideFallback(i)).toEqual({ action: 'STOP', reason });
  });
  it('D27 serialized inputs reconstruct the same frontier', () => {
    const i = example(2);
    expect(decideFallback(structuredClone(i))).toEqual(decideFallback(i));
  });
  it('D28 independent pinned snapshot survives a live edit', () => {
    const i = example();
    const live = structuredClone(i.pinned);
    live.providerFallback = { enabled: false };
    expect(decideFallback(i)).toMatchObject({ target: next });
  });
  it('empty history starts primary', () =>
    expect(decideFallback(example(0))).toEqual({
      action: 'KEEP_PRIMARY',
      target: primary,
      nextOrdinal: 1,
    }));
});
