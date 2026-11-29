import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AgentSessionModel, ExecutionBudgetModel, ProviderAttemptModel, SETTLEMENT_RECEIPT_LIMIT,
  prepareAttemptIndexes, reconcileExpiredBudgetLease,
} from '@ai-coworker/database';
import { decideDurableAttempt, type AttemptLedgerScope } from '@ai-coworker/agent-runtime';
import { createAttemptLedgerPort } from '../runtime/attempt-ledger.js';
import {
  acquireBudgetLease, advanceBudgetGeneration, ensureBudget, releaseBudgetLease, settleBudgetLease,
} from '../runtime/execution-budget.js';

const id = () => new mongoose.Types.ObjectId().toHexString();
const ledger = createAttemptLedgerPort();
let scope: AttemptLedgerScope;
const identity = () => ({ organizationId: scope.organizationId, taskId: scope.taskId });
const budget = () => ExecutionBudgetModel.findOne(identity()).lean().orFail();
const lease = (leaseId: string) => ({ ...scope, leaseId });
const reserve = (leaseId: string, generation = 1) => acquireBudgetLease({
  ...lease(leaseId), executionGeneration: generation, estimated: { providerCalls: 1, inputTokens: 9 },
});
const settle = (leaseId: string) => settleBudgetLease({ ...lease(leaseId), actual: { providerCalls: 1, inputTokens: 3 } });
async function attempt(leaseId: string, ordinal = 1, context = scope) {
  const result = await ledger.beginAttempt({
    ...context, budgetReservationId: leaseId, attemptOrdinal: ordinal, providerType: 'test', modelId: 'test',
  });
  return { scope: context, attemptId: result.attemptId };
}
const unresolved = { ok: false, reason: 'BUDGET_UNRESOLVED' };
const reconcile = (target: Awaited<ReturnType<typeof attempt>>) => ledger.reconcileFromBudget!(target);

beforeAll(async () => {
  const name = process.env.MONGODB_DB_NAME;
  if (!name || !/_(test|integration)$/.test(name)) throw Error('Explicit disposable database required');
  await mongoose.connect(process.env.MONGODB_URI!, { dbName: name + '_receipt_test' });
  expect(mongoose.connection.name).toBe(name + '_receipt_test');
  await prepareAttemptIndexes();
  await ExecutionBudgetModel.init();
});
afterAll(async () => { await mongoose.disconnect(); });
beforeEach(async () => {
  const sessionId = id();
  scope = { organizationId: id(), taskId: id(), executionGeneration: 1, sessionId, logicalTurnId: sessionId + ':1' };
  await AgentSessionModel.create({ ...identity(), _id: sessionId, employeeId: id(), attemptHistoryFromStart: true });
  await ensureBudget({ ...identity(), limits: { providerCalls: 1000, inputTokens: 10000 } });
});

