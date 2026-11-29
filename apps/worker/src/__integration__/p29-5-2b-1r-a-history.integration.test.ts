import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import mongoose from 'mongoose';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentSessionModel, ProviderAttemptModel, deriveAttemptId, prepareAttemptIndexes,
} from '@ai-coworker/database';
import {
  decideDurableAttempt, nextOrdinalFromHistory, type AttemptLedgerScope,
} from '@ai-coworker/agent-runtime';
import { createAttemptLedgerPort } from '../runtime/attempt-ledger.js';

const ledger = createAttemptLedgerPort();
const id = () => new mongoose.Types.ObjectId().toHexString();
let scope: AttemptLedgerScope;
const provider = createServer((req, res) => {
  res.writeHead(req.url === '/available' ? 200 : 503);
  res.end();
});
let providerUrl: string;

beforeAll(async () => {
  const name = process.env.MONGODB_DB_NAME;
  if (!name || !/_(integration|test)$/.test(name)) throw new Error('Disposable database required');
  // This suite exercises DDL. Keep its collection and indexes separate from the other suites.
  await mongoose.connect(process.env.MONGODB_URI!, { dbName: name + '_ordinal_test' });
  expect(mongoose.connection.name).toBe(name + '_ordinal_test');
  await prepareAttemptIndexes();
  await new Promise<void>((resolve) => provider.listen(0, '127.0.0.1', resolve));
  providerUrl = 'http://127.0.0.1:' + (provider.address() as AddressInfo).port;
});

afterAll(async () => {
  if (provider.listening) await new Promise<void>((resolve) => provider.close(() => resolve()));
  await mongoose.disconnect();
});

beforeEach(async () => {
  await ProviderAttemptModel.deleteMany({});
  const sessionId = id();
  scope = {
    organizationId: id(), taskId: id(), sessionId, logicalTurnId: sessionId + ':1',
    executionGeneration: 1,
  };
  await AgentSessionModel.create({
    _id: sessionId, organizationId: scope.organizationId, taskId: scope.taskId,
    employeeId: id(), attemptHistoryFromStart: true,
  });
});

function input(generation = 1, ordinal = 1) {
  return { ...scope, executionGeneration: generation, attemptOrdinal: ordinal,
    providerType: 'local-test', modelId: 'test-model' };
}
const takeover = () => ({ ...scope, executionGeneration: 3 });
const read = () => ledger.history(takeover());
const decide = async (maxPhysicalAttempts = 4) => decideDurableAttempt({
  ...await read(), maxPhysicalAttempts, ownershipValid: true, deadlineExpired: false,
  cancelled: false, budgetSettlement: null, sideEffectStarted: false,
});

async function dispatch(generation = 1, ordinal = 1) {
  const identity = input(generation, ordinal);
  const { attemptId } = await ledger.beginAttempt(identity);
  expect(await ledger.markDispatched({ attemptId, scope: identity })).toMatchObject({ ok: true });
  return { attemptId, scope: identity };
}

// Persist the observed test provider response as provenance. No accounting evidence is supplied.
async function recordResponse(path: '/available' | '/unavailable', generation = 1, ordinal = 1) {
  const attempt = await dispatch(generation, ordinal);
  const response = await fetch(providerUrl + path);
  await response.arrayBuffer();
  expect([200, 503]).toContain(response.status);
  const outcome = response.ok ? 'success' : 'retryable_failure';
  expect(await ledger.settleAttempt({ ...attempt, outcome })).toMatchObject({ ok: true });
}

