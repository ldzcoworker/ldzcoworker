// =============================================================================
// INTEGRATION — Mongo-backed AttemptLedgerPort adapter (P29-5.2B.2b.1)
// =============================================================================
// Exercises the adapter methods (not just the underlying primitives). The adapter
// is not wired into production execution, so nothing here changes runtime paths.

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import mongoose from 'mongoose';
import {
  ProviderAttemptModel,
  ExecutionBudgetModel,
  deriveAttemptId,
} from '@ai-coworker/database';
import type { AttemptLedgerScope, AttemptLedgerPort } from '@ai-coworker/agent-runtime';
import { createAttemptLedgerPort, AttemptLedgerError } from '../../src/runtime/attempt-ledger.js';

const DB_NAME = process.env.MONGODB_DB_NAME ?? 'ai_coworker_worker_integration';
const orgA = new mongoose.Types.ObjectId().toString();
const orgB = new mongoose.Types.ObjectId().toString();
const taskId = new mongoose.Types.ObjectId().toString();
const sessionId = new mongoose.Types.ObjectId().toString();
const otherTask = new mongoose.Types.ObjectId().toString();
const otherSession = new mongoose.Types.ObjectId().toString();

const scope = (overrides: Partial<AttemptLedgerScope> = {}): AttemptLedgerScope => ({
  organizationId: orgA,
  taskId,
  sessionId,
  executionGeneration: 1,
  logicalTurnId: `${sessionId}:1`,
  ...overrides,
});

let ledger: AttemptLedgerPort;

const begin = (overrides: Partial<Parameters<AttemptLedgerPort['beginAttempt']>[0]> = {}) =>
  ledger.beginAttempt({
    ...scope(),
    attemptOrdinal: 1,
    providerType: 'deepseek',
    modelId: 'deepseek-chat',
    ...overrides,
  });

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017', { dbName: DB_NAME });
  await ProviderAttemptModel.syncIndexes();
});

afterAll(async () => {
  await mongoose.disconnect();
});

beforeEach(async () => {
  await Promise.all([ProviderAttemptModel.deleteMany({}), ExecutionBudgetModel.deleteMany({})]);
  ledger = createAttemptLedgerPort();
});

