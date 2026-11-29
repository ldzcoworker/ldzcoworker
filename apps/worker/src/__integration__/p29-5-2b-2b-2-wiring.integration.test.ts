import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { AgentSessionModel, ExecutionBudgetModel, ProviderAttemptModel, RuntimeCheckpointModel, TaskModel, ToolExecutionReceiptModel,
  SETTLEMENT_RECEIPT_LIMIT, prepareAttemptIndexes } from '@ai-coworker/database';
import { createWorkerRuntime, getWorkerRegistry } from '../runtime/host.js';
import { createAttemptLedgerPort, createProviderLedgerProtocol } from '../runtime/attempt-ledger.js';
import { acquireBudgetLease, advanceBudgetGeneration, ensureBudget, releaseBudgetLease } from '../runtime/execution-budget.js';
import { budgetPort } from '../runtime/budget-port.js';
import { closePublisher } from '../runtime/publisher.js';
import { ledgerProviderFixture } from './fixtures/ledger-provider.js';

const dbName = 'ledger_' + new mongoose.Types.ObjectId().toString() + '_integration';
const connect = () => mongoose.connect(process.env.MONGODB_URI!, { dbName });
let provider: Awaited<ReturnType<typeof ledgerProviderFixture>>;
let task: Awaited<ReturnType<typeof provider.task>>;
let protocol: ReturnType<typeof createProviderLedgerProtocol>;
const execute = (signal?: AbortSignal) => createWorkerRuntime(protocol).executeTask({ ...task, ...(signal ? { signal } : {}) });
const scope = () => ({ taskId: task.taskId, organizationId: task.organizationId });
const requeue = () => TaskModel.updateOne({ _id: task.taskId, organizationId: task.organizationId }, { $set: { status: 'queued' } });
async function evidence(http: number, states: string[], charges: number) {
  const budget = await ExecutionBudgetModel.findOne(scope()).lean();
  const attempts = await ProviderAttemptModel.find(scope()).sort({ attemptOrdinal: 1 }).lean();
  expect(provider.count()).toBe(http);
  expect(attempts.map(a => a.dispatchState)).toEqual(states);
  expect(budget?.consumed.providerCalls ?? 0).toBe(charges);
  return { budget, attempts };
}
function afterIntent(action: () => Promise<unknown> | void) {
  const begin = protocol.ledger.beginAttempt.bind(protocol.ledger);
  vi.spyOn(protocol.ledger, 'beginAttempt').mockImplementationOnce(async input => {
    const result = await begin(input); await action(); return result;
  });
}
beforeAll(async () => {
  await connect();
  expect(mongoose.connection.name).toBe(dbName);
  await prepareAttemptIndexes();
  getWorkerRegistry();
  provider = await ledgerProviderFixture();
});
beforeEach(async () => { provider.reset(); task = await provider.task(); protocol = createProviderLedgerProtocol(); });
afterEach(() => { vi.restoreAllMocks(); });
afterAll(async () => {
  if (provider) await provider.close();
  await closePublisher();
  if (mongoose.connection.name === dbName) await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

describe('pinned single-provider execution', () => {
  it('L1 refuses a depleted budget before intent', async () => {
    await ensureBudget({ ...scope(), limits: { providerCalls: 0 } });
    expect((await execute()).status).toBe('limit_reached');
    await evidence(0, [], 0);
  });
  it('L2 retains the lease on lost intent write acknowledgement', async () => {
    afterIntent(() => { throw new Error('write acknowledgement lost'); });
    expect((await execute()).status).toBe('failed');
    const { budget, attempts } = await evidence(0, ['intent'], 0);
    expect(budget?.activeLease?.leaseId).toBe(attempts[0]?.budgetReservationId);
  });
  it('L3 stops the stale owner after a generation transfer', async () => {
    afterIntent(async () => {
      await TaskModel.updateOne({ _id: task.taskId }, { $inc: { executionGeneration: 1 }, $set: { executionOwner: 'successor' } });
      await advanceBudgetGeneration({ ...scope(), executionGeneration: 2 });
    });
    expect((await execute()).error).toContain('FENCE_LOST');
    const { budget, attempts } = await evidence(0, ['intent'], 0);
    expect(budget?.executionGeneration).toBe(2);
    expect(budget?.activeLease?.leaseId).toBe(attempts[0]?.budgetReservationId);
  });
  it('L2 a confirmed pre-insert index read failure releases an unused lease', async () => {
    const begin = protocol.ledger.beginAttempt.bind(protocol.ledger);
    vi.spyOn(protocol.ledger, 'beginAttempt').mockImplementationOnce(input => {
      vi.spyOn(ProviderAttemptModel, 'listIndexes').mockRejectedValueOnce(Error('indexes unavailable'));
      return begin(input);
    });
    await execute();
    const { budget } = await evidence(0, [], 0);
    expect(budget?.activeLease).toBeNull();
    expect(budget?.settlementReceipts?.[0]?.disposition).toBe('released_unused');
  });
  it('L4 never sends after losing dispatch CAS acknowledgement', async () => {
    const mark = protocol.ledger.markDispatched.bind(protocol.ledger);
    vi.spyOn(protocol.ledger, 'markDispatched').mockImplementationOnce(async input => {
      expect((await mark(input)).ok).toBe(true); throw Error('lost dispatch acknowledgement');
    });
    await execute();
    const { budget } = await evidence(0, ['dispatched'], 0);
    expect(budget?.activeLease).toBeTruthy();
  });
  it('L5 retries one metered rate limit with the next ordinal and a distinct exact lease', async () => {
    provider.responses.push('metered429');
    const result = await execute();
    expect(result.status, result.error).toBe('completed');
    const { budget, attempts } = await evidence(2, ['settled', 'settled'], 2);
    expect(attempts.map(a => [a.attemptOrdinal, a.outcome])).toEqual([[1, 'retryable_failure'], [2, 'success']]);
    const ids = attempts.map(a => a.budgetReservationId);
    expect(new Set(ids).size).toBe(2);
    expect(budget?.settlementReceipts?.map(r => [r.leaseId, r.disposition])).toEqual(ids.map(id => [id, 'actual']));
    expect(budget?.consumed.totalTokens).toBe(10);
  });
  it('L4 contradictory CAS acknowledgement cannot authorize HTTP', async () => {
    const mark = protocol.ledger.markDispatched.bind(protocol.ledger);
    vi.spyOn(protocol.ledger, 'markDispatched').mockImplementationOnce(async input => {
      const transition = await mark(input);
      expect(transition).toMatchObject({ ok: true, state: 'dispatched', reason: 'OK' });
      return { ...transition, reason: 'STORAGE_ERROR' };
    });
    expect((await execute()).error).toContain('LEDGER_DISPATCH_UNRESOLVED');
    await evidence(0, ['dispatched'], 0);
  });
  it('L6 stops after a rejected authoritative settlement', async () => {
    vi.spyOn(budgetPort, 'settle').mockResolvedValueOnce({ ok: false, code: 'BUDGET_LEASE_LOST' });
    await execute();
    const { budget } = await evidence(1, ['dispatched'], 0);
    expect(budget?.activeLease).toBeTruthy();
    expect(budget?.settlementReceipts ?? []).toHaveLength(0);
  });
  it('L7 retains authoritative accounting when provenance finalization fails', async () => {
    vi.spyOn(protocol.ledger, 'settleAttempt').mockRejectedValueOnce(Error('unacknowledged'));
    await execute();
    const { budget, attempts } = await evidence(1, ['dispatched'], 1);
    expect(budget?.settlementReceipts?.[0]?.leaseId).toBe(attempts[0]?.budgetReservationId);
  });
  it('L8 fails closed when the ledger driver loses its Mongo connection', async () => {
    const history = protocol.ledger.history.bind(protocol.ledger);
    vi.spyOn(protocol.ledger, 'history').mockImplementationOnce(async input => {
      // Close the real driver topology; reconnect after the real ledger operation rejects.
      const client = mongoose.connection.getClient();
      await client.close();
      try { return await history(input); }
      finally { await mongoose.disconnect(); await connect(); }
    });
    expect((await execute()).status).toBe('failed');
    await evidence(0, [], 0);
  });
  it('S1 blocks a previous-generation unresolved attempt', async () => {
    vi.spyOn(protocol.ledger, 'settleAttempt').mockRejectedValueOnce(Error('lost'));
    await execute(); await requeue(); expect((await execute()).error).toContain('UNRESOLVED_DISPATCHED');
    expect((await TaskModel.findById(task.taskId).lean())?.executionGeneration).toBe(2);
    await evidence(1, ['dispatched'], 1);
  });
  it('S2 enforces one three-attempt ceiling across a restart', async () => {
    provider.responses.push('metered429', 'metered429', 'metered429');
    const history = protocol.ledger.history.bind(protocol.ledger);
    vi.spyOn(protocol.ledger, 'history').mockImplementationOnce(history).mockRejectedValueOnce(Error('stopped'));
    await execute(); await evidence(1, ['settled'], 1);
    await requeue(); await execute();
    const { attempts } = await evidence(3, ['settled', 'settled', 'settled'], 3);
    expect(attempts.map(a => [a.executionGeneration, a.attemptOrdinal])).toEqual([[1, 1], [2, 2], [2, 3]]);
  });
  it('S3 duplicate intent cannot authorize a send', async () => {
    const begin = protocol.ledger.beginAttempt.bind(protocol.ledger);
    vi.spyOn(protocol.ledger, 'beginAttempt').mockImplementationOnce(async input => {
      await begin(input); return begin(input);
    });
    await execute(); await evidence(0, ['intent'], 0);
  });
  it('adopts a committed tool turn and resumes at the next checkpoint-based logical turn', async () => {
    provider.responses.push('tool');
    const history = protocol.ledger.history.bind(protocol.ledger);
    vi.spyOn(protocol.ledger, 'history').mockImplementationOnce(history).mockRejectedValueOnce(Error('stopped at turn two'));
    await execute();
    expect(await RuntimeCheckpointModel.findOne(scope()).lean()).toMatchObject({ lastCommittedStep: 1, status: 'in_progress' });
    await requeue();
    const result = await execute();
    expect(result.status, result.error).toBe('completed');
    const { attempts } = await evidence(2, ['settled', 'settled'], 2);
    expect(attempts.map(a => [a.logicalTurnId, a.attemptOrdinal, a.executionGeneration]).sort()).toEqual([
      [task.sessionId + ':1', 1, 1], [task.sessionId + ':2', 1, 2],
    ]);
  });
  it('S4 overlapping owners that both see an empty ordinal sequence send once', async () => {
    const history = protocol.ledger.history.bind(protocol.ledger);
    let entered!: () => void, proceed!: () => void;
    const atHistory = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { proceed = resolve; });
    vi.spyOn(protocol.ledger, 'history').mockImplementationOnce(async input => {
      const rows = await history(input); entered(); await gate; return rows;
    });
    const old = execute();
    try {
      await atHistory;
      await AgentSessionModel.updateOne({ _id: task.sessionId }, { $set: { status: 'failed' } });
      await requeue();
      expect((await execute()).status).toBe('completed');
    } finally { proceed(); await old; }
    const { attempts } = await evidence(1, ['settled'], 1);
    expect(attempts[0]?.attemptOrdinal).toBe(1);
    expect(attempts[0]?.executionGeneration).toBe(2);
  });
  it('S5 cancellation before dispatch releases a provably unused lease', async () => {
    const controller = new AbortController();
    afterIntent(() => controller.abort());
    await execute(controller.signal);
    const { budget } = await evidence(0, ['intent'], 0);
    expect(budget?.settlementReceipts?.[0]?.disposition).toBe('released_unused');
  });
  it('S6 deadline expiring after reservation prevents the send', async () => {
    afterIntent(() => { const future = Date.now() + 180_000; vi.spyOn(Date, 'now').mockReturnValue(future); });
    await execute();
    const { budget } = await evidence(0, ['intent'], 0);
    expect(budget?.activeLease).toBeNull();
  });
  it('S7 committed success with a lost final acknowledgement and no checkpoint never replays', async () => {
    const settle = protocol.ledger.settleAttempt.bind(protocol.ledger);
    vi.spyOn(protocol.ledger, 'settleAttempt').mockImplementationOnce(async input => { await settle(input); throw Error('lost'); });
    await execute();
    expect(await RuntimeCheckpointModel.countDocuments(scope())).toBe(0);
    await requeue(); expect((await execute()).error).toContain('CHECKPOINT_AUTHORITY_REQUIRED');
    const { attempts } = await evidence(1, ['settled'], 1);
    expect(attempts[0]?.outcome).toBe('success');
  });
  it('S8 conservative accounting blocks retry within and across processes', async () => {
    provider.responses.push('unknown429');
    await execute(); await requeue(); await execute();
    const { budget } = await evidence(1, ['settled'], 1);
    expect(budget?.settlementReceipts?.[0]?.disposition).toBe('conservative');
  });
  it('S8 rejects inconsistent usage on a confirmed HTTP 429', async () => {
    provider.responses.push('invalid429');
    expect((await execute()).error).toContain('LEDGER_ACTUAL_USAGE_REQUIRED');
    const { budget } = await evidence(1, ['settled'], 1);
    expect(budget?.settlementReceipts?.[0]?.disposition).toBe('conservative');
  });
  it('S8 an ambiguous HTTP 503 leaves the outcome uncertain', async () => {
    provider.responses.push('unavailable');
    expect((await execute()).error).toContain('PROVIDER_OUTCOME_UNKNOWN');
    const { budget } = await evidence(1, ['uncertain'], 1);
    expect(budget?.settlementReceipts?.[0]?.disposition).toBe('conservative');
  });
  it('S8 a released-unused receipt cannot support a retryable provenance row', async () => {
    const controller = new AbortController(); afterIntent(() => controller.abort());
    await execute(controller.signal);
    const attempt = await ProviderAttemptModel.findOne(scope()).orFail();
    const target = { attemptId: attempt.attemptId, scope: { ...task, executionGeneration: 1, logicalTurnId: task.sessionId + ':1' } };
    await expect(protocol.ledger.markDispatched(target)).rejects.toMatchObject({ code: 'GENERATION_MISMATCH' });
    // Seed the contradictory provenance through the storage adapter. The runtime has already lost ownership.
    const fixtureLedger = createAttemptLedgerPort();
    expect((await fixtureLedger.markDispatched(target)).ok).toBe(true);
    expect((await fixtureLedger.settleAttempt({ ...target, outcome: 'retryable_failure' })).ok).toBe(true);
    await requeue(); await execute(); await evidence(0, ['settled'], 0);
  });
  it('S9 full receipt retention prevents the first send', async () => {
    await ensureBudget({ ...scope(), limits: {} });
    for (let i = 0; i < SETTLEMENT_RECEIPT_LIMIT; i++) {
      const lease = { ...task, executionGeneration: 1, leaseId: 'prior-' + i };
      expect((await acquireBudgetLease({ ...lease, estimated: {} })).ok).toBe(true);
      expect(await releaseBudgetLease(lease)).toBe(true);
    }
    await execute();
    const { budget } = await evidence(0, [], 0);
    expect(budget?.settlementReceipts).toHaveLength(SETTLEMENT_RECEIPT_LIMIT);
  }, 120_000);
  it('S10 missing ledger capability refuses a pinned task', async () => {
    expect((await createWorkerRuntime().executeTask(task)).error).toContain('PINNED_LEDGER_PROTOCOL_UNAVAILABLE');
    await evidence(0, [], 0);
  });
  it('S11 default worker executes an unmarked task through the existing path', async () => {
    task = await provider.task(false);
    const result = await createWorkerRuntime().executeTask(task);
    expect(result.status, result.error).toBe('completed'); await evidence(1, [], 1);
  });
  it('S12 restarting with the default worker cannot downgrade a pinned execution', async () => {
    afterIntent(() => { throw Error('interrupted'); });
    await execute(); await requeue();
    expect((await createWorkerRuntime().executeTask(task)).error).toContain('PINNED_LEDGER_PROTOCOL_UNAVAILABLE');
    await evidence(0, ['intent'], 0);
  });
  it('S13 foreign-tenant accounting cannot satisfy a retry', async () => {
    provider.responses.push('metered429');
    const history = protocol.ledger.history.bind(protocol.ledger);
    vi.spyOn(protocol.ledger, 'history').mockImplementationOnce(history).mockRejectedValueOnce(Error('restart'));
    await execute();
    // Place the real receipt only on a different tenant's budget in this negative fixture.
    const original = await ExecutionBudgetModel.findOne(scope()).lean().orFail();
    const foreign = { taskId: new mongoose.Types.ObjectId().toString(), organizationId: new mongoose.Types.ObjectId().toString() };
    await ensureBudget({ ...foreign, limits: {} });
    await ExecutionBudgetModel.updateOne(foreign, { $set: { settlementReceipts: original.settlementReceipts } });
    await ExecutionBudgetModel.updateOne(scope(), { $unset: { settlementReceipts: 1 } });
    await requeue(); await execute();
    await evidence(1, ['settled'], 1);
    expect((await ExecutionBudgetModel.findOne(foreign).lean())?.settlementReceipts).toHaveLength(1);
  });
  it('S14 permanent provider rejection terminates after one HTTP request', async () => {
    provider.responses.push('forbidden');
    await execute(); const { attempts } = await evidence(1, ['settled'], 1);
    expect(attempts[0]?.outcome).toBe('permanent_failure');
  });
  it.each(['running', 'interrupted', 'completed'])('S15 %s tool evidence stops a physical retry', async status => {
    provider.responses.push('metered429');
    const finish = protocol.ledger.settleAttempt.bind(protocol.ledger);
    vi.spyOn(protocol.ledger, 'settleAttempt').mockImplementationOnce(async input => {
      const result = await finish(input);
      await ToolExecutionReceiptModel.create({ ...task, employeeId: new mongoose.Types.ObjectId(), toolName: 'write',
        toolVersion: '1', argumentsHash: 'hash', idempotencyKey: task.taskId, status, uncertain: status === 'interrupted' });
      return result;
    });
    await execute(); await evidence(1, ['settled'], 1);
  });
});