describe('durable logical-turn history', () => {
  it('G1 preserves the dispatched identity and generation after takeover', async () => {
    const { attemptId } = await dispatch();
    expect((await read()).history).toMatchObject([{ attemptId, executionGeneration: 1, dispatchState: 'dispatched' }]);
  });
  it('G2 blocks ambiguous previous-generation dispatch', async () => {
    await dispatch();
    expect(await decide()).toMatchObject({ action: 'BLOCK_AMBIGUOUS', attemptOrdinal: 1 });
  });
  it('G3 refuses retry on a retryable response without verified settlement', async () => {
    await recordResponse('/unavailable');
    expect(await decide()).toMatchObject({ action: 'STOP_UNSAFE', reason: 'SETTLEMENT_UNVERIFIED' });
  });
  it('G4 stops after success in a previous generation', async () => {
    await recordResponse('/available');
    expect(await decide()).toMatchObject({ action: 'STOP_ALREADY_SUCCEEDED' });
  });
  it('G5 counts the physical attempts from both generations against the ceiling', async () => {
    await recordResponse('/unavailable');
    await recordResponse('/unavailable', 2, 2);
    expect(await decide(2)).toMatchObject({ action: 'STOP_EXHAUSTED' });
  });
  it('G6 computes the next candidate from the entire ordered turn', async () => {
    await ledger.beginAttempt(input(2, 2));
    await ledger.beginAttempt(input(1, 1));
    const result = await read();
    expect(result.history.map(row => [row.attemptOrdinal, row.executionGeneration])).toEqual([[1, 1], [2, 2]]);
    expect(nextOrdinalFromHistory(result.history)).toBe(3);
  });
  it('G7 refuses every mutation and reconciliation under the takeover generation', async () => {
    const { attemptId } = await dispatch();
    const before = await read();
    const target = { attemptId, scope: takeover() };
    for (const mutate of [
      () => ledger.markDispatched(target), () => ledger.markUncertainAttempt(target),
      () => ledger.settleAttempt({ ...target, outcome: 'cancelled' }),
      () => ledger.reconcileFromBudget!(target),
    ]) await expect(mutate()).rejects.toMatchObject({ code: 'GENERATION_MISMATCH' });
    expect(await read()).toEqual(before);
  });
  it('G8 isolates tenant, task, session and turn', async () => {
    await dispatch();
    const other = id();
    for (const patch of [{ organizationId: other }, { taskId: other },
      { sessionId: other, logicalTurnId: other + ':1' }]) {
      expect(await ledger.history({ ...scope, ...patch })).toEqual({ history: [], historyComplete: false });
    }
    expect((await ledger.history({ ...scope, logicalTurnId: scope.sessionId + ':2' })).history).toEqual([]);
  });
  it('G9 enforces ordinal uniqueness in MongoDB for racing generations', async () => {
    const races = await Promise.allSettled([ledger.beginAttempt(input()), ledger.beginAttempt(input(2))]);
    expect(races.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(races).toContainEqual({ status: 'rejected', reason: expect.objectContaining({ code: 'ORDINAL_CONFLICT' }) });
    const [winner] = (await read()).history;
    const other = input(winner!.executionGeneration === 1 ? 2 : 1);
    await expect(ProviderAttemptModel.create({ ...other, attemptId: deriveAttemptId(other) }))
      .rejects.toMatchObject({ code: 11000, keyPattern: {
        organizationId: 1, taskId: 1, sessionId: 1, logicalTurnId: 1, attemptOrdinal: 1,
      } });
  });
  it('G10 returns all 50 entries or a typed overflow at 51', async () => {
    const rows = Array.from({ length: 50 }, (_, i) => input(i % 2 + 1, i + 1));
    await ProviderAttemptModel.insertMany(rows.map(row => ({ ...row, attemptId: deriveAttemptId(row) })));
    expect((await read()).history).toHaveLength(50);
    await ledger.beginAttempt(input(2, 51));
    await expect(decide()).rejects.toMatchObject({ code: 'HISTORY_OVERFLOW' });
  });
  it('R1 preserves settled evidence even across migration of a legacy TTL index', async () => {
    await recordResponse('/available');
    await ProviderAttemptModel.collection.createIndex({ expiresAt: 1 }, {
      expireAfterSeconds: 0, partialFilterExpression: { expiresAt: { $exists: true } },
    });
    await expect(read()).rejects.toMatchObject({ code: 'INDEX_NOT_READY' });
    await prepareAttemptIndexes();
    await ProviderAttemptModel.updateOne({ taskId: scope.taskId }, { $set: { expiresAt: new Date(0) } });
    expect((await ProviderAttemptModel.listIndexes()).some(i => i.expireAfterSeconds !== undefined)).toBe(false);
    expect(await decide()).toMatchObject({ action: 'STOP_ALREADY_SUCCEEDED' });
  });
  it('R2 intent, dispatched and uncertain evidence has no expiration', async () => {
    await ledger.beginAttempt(input(1, 1));
    await dispatch(1, 2);
    const attempt = await dispatch(2, 3);
    await ledger.markUncertainAttempt(attempt);
    const rows = await ProviderAttemptModel.find({ taskId: scope.taskId }).sort({ attemptOrdinal: 1 }).lean();
    expect(rows.map(row => row.dispatchState)).toEqual(['intent', 'dispatched', 'uncertain']);
    expect(rows.every(row => row.expiresAt === undefined)).toBe(true);
  });
  it('R3 requires coverage even for an empty history or a plausible surviving prefix', async () => {
    expect(await decide()).toMatchObject({ action: 'START_FIRST' });
    const legacy = await AgentSessionModel.create({ organizationId: scope.organizationId, taskId: id(), employeeId: id() });
    scope = { ...scope, taskId: String(legacy.taskId), sessionId: String(legacy._id), logicalTurnId: String(legacy._id) + ':1' };
    await AgentSessionModel.updateOne({ _id: legacy._id }, { $set: { attemptHistoryFromStart: true } });
    expect(await decide()).toMatchObject({ action: 'STOP_INCONSISTENT', reason: 'HISTORY_UNVERIFIED' });
    await recordResponse('/unavailable');
    expect(await decide()).toMatchObject({ action: 'STOP_INCONSISTENT', reason: 'HISTORY_UNVERIFIED' });
    await dispatch(2, 2);
    expect(await decide()).toMatchObject({ action: 'BLOCK_AMBIGUOUS', attemptOrdinal: 2 });
    const query = vi.spyOn(ProviderAttemptModel, 'find').mockImplementationOnce(() => { throw Error('storage down'); });
    try { await expect(decide()).rejects.toMatchObject({ code: 'STORAGE_ERROR' }); }
    finally { query.mockRestore(); }
  });
  it('M1 detects existing cross-generation collisions without changing either identity', async () => {
    await ProviderAttemptModel.collection.dropIndex('unique_turn_ordinal');
    const rows = [input(1), input(2)].map(row => ({ ...row, attemptId: deriveAttemptId(row) }));
    await ProviderAttemptModel.insertMany(rows);
    try {
      await expect(prepareAttemptIndexes()).rejects.toMatchObject({ code: 'ORDINAL_CONFLICT' });
      await expect(ledger.beginAttempt(input(2, 2))).rejects.toMatchObject({ code: 'INDEX_NOT_READY' });
      expect((await ProviderAttemptModel.find({}).sort({ executionGeneration: 1 }).lean()).map(r => r.attemptId))
        .toEqual(rows.map(r => r.attemptId));
    } finally {
      await ProviderAttemptModel.deleteMany({ taskId: scope.taskId });
      await prepareAttemptIndexes();
    }
  });
});
