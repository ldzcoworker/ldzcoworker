// =============================================================================
// INTEGRATION — P29-5.2B.1 ProviderAttempt ledger + crash windows C1–C5
// =============================================================================
// Real MongoDB. State injection reproduces each crash window; no process kill is
// performed here because the ledger is not yet wired into provider dispatch.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import {
  ProviderAttemptModel,
  beginAttempt,
  canTransition,
  decideUnresolvedAttempt,
  deriveAttemptId,
  isRetentionEligible,
  listAttemptsForTask,
  listUnresolvedAttempts,
  markDispatched,
  markUncertainAttempt,
  settleAttempt,
  transitionAttempt,
  AgentSessionModel,
  ExecutionBudgetModel,
} from '@ai-coworker/database';

const DB_NAME = process.env.MONGODB_DB_NAME ?? 'ai_coworker_worker_integration';
const orgA = new mongoose.Types.ObjectId();
const orgB = new mongoose.Types.ObjectId();
const taskId = new mongoose.Types.ObjectId();
const sessionId = new mongoose.Types.ObjectId();

const identity = (overrides: Partial<Parameters<typeof deriveAttemptId>[0]> = {}) => ({
  organizationId: orgA.toString(),
  taskId: taskId.toString(),
  sessionId: sessionId.toString(),
  executionGeneration: 1,
  logicalTurnId: 'turn-1',
  attemptOrdinal: 1,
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
  await Promise.all([
    ProviderAttemptModel.deleteMany({}),
    ExecutionBudgetModel.deleteMany({}),
    AgentSessionModel.deleteMany({}),
  ]);
});

