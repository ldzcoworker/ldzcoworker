// =============================================================================
// INTEGRATION — P29-4.1 versioned agent profiles (real MongoDB)
// =============================================================================

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { connectTestDb, disconnectTestDb, clearTestDb, createActor } from '../test-utils/db.js';
import {
  EmployeeModel,
  EmployeeVersionModel,
  LLMProviderConfigModel,
  encryptApiKey,
} from '@ai-coworker/database';
import {
  createEmployee,
  rollbackAgentVersion,
  updateEmployee,
  listEmployeeVersionsService,
  getEmployeeVersionService,
} from '../services/employee.service.js';
import { resolveAgentProfile } from '@ai-coworker/shared';

type Actor = Awaited<ReturnType<typeof createActor>>;

async function seedProvider(actor: Actor): Promise<void> {
  await LLMProviderConfigModel.create({
    organizationId: actor.organizationId,
    providerType: 'deepseek',
    displayName: 'Test provider',
    apiKeyEncrypted: encryptApiKey('sk-agent-test'),
    createdBy: actor.userId,
    isActive: true,
  });
}

const baseTheInput = (actor: Actor) => ({
  name: 'Research Agent',
  systemPrompt: 'You research things.',
  providerType: 'deepseek' as const,
  modelName: 'deepseek-chat',
  temperature: 0.3,
  maxTokens: 2048,
  allowedTools: ['web.search'],
  memoryScopes: ['employee' as const],
  maxSteps: 12,
  timeoutSeconds: 900,
  maxCostUsd: 2,
  status: 'draft' as const,
  createdBy: actor.userId,
});