describe('durable per-lease accounting evidence', () => {
  it('B1 records two distinct leases, generations, timestamps and exact charges', async () => {
    for (const leaseId of ['a', 'b']) {
      expect((await reserve(leaseId)).ok).toBe(true);
      expect((await settle(leaseId)).ok).toBe(true);
    }
    const doc = await budget();
    expect(doc.settlementReceipts?.map(r => r.leaseId)).toEqual(['a', 'b']);
    for (const r of doc.settlementReceipts!) expect(r).toMatchObject({
      executionGeneration: 1, sessionId: scope.sessionId, settledAt: expect.any(Date),
      disposition: 'actual', charged: { providerCalls: 1, inputTokens: 3, totalTokens: 0 },
    });
    expect(doc.consumed.inputTokens).toBe(6);
  });
  it('B2 reads earlier accounting while another lease is active', async () => {
    const target = await attempt('a');
    await reserve('a'); await settle('a'); await reserve('b');
    expect(await reconcile(target)).toMatchObject({ ok: true, evidence: { ...identity(), leaseId: 'a' } });
    expect((await budget()).activeLease?.leaseId).toBe('b');
  });
  it('B3 rejects duplicate settlement and reservation ID reuse', async () => {
    await reserve('a'); expect((await settle('a')).ok).toBe(true);
    expect(await settle('a')).toEqual({ ok: false });
    expect(await reserve('a')).toMatchObject({ ok: false, reason: 'RECEIPT_UNAVAILABLE' });
    expect((await budget()).settlementReceipts).toHaveLength(1);
    expect((await budget()).consumed.inputTokens).toBe(3);
  });
  it('B4 concurrent actual and conservative settlement produce exactly the winning charge', async () => {
    await reserve('race');
    const [actual, conservative] = await Promise.all([settle('race'), settleBudgetLease(lease('race'))]);
    expect([actual.ok, conservative.ok].filter(Boolean)).toHaveLength(1);
    const doc = await budget();
    expect(doc.settlementReceipts).toHaveLength(1);
    expect(doc.settlementReceipts![0]).toMatchObject({ disposition: actual.ok ? 'actual' : 'conservative', charged: doc.consumed });
    expect(doc.consumed.inputTokens).toBe(actual.ok ? 3 : 9);
  });
  it('B5 leaves legacy consumed counters intact and missing lease evidence unresolved', async () => {
    const target = await attempt('old');
    await ExecutionBudgetModel.updateOne(identity(), { $unset: { settlementReceipts: 1 }, $set: { 'consumed.inputTokens': 41 } });
    expect(await reconcile(target)).toEqual(unresolved);
    await reserve('new'); await settle('new');
    expect((await budget()).consumed.inputTokens).toBe(44);
    expect(await reconcile(target)).toEqual(unresolved);
  });
  it('B6 rejects foreign organization, task, session and reservation generation', async () => {
    await reserve('only'); await settle('only');
    await advanceBudgetGeneration({ ...identity(), executionGeneration: 2 });
    const sessionId = id();
    for (const patch of [{ organizationId: id() }, { taskId: id() },
      { sessionId, logicalTurnId: sessionId + ':1' }, { executionGeneration: 2 }]) {
      const target = await attempt('only', 2, { ...scope, ...patch });
      expect(await reconcile(target)).toEqual(unresolved);
      await ProviderAttemptModel.deleteOne({ attemptId: target.attemptId });
    }
    expect(await reconcile(await attempt('other'))).toEqual(unresolved);
  });
  it('B7 stale settlement leaves a newer generation lease and its receipt slot untouched', async () => {
    await reserve('old'); await settle('old');
    await advanceBudgetGeneration({ ...identity(), executionGeneration: 2 });
    expect((await reserve('new', 2)).ok).toBe(true);
    const before = await budget();
    expect(await settle('new')).toEqual({ ok: false });
    expect(await budget()).toEqual(before);
  });
  it('B8 distinguishes conservative accounting from retry authority', async () => {
    const target = await attempt('a');
    await reserve('a'); await ledger.markDispatched(target);
    await settleBudgetLease({ ...lease('a'), uncertain: true, actual: { inputTokens: 1 } });
    const result = await reconcile(target);
    expect(result).toMatchObject({ ok: true, state: 'dispatched', evidence: { disposition: 'conservative', charged: { inputTokens: 9 } } });
    if (!result.ok) throw Error('expected receipt');
    const history = await ledger.history(scope);
    const input = { ...history, budgetSettlement: result.evidence, ownershipValid: true, cancelled: false,
      deadlineExpired: false, sideEffectStarted: false, maxPhysicalAttempts: 3 };
    expect(decideDurableAttempt(input).action).toBe('BLOCK_AMBIGUOUS');
    // Exercise the decision contract for a retryable classification without persisting an invented outcome.
    expect(decideDurableAttempt({ ...input, history: [{ attemptId: target.attemptId, attemptOrdinal: 1,
      dispatchState: 'settled', outcome: 'retryable_failure' }] })).toMatchObject({ action: 'STOP_UNSAFE' });
  });
  it('B9 a server rejection of the receipt rejects the entire settlement', async () => {
    await reserve('atomic');
    const before = await budget();
    const db = mongoose.connection.db!;
    const collMod = ExecutionBudgetModel.collection.name;
    await db.command({ collMod, validator: { 'settlementReceipts.leaseId': { $ne: 'atomic' } } });
    try {
      await expect(settle('atomic')).rejects.toMatchObject({ code: 121 });
      expect(await budget()).toEqual(before);
    } finally { await db.command({ collMod, validator: {} }); }
    expect((await settle('atomic')).ok).toBe(true);
  });
  it('B10 reserves space before acquisition and never evicts unresolved evidence', async () => {
    const target = await attempt('first');
    await ledger.markDispatched(target);
    await reserve('first'); await settle('first');
    for (let i = 1; i < SETTLEMENT_RECEIPT_LIMIT; i++) {
      const leaseId = 'unused-' + i;
      expect((await reserve(leaseId)).ok).toBe(true);
      expect(await releaseBudgetLease(lease(leaseId))).toBe(true);
    }
    const before = await budget();
    expect(before.settlementReceipts).toHaveLength(SETTLEMENT_RECEIPT_LIMIT);
    expect(await reserve('overflow')).toMatchObject({ ok: false, reason: 'RECEIPT_UNAVAILABLE' });
    expect(await budget()).toEqual(before);
    expect(await reconcile(target)).toMatchObject({ ok: true, state: 'dispatched', evidence: { leaseId: 'first' } });
  }, 120_000);
  it('B11 repeated reconciliation changes neither authority, including after a read failure', async () => {
    const target = await attempt('a');
    await reserve('a'); await settle('a'); await ledger.markUncertainAttempt(target);
    const before = await budget();
    const provenance = () => ProviderAttemptModel.find(identity()).lean();
    const attempts = await provenance();
    const result = await reconcile(target);
    expect(result).toMatchObject({ ok: true, state: 'uncertain', evidence: { disposition: 'actual' } });
    expect(await reconcile(target)).toEqual(result);
    const broken = createAttemptLedgerPort({ readBudget: async () => { throw Error('offline'); } });
    await expect(broken.reconcileFromBudget!(target)).rejects.toMatchObject({ code: 'STORAGE_ERROR' });
    expect(await budget()).toEqual(before);
    expect(await provenance()).toEqual(attempts);
  });
  it('B12 expired lease is recovered once with its original generation after takeover', async () => {
    const target = await attempt('old');
    await acquireBudgetLease({ ...lease('old'), now: new Date(1000), ttlMs: 1, estimated: { inputTokens: 7 } });
    await advanceBudgetGeneration({ ...identity(), executionGeneration: 2 });
    expect(await reserve('later', 2)).toMatchObject({ ok: false, reason: 'LEASE_UNCERTAIN' });
    const recovery = { ...identity(), executionGeneration: 2 };
    expect(await reconcileExpiredBudgetLease(recovery)).toMatchObject({ ok: true, outcome: 'UNKNOWN_USAGE' });
    expect(await reconcileExpiredBudgetLease(recovery)).toMatchObject({ ok: false, reason: 'NO_LEASE' });
    expect(await reconcile(target)).toMatchObject({ ok: true, evidence: { executionGeneration: 1, disposition: 'conservative', charged: { inputTokens: 7 } } });
    expect((await budget()).consumed.inputTokens).toBe(7);
  });
  it('keeps the origin of an already-active legacy lease unverifiable', async () => {
    const target = await attempt('legacy');
    await reserve('legacy');
    await ExecutionBudgetModel.updateOne(identity(), { $unset: { 'activeLease.executionGeneration': 1 } });
    expect((await settle('legacy')).ok).toBe(true);
    expect((await budget()).settlementReceipts?.[0]?.executionGeneration).toBeNull();
    expect(await reconcile(target)).toEqual(unresolved);
  });
});