describe('INTEGRATION: ProviderAttempt ledger', () => {
  it('persists one attempt per physical dispatch and is idempotent', async () => {
    const first = await beginAttempt({ ...identity(), providerType: 'deepseek', modelId: 'deepseek-chat' });
    const replay = await beginAttempt({ ...identity(), providerType: 'deepseek', modelId: 'deepseek-chat' });
    expect(first.created).toBe(true);
    expect(replay.created).toBe(false);
    expect(first.attemptId).toBe(replay.attemptId);
    expect(await ProviderAttemptModel.countDocuments({})).toBe(1);

    // A new ordinal is a new physical dispatch.
    const second = await beginAttempt({
      ...identity({ attemptOrdinal: 2 }),
      providerType: 'qwen',
      modelId: 'qwen-max',
    });
    expect(second.attemptId).not.toBe(first.attemptId);
    expect(await ProviderAttemptModel.countDocuments({})).toBe(2);
  });

  it('allows exactly one concurrent CAS transition', async () => {
    const { attemptId } = await beginAttempt({ ...identity(), providerType: 'deepseek', modelId: 'deepseek-chat' });
    const [a, b] = await Promise.all([
      markDispatched({ attemptId, organizationId: orgA.toString(), executionGeneration: 1 }),
      markDispatched({ attemptId, organizationId: orgA.toString(), executionGeneration: 1 }),
    ]);
    const winners = [a, b].filter((result) => result.ok);
    expect(winners).toHaveLength(1);
    expect([a, b].some((result) => !result.ok && result.reason === 'STATE_CHANGED')).toBe(true);
  });

  it('rejects a stale execution generation', async () => {
    const { attemptId } = await beginAttempt({ ...identity(), providerType: 'deepseek', modelId: 'deepseek-chat' });
    const stale = await markDispatched({
      attemptId,
      organizationId: orgA.toString(),
      executionGeneration: 2,
    });
    expect(stale).toMatchObject({ ok: false, reason: 'GENERATION_MISMATCH' });
    const doc = await ProviderAttemptModel.findOne({ attemptId }).lean();
    expect(doc?.dispatchState).toBe('intent');
  });

  it('isolates tenants and never leaks attempts across organizations', async () => {
    await beginAttempt({ ...identity(), providerType: 'deepseek', modelId: 'deepseek-chat' });
    expect(await listUnresolvedAttempts({ organizationId: orgB.toString() })).toEqual([]);
    expect(await listAttemptsForTask({ organizationId: orgB.toString(), taskId: taskId.toString() })).toEqual([]);

    const foreignTransition = await markDispatched({
      attemptId: deriveAttemptId(identity()),
      organizationId: orgB.toString(),
      executionGeneration: 1,
    });
    expect(foreignTransition).toMatchObject({ ok: false, reason: 'NOT_FOUND' });
  });

  it('C1 — crash before intent persistence leaves no attempt and a recoverable budget', async () => {
    // Nothing was persisted for the attempt; a budget reservation exists independently.
    await ExecutionBudgetModel.create({
      taskId,
      organizationId: orgA,
      executionGeneration: 1,
      limits: { turns: 5, providerCalls: 5, toolCalls: 5 },
      consumed: { turns: 0, providerCalls: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 },
      activeLease: {
        leaseId: 'lease-c1',
        workerId: 'worker-a',
        executionGeneration: 1,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 60_000),
        reserved: { providerCalls: 1 },
      },
    });

    expect(await listUnresolvedAttempts({ organizationId: orgA.toString() })).toEqual([]);
    const budget = await ExecutionBudgetModel.findOne({ taskId }).lean();
    expect(budget?.activeLease?.leaseId).toBe('lease-c1');
    expect(budget?.consumed.providerCalls).toBe(0);
  });

  it('C2 — intent persisted without dispatch stays discoverable and never auto-fails', async () => {
    const { attemptId } = await beginAttempt({
      ...identity(),
      providerType: 'deepseek',
      modelId: 'deepseek-chat',
      budgetReservationId: 'lease-c2',
    });
    const unresolved = await listUnresolvedAttempts({
      organizationId: orgA.toString(),
      taskId: taskId.toString(),
    });
    expect(unresolved).toHaveLength(1);
    expect(unresolved[0]).toMatchObject({ attemptId, dispatchState: 'intent', budgetReservationId: 'lease-c2' });

    // Conservative decision: wait for the lease, then mark uncertain. Never "failed".
    expect(
      decideUnresolvedAttempt({ state: 'intent', ageMs: 0, leaseTtlMs: 60_000, budgetSettled: false, budgetUncertain: false }).action
    ).toBe('await_lease');
    const doc = await ProviderAttemptModel.findOne({ attemptId }).lean();
    expect(doc?.dispatchState).toBe('intent');
    expect(doc?.expiresAt).toBeUndefined();
  });

  it('C3 — dispatched attempt may have executed and becomes uncertain, not replayable', async () => {
    const { attemptId } = await beginAttempt({ ...identity(), providerType: 'deepseek', modelId: 'deepseek-chat' });
    await markDispatched({ attemptId, organizationId: orgA.toString(), executionGeneration: 1 });

    expect(await listUnresolvedAttempts({ organizationId: orgA.toString() })).toHaveLength(1);
    const uncertain = await markUncertainAttempt({
      attemptId,
      organizationId: orgA.toString(),
      executionGeneration: 1,
      errorCode: 'WORKER_LOST',
    });
    expect(uncertain.ok).toBe(true);

    // Uncertain can never go back to dispatched/settled-success without evidence.
    expect(canTransition('uncertain', 'dispatched')).toBe(false);
    const replay = await transitionAttempt({
      attemptId,
      organizationId: orgA.toString(),
      executionGeneration: 1,
      to: 'dispatched',
    });
    expect(replay).toMatchObject({ ok: false, reason: 'ILLEGAL_TRANSITION' });
    expect(
      decideUnresolvedAttempt({ state: 'uncertain', ageMs: 10, leaseTtlMs: 1, budgetSettled: true, budgetUncertain: false }).action
    ).toBe('reconcile_required');
  });

  it('C4 — response lost: usage unknown, never recorded as success', async () => {
    const { attemptId } = await beginAttempt({ ...identity(), providerType: 'deepseek', modelId: 'deepseek-chat' });
    await markDispatched({ attemptId, organizationId: orgA.toString(), executionGeneration: 1 });

    // Authoritative budget evidence is absent: reconcile conservatively.
    expect(
      decideUnresolvedAttempt({ state: 'dispatched', ageMs: 10, leaseTtlMs: 1, budgetSettled: false, budgetUncertain: false }).action
    ).toBe('mark_uncertain');

    const result = await markUncertainAttempt({
      attemptId,
      organizationId: orgA.toString(),
      executionGeneration: 1,
      errorCode: 'RESPONSE_LOST',
    });
    expect(result.ok).toBe(true);
    const doc = await ProviderAttemptModel.findOne({ attemptId }).lean();
    expect(doc?.outcome).toBe('unknown');
    expect(doc?.usage).toBeUndefined();
    expect(doc?.dispatchState).toBe('uncertain');
  });

  it('C5 — settlement already happened: ledger reconciliation is idempotent, never duplicated', async () => {
    const { attemptId } = await beginAttempt({ ...identity(), providerType: 'deepseek', modelId: 'deepseek-chat' });
    await markDispatched({ attemptId, organizationId: orgA.toString(), executionGeneration: 1 });

    // Budget was settled authoritatively; the ledger update is the retried step.
    const first = await settleAttempt({
      attemptId,
      organizationId: orgA.toString(),
      executionGeneration: 1,
      outcome: 'success',
      usage: { tokensIn: 11, tokensOut: 3 },
    });
    expect(first.ok).toBe(true);
    const second = await settleAttempt({
      attemptId,
      organizationId: orgA.toString(),
      executionGeneration: 1,
      outcome: 'success',
      usage: { tokensIn: 11, tokensOut: 3 },
    });
    expect(second).toMatchObject({ ok: false, reason: 'ILLEGAL_TRANSITION' });

    const docs = await ProviderAttemptModel.find({ attemptId }).lean();
    expect(docs).toHaveLength(1);
    expect(docs[0]!.usage).toMatchObject({ tokensIn: 11, tokensOut: 3 });
    expect(docs[0]!.settledAt).toBeInstanceOf(Date);
  });

  it('retains settled and unresolved evidence without arming expiration', async () => {
    const settled = await beginAttempt({ ...identity(), providerType: 'deepseek', modelId: 'deepseek-chat' });
    await markDispatched({ attemptId: settled.attemptId, organizationId: orgA.toString(), executionGeneration: 1 });
    await settleAttempt({
      attemptId: settled.attemptId,
      organizationId: orgA.toString(),
      executionGeneration: 1,
      outcome: 'success',
    });
    const settledDoc = await ProviderAttemptModel.findOne({ attemptId: settled.attemptId }).lean();
    expect(settledDoc?.dispatchState).toBe('settled');
    expect(settledDoc?.expiresAt).toBeUndefined();
    expect(isRetentionEligible({ dispatchState: 'settled', expiresAt: settledDoc?.expiresAt })).toBe(false);

    const unresolved = await beginAttempt({ ...identity({ attemptOrdinal: 2 }), providerType: 'qwen', modelId: 'qwen-max' });
    const unresolvedDoc = await ProviderAttemptModel.findOne({ attemptId: unresolved.attemptId }).lean();
    expect(unresolvedDoc?.expiresAt).toBeUndefined();
    expect(isRetentionEligible({ dispatchState: 'intent', expiresAt: unresolvedDoc?.expiresAt })).toBe(false);
  });

  it('enforces the unique physical-attempt identity at the database level', async () => {
    await beginAttempt({ ...identity(), providerType: 'deepseek', modelId: 'deepseek-chat' });
    const duplicate = ProviderAttemptModel.create({
      attemptId: 'manual-duplicate-id',
      organizationId: orgA,
      taskId,
      sessionId,
      executionGeneration: 1,
      logicalTurnId: 'turn-1',
      attemptOrdinal: 1,
      providerType: 'qwen',
      modelId: 'qwen-max',
      dispatchState: 'intent',
    });
    await expect(duplicate).rejects.toMatchObject({ code: 11000 });
  });
});