describe('INTEGRATION: P29-4.1 agent profile versions', () => {
  beforeAll(async () => {
    await connectTestDb();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
    await EmployeeVersionModel.deleteMany({});
  });

  it('records version 1 on create with the resolved profile', async () => {
    const actor = await createActor({ email: 'agent-v1@test' });
    await seedProvider(actor);
    const employee = await createEmployee(actor.organizationId, actor.userId, {
      ...baseTheInput(actor),
      agentType: 'researcher',
      capabilities: ['research', 'data_processing'],
    });

    const versions = await EmployeeVersionModel.find({
      organizationId: actor.organizationId,
      employeeId: employee.id,
    }).lean();
    expect(versions).toHaveLength(1);
    expect(versions[0]?.version).toBe(1);
    const snapshot = versions[0]?.snapshot as Record<string, Record<string, unknown>>;
    // Legacy flat fields are the fallback; the resolved profile is self-contained.
    expect(snapshot.resolved?.budgets).toMatchObject({ maxCostUsd: 2, maxSteps: 12, maxDurationSeconds: 900 });
    expect(snapshot.resolved?.defaultModel).toMatchObject({ modelName: 'deepseek-chat' });
    expect(snapshot.resolved?.toolPolicy).toMatchObject({ allowedTools: ['web.search'] });
    expect(snapshot.agentType).toBe('researcher');
  });

  it('bumps the version and appends a snapshot on update (history is immutable)', async () => {
    const actor = await createActor({ email: 'agent-v2@test' });
    await seedProvider(actor);
    const employee = await createEmployee(actor.organizationId, actor.userId, baseTheInput(actor));

    const updated = await updateEmployee(employee.id, actor.organizationId, actor.userId, {
      maxCostUsd: 5,
      budgets: { maxSteps: 30, maxDurationSeconds: 1800 },
      capabilities: ['research'],
      role: 'specialist',
    } satisfies Parameters<typeof updateEmployee>[3]);

    expect(updated.version).toBe(2);
    expect(updated.maxCostUsd).toBe(5);

    const versions = await listEmployeeVersionsService(
      employee.id,
      actor.organizationId,
      actor.userId
    );
    expect(versions.map((entry) => entry.version)).toEqual([2, 1]);
    const v2 = (versions[0]?.snapshot ?? {}) as Record<string, Record<string, unknown>>;
    // Structured budget wins over the flat field; unset keys keep the flat value.
    expect(v2.resolved?.budgets).toMatchObject({ maxSteps: 30, maxDurationSeconds: 1800, maxCostUsd: 5 });
    // v1 stays exactly as recorded.
    const v1 = (versions[1]?.snapshot ?? {}) as Record<string, Record<string, unknown>>;
    expect(v1.resolved?.budgets).toMatchObject({ maxCostUsd: 2, maxSteps: 12 });
  });

  it('serves one historical version and refuses a foreign tenant', async () => {
    const owner = await createActor({ email: 'agent-own@test' });
    const other = await createActor({ email: 'agent-other@test' });
    await seedProvider(owner);
    const employee = await createEmployee(owner.organizationId, owner.userId, baseTheInput(owner));
    await updateEmployee(employee.id, owner.organizationId, owner.userId, { maxCostUsd: 3 });

    const v1 = await getEmployeeVersionService(employee.id, owner.organizationId, owner.userId, 1);
    expect(v1.version).toBe(1);

    await expect(
      listEmployeeVersionsService(employee.id, other.organizationId, other.userId)
    ).rejects.toMatchObject({ code: expect.any(String) });
    await expect(
      getEmployeeVersionService(employee.id, other.organizationId, other.userId, 1)
    ).rejects.toBeTruthy();
  });

  it('rejects an invalid policy before it can be stored', async () => {
    const actor = await createActor({ email: 'agent-invalid@test' });
    await seedProvider(actor);
    await expect(
      createEmployee(actor.organizationId, actor.userId, {
        ...baseTheInput(actor),
        agentType: 'not-a-type',
      } as never)
    ).rejects.toBeTruthy();
    expect(await EmployeeModel.countDocuments({ organizationId: actor.organizationId })).toBe(0);
  });

  it('resolves legacy documents without structured fields deterministically', () => {
    const resolved = resolveAgentProfile({
      providerType: 'qwen',
      modelName: 'qwen-max',
      temperature: 0.1,
      maxTokens: 1024,
      maxSteps: 7,
      timeoutSeconds: 120,
      maxCostUsd: 0.5,
      allowedTools: ['a', 'b'],
    });
    expect(resolved.agentType).toBe('assistant');
    expect(resolved.role).toBe('worker');
    expect(resolved.budgets).toEqual({
      maxCostUsd: 0.5,
      maxTokens: 1024,
      maxSteps: 7,
      maxDurationSeconds: 120,
    });
    expect(resolved.toolPolicy.allowedTools).toEqual(['a', 'b']);
    expect(resolved.defaultModel.providerType).toBe('qwen');
    expect(resolved.delegationPolicy).toMatchObject({ enabled: false, maxDepth: 0, maxChildren: 0 });
  });

  it('keeps snapshots idempotent under a repeated update', async () => {
    const actor = await createActor({ email: 'agent-idem@test' });
    await seedProvider(actor);
    const employee = await createEmployee(actor.organizationId, actor.userId, baseTheInput(actor));
    await updateEmployee(employee.id, actor.organizationId, actor.userId, { maxCostUsd: 4 });
    const before = await EmployeeVersionModel.countDocuments({ employeeId: employee.id });
    // Re-saving the same version (e.g. retried snapshot write) must not duplicate.
    const doc = await EmployeeModel.findById(employee.id).lean();
    const { snapshotEmployeeVersion } = await import('@ai-coworker/database');
    await snapshotEmployeeVersion({ employee: doc as never, changeType: 'update', createdBy: actor.userId });
    expect(await EmployeeVersionModel.countDocuments({ employeeId: employee.id })).toBe(before);
    expect(await EmployeeVersionModel.countDocuments({ employeeId: employee.id })).toBe(2);
  });
  it('rejects a stale expectedVersion with a machine-readable conflict', async () => {
    const actor = await createActor({ email: 'agent-conflict@test' });
    await seedProvider(actor);
    const employee = await createEmployee(actor.organizationId, actor.userId, baseTheInput(actor));
    await updateEmployee(employee.id, actor.organizationId, actor.userId, { maxCostUsd: 3 });

    await expect(
      updateEmployee(employee.id, actor.organizationId, actor.userId, {
        maxCostUsd: 9,
        expectedVersion: 1,
      } as never)
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // The stale write changed nothing.
    const current = await EmployeeModel.findById(employee.id).lean();
    expect(current?.version).toBe(2);
    expect(current?.maxCostUsd).toBe(3);
  });

  it('lets exactly one of two concurrent updates win', async () => {
    const actor = await createActor({ email: 'agent-race@test' });
    await seedProvider(actor);
    const employee = await createEmployee(actor.organizationId, actor.userId, baseTheInput(actor));

    const results = await Promise.allSettled([
      updateEmployee(employee.id, actor.organizationId, actor.userId, {
        maxCostUsd: 4,
        expectedVersion: 1,
      } as never),
      updateEmployee(employee.id, actor.organizationId, actor.userId, {
        maxCostUsd: 5,
        expectedVersion: 1,
      } as never),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect((rejected as PromiseRejectedResult).reason).toMatchObject({ code: 'CONFLICT' });

    const current = await EmployeeModel.findById(employee.id).lean();
    expect(current?.version).toBe(2);
    expect([4, 5]).toContain(current?.maxCostUsd);
    // Exactly one snapshot per version, none lost.
    const versions = await EmployeeVersionModel.find({ employeeId: employee.id }).lean();
    expect(versions.map((v) => v.version).sort()).toEqual([1, 2]);
  });
  it('versions the provider fallback policy and rejects invalid chains', async () => {
    const actor = await createActor({ email: 'agent-fallback@test' });
    await seedProvider(actor);
    const created = await createEmployee(actor.organizationId, actor.userId, {
      ...baseTheInput(actor),
      providerFallback: {
        enabled: true,
        candidates: [{ providerType: 'qwen', modelId: 'qwen-max' }],
      },
    } as never);

    // v2 canonical snapshot carries the policy, disabled by default is not inferred.
    const v1 = await EmployeeVersionModel.findOne({ employeeId: created.id, version: 1 }).lean();
    expect((v1?.snapshot as Record<string, unknown>).providerFallback).toEqual({
      enabled: true,
      candidates: [{ providerType: 'qwen', modelId: 'qwen-max' }],
    });
    expect(v1?.fingerprintSchemaVersion).toBe(2);

    // A candidate identical to the primary target is rejected.
    await expect(
      updateEmployee(created.id, actor.organizationId, actor.userId, {
        providerFallback: {
          enabled: true,
          candidates: [{ providerType: 'deepseek', modelId: 'deepseek-chat' }],
        },
      } as never)
    ).rejects.toBeTruthy();

    // Four candidates are rejected by the shared schema before storage.
    await expect(
      updateEmployee(created.id, actor.organizationId, actor.userId, {
        providerFallback: {
          enabled: true,
          candidates: [
            { providerType: 'qwen', modelId: 'qwen-max' },
            { providerType: 'qwen', modelId: 'qwen-plus' },
            { providerType: 'openai', modelId: 'gpt-4o-mini' },
            { providerType: 'openai', modelId: 'gpt-4o' },
          ],
        },
      } as never)
    ).rejects.toBeTruthy();

    // A valid changed chain creates a new revision.
    const updated = await updateEmployee(created.id, actor.organizationId, actor.userId, {
      providerFallback: { enabled: true, candidates: [{ providerType: 'openai', modelId: 'gpt-4o-mini' }] },
    } as never);
    expect(updated.version).toBe(2);
    const v2 = await EmployeeVersionModel.findOne({ employeeId: created.id, version: 2 }).lean();
    expect((v2?.snapshot as Record<string, unknown>).providerFallback).toEqual({
      enabled: true,
      candidates: [{ providerType: 'openai', modelId: 'gpt-4o-mini' }],
    });
  });

  it('rollback restores the historical fallback policy and a v1 source disables it', async () => {
    const actor = await createActor({ email: 'agent-fb-rollback@test' });
    await seedProvider(actor);
    const created = await createEmployee(actor.organizationId, actor.userId, baseTheInput(actor));
    await updateEmployee(created.id, actor.organizationId, actor.userId, {
      providerFallback: { enabled: true, candidates: [{ providerType: 'qwen', modelId: 'qwen-max' }] },
    } as never);
    await updateEmployee(created.id, actor.organizationId, actor.userId, {
      providerFallback: { enabled: true, candidates: [{ providerType: 'openai', modelId: 'gpt-4o-mini' }] },
    } as never);

    // Rollback to v2 restores its historical chain.
    const toV2 = await rollbackAgentVersion(created.id, actor.organizationId, actor.userId, 2, {
      expectedVersion: 3,
    });
    expect(toV2.version).toBe(4);
    const v4 = await EmployeeVersionModel.findOne({ employeeId: created.id, version: 4 }).lean();
    expect((v4?.snapshot as Record<string, unknown>).providerFallback).toEqual({
      enabled: true,
      candidates: [{ providerType: 'qwen', modelId: 'qwen-max' }],
    });

    // Rollback to v1 (a revision without a policy) disables fallback explicitly.
    const toV1 = await rollbackAgentVersion(created.id, actor.organizationId, actor.userId, 1, {
      expectedVersion: 4,
    });
    expect(toV1.version).toBe(5);
    const v5 = await EmployeeVersionModel.findOne({ employeeId: created.id, version: 5 }).lean();
    expect((v5?.snapshot as Record<string, unknown>).providerFallback).toEqual({
      enabled: false,
      candidates: [],
    });
  });
});