describe('INTEGRATION: Mongo AttemptLedgerPort', () => {
  it('1. persists an intent with provider/model and the reservation id', async () => {
    const result = await begin({ budgetReservationId: 'turn:abc:r1' });
    expect(result.created).toBe(true);
    const doc = await ProviderAttemptModel.findOne({ attemptId: result.attemptId }).lean();
    expect(doc).toMatchObject({
      dispatchState: 'intent',
      providerType: 'deepseek',
      modelId: 'deepseek-chat',
      budgetReservationId: 'turn:abc:r1',
      attemptOrdinal: 1,
      executionGeneration: 1,
    });
  });

  it('2. reads ordered history for the logical turn', async () => {
    await begin({ attemptOrdinal: 2 });
    await begin({ attemptOrdinal: 1 });
    const { history } = await ledger.history(scope());
    expect(history.map((entry) => entry.attemptOrdinal)).toEqual([1, 2]);
    expect(history[0]).toMatchObject({ dispatchState: 'intent', providerType: 'deepseek' });
  });

  it('3–4. duplicate and concurrent begin are idempotent with one winner', async () => {
    const first = await begin();
    const duplicate = await begin();
    expect(duplicate).toMatchObject({ created: false, attemptId: first.attemptId });

    const results = await Promise.all([begin({ attemptOrdinal: 3 }), begin({ attemptOrdinal: 3 })]);
    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(await ProviderAttemptModel.countDocuments({ attemptOrdinal: 3 })).toBe(1);
  });

  it('5–7. intent → dispatched → settled, and dispatched → uncertain', async () => {
    const { attemptId } = await begin();

    const dispatched = await ledger.markDispatched({ attemptId, scope: scope() });
    expect(dispatched).toMatchObject({ ok: true, state: 'dispatched' });

    const settled = await ledger.settleAttempt({
      attemptId,
      scope: scope(),
      outcome: 'success',
      usage: { tokensIn: 11, tokensOut: 3 },
    });
    expect(settled).toMatchObject({ ok: true, state: 'settled' });

    const second = await begin({ attemptOrdinal: 2 });
    await ledger.markDispatched({ attemptId: second.attemptId, scope: scope() });
    const uncertain = await ledger.markUncertainAttempt({
      attemptId: second.attemptId,
      scope: scope(),
      errorCode: 'WORKER_LOST',
    });
    expect(uncertain).toMatchObject({ ok: true, state: 'uncertain' });
  });

  it('8–9. rejects illegal transitions and a stale generation', async () => {
    const { attemptId } = await begin();
    const illegal = await ledger.settleAttempt({
      attemptId,
      scope: scope(),
      outcome: 'success',
    });
    expect(illegal).toMatchObject({ ok: false, reason: 'ILLEGAL_TRANSITION' });

    await ledger.markDispatched({ attemptId, scope: scope() });
    await expect(
      ledger.settleAttempt({
        attemptId,
        scope: scope({ executionGeneration: 2 }),
        outcome: 'success',
      })
    ).rejects.toMatchObject({ code: 'GENERATION_MISMATCH' });
    const doc = await ProviderAttemptModel.findOne({ attemptId }).lean();
    expect(doc?.dispatchState).toBe('dispatched');
  });

  it('10–12. rejects cross-organization, cross-task and wrong-session access', async () => {
    const { attemptId } = await begin();
    await expect(ledger.history(scope({ organizationId: orgB }))).resolves.toEqual({ history: [], historyComplete: false });
    await expect(
      ledger.markDispatched({ attemptId, scope: scope({ organizationId: orgB }) })
    ).rejects.toMatchObject({ code: 'SCOPE_MISMATCH' });
    await expect(
      ledger.markDispatched({ attemptId, scope: scope({ taskId: otherTask }) })
    ).rejects.toMatchObject({ code: 'SCOPE_MISMATCH' });
    await expect(
      ledger.markDispatched({ attemptId, scope: scope({ sessionId: otherSession }) })
    ).rejects.toMatchObject({ code: 'TURN_SCOPE_MISMATCH' });
    // A turn id that does not belong to the supplied session is rejected outright.
    await expect(
      ledger.markDispatched({ attemptId, scope: scope({ logicalTurnId: `${otherSession}:1` }) })
    ).rejects.toMatchObject({ code: 'TURN_SCOPE_MISMATCH' });
  });

  it('13. preserves distinct per-attempt budget reservation ids', async () => {
    const first = await begin({ attemptOrdinal: 1, budgetReservationId: 'turn:a:r1' });
    const second = await begin({ attemptOrdinal: 2, budgetReservationId: 'turn:a:r2' });
    const docs = await ProviderAttemptModel.find({}).sort({ attemptOrdinal: 1 }).lean();
    expect(docs.map((doc) => doc.budgetReservationId)).toEqual(['turn:a:r1', 'turn:a:r2']);
    expect(first.attemptId).not.toBe(second.attemptId);
  });

  it('14. maps a database failure to a typed STORAGE_ERROR', async () => {
    const spy = vi.spyOn(ProviderAttemptModel, 'findOne').mockImplementationOnce(() => {
      throw new Error('mongo down');
    });
    await expect(begin({ attemptOrdinal: 9 })).rejects.toBeInstanceOf(AttemptLedgerError);
    spy.mockRestore();
    // The adapter did not create anything and did not report an implicit success.
    expect(await ProviderAttemptModel.countDocuments({ attemptOrdinal: 9 })).toBe(0);
  });

  it('15–16. an unresolved attempt stays visible; a settled attempt is terminal', async () => {
    const { attemptId } = await begin();
    await ledger.markDispatched({ attemptId, scope: scope() });
    const { history } = await ledger.history(scope());
    expect(history[0]).toMatchObject({ dispatchState: 'dispatched' });

    await ledger.settleAttempt({ attemptId, scope: scope(), outcome: 'retryable_failure' });
    const terminal = await ledger.settleAttempt({ attemptId, scope: scope(), outcome: 'success' });
    expect(terminal).toMatchObject({ ok: false, reason: 'ILLEGAL_TRANSITION' });
    expect((await ledger.history(scope())).history[0]).toMatchObject({
      dispatchState: 'settled',
      outcome: 'retryable_failure',
    });
  });

  it('17. persists no sensitive payload', async () => {
    await begin();
    const docs = await ProviderAttemptModel.find({}).lean();
    const serialized = JSON.stringify(docs);
    expect(serialized).not.toMatch(/sk-|apiKey|authorization|prompt|Bearer/i);
    expect(docs[0]).not.toHaveProperty('request');
    expect(docs[0]).not.toHaveProperty('response');
  });

  it('18. reconciliation without sufficient budget evidence stays unresolved', async () => {
    const { attemptId } = await begin({ budgetReservationId: 'turn:x:r1' });
    await ledger.markDispatched({ attemptId, scope: scope() });

    // No budget document at all: cannot prove anything.
    expect(await ledger.reconcileFromBudget!({ attemptId, scope: scope() })).toEqual({
      ok: false,
      reason: 'BUDGET_UNRESOLVED',
    });

    // The attempt's lease is still held: still unresolved.
    await ExecutionBudgetModel.create({
      taskId,
      organizationId: orgA,
      executionGeneration: 1,
      limits: { turns: 5, providerCalls: 5, toolCalls: 5 },
      consumed: { turns: 0, providerCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
      activeLease: {
        leaseId: 'turn:x:r1',
        workerId: 'w',
        executionGeneration: 1,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        reserved: { providerCalls: 1 },
      },
    });
    expect(await ledger.reconcileFromBudget!({ attemptId, scope: scope() })).toEqual({
      ok: false,
      reason: 'BUDGET_UNRESOLVED',
    });

    // Terminal provenance still requires an exact receipt to verify accounting.
    await ledger.markUncertainAttempt({ attemptId, scope: scope(), errorCode: 'TEST' });
    expect(await ledger.reconcileFromBudget!({ attemptId, scope: scope() })).toEqual({
      ok: false,
      reason: 'BUDGET_UNRESOLVED',
    });
    const budgetBefore = await ExecutionBudgetModel.findOne({ taskId }).lean();
    expect(budgetBefore?.consumed.providerCalls).toBe(0);
  });

  it('allocates distinct attempt ids per ordinal for the same turn', async () => {
    const expected1 = deriveAttemptId({
      organizationId: orgA,
      taskId,
      sessionId,
      executionGeneration: 1,
      logicalTurnId: `${sessionId}:1`,
      attemptOrdinal: 1,
    });
    const first = await begin({ attemptOrdinal: 1 });
    expect(first.attemptId).toBe(expected1);
    const second = await begin({ attemptOrdinal: 2 });
    expect(second.attemptId).not.toBe(first.attemptId);
  });
});
