// =============================================================================
// INTEGRATION — P29-4.2 Gate A: version authority + execution hard gate
// =============================================================================
// Real MongoDB. Exercises the production employee port (the exact code the
// runtime calls before any dispatch) and the snapshot protocol primitives.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import mongoose from 'mongoose';
import {
  OrganizationModel,
  UserModel,
  EmployeeModel,
  EmployeeVersionModel,
  ensureEmployeeVersionSnapshot,
  loadActiveAgentVersion,
  repairAgentVersionGap,
  fingerprintAgentConfig,
  snapshotEmployeeVersion,
} from '@ai-coworker/database';
import { employeePort, setWorkerIdentity } from '../../src/runtime/ports.js';

const DB_NAME = process.env.MONGODB_DB_NAME ?? 'ai_coworker_worker_integration';

let orgId = '';
let userId = '';
let employeeId = '';

async function makeEmployee(overrides: Record<string, unknown> = {}): Promise<string> {
  const employee = await EmployeeModel.create({
    organizationId: orgId,
    createdBy: userId,
    name: 'Authority Agent',
    systemPrompt: 'Think.',
    providerType: 'deepseek',
    modelName: 'deepseek-chat',
    temperature: 0.2,
    maxTokens: 512,
    allowedTools: [],
    memoryScopes: ['employee'],
    maxSteps: 5,
    timeoutSeconds: 60,
    maxCostUsd: 1,
    status: 'active',
    version: 1,
    ...overrides,
  });
  return employee._id.toString();
}

/** Advance the employee exactly like the service CAS does (config + fingerprint together). */
async function casAdvance(id: string, patch: Record<string, unknown>): Promise<number> {
  const current = await EmployeeModel.findOne({ _id: id, organizationId: orgId }).lean();
  if (!current) throw new Error('missing employee');
  const merged = { ...(current as Record<string, unknown>), ...patch };
  const updated = await EmployeeModel.findOneAndUpdate(
    { _id: id, organizationId: orgId, version: current.version },
    {
      $set: { ...patch, configFingerprint: fingerprintAgentConfig(merged) },
      $inc: { version: 1 },
    },
    { new: true }
  ).lean();
  if (!updated) throw new Error('CAS lost');
  return updated.version;
}

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017', {
    dbName: DB_NAME,
  });
  await Promise.all([
    EmployeeModel.syncIndexes(),
    EmployeeVersionModel.syncIndexes(),
    OrganizationModel.syncIndexes(),
  ]);
  setWorkerIdentity('authority-worker');
});

afterAll(async () => {
  await mongoose.disconnect();
});

beforeEach(async () => {
  await Promise.all([
    EmployeeVersionModel.deleteMany({}),
    EmployeeModel.deleteMany({}),
    OrganizationModel.deleteMany({}),
    UserModel.deleteMany({}),
  ]);
  const user = await UserModel.create({
    email: `auth-${Date.now()}-${Math.random().toString(16).slice(2)}@test.local`,
    name: 'A',
    passwordHash: 'x'.repeat(60),
  });
  const org = await OrganizationModel.create({
    name: `Org ${Date.now()}`,
    slug: `org-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    ownerId: user._id,
  });
  userId = user._id.toString();
  orgId = org._id.toString();
  employeeId = await makeEmployee();
});

describe('INTEGRATION: P29-4.2 Gate A — version authority', () => {
  it('bootstraps a legacy employee from its current revision (honest provenance)', async () => {
    const result = await ensureEmployeeVersionSnapshot({
      employeeId,
      organizationId: orgId,
      changeType: 'backfill',
    });
    expect(result?.snapshotStatus).toBe('active');
    const doc = await EmployeeVersionModel.findOne({ employeeId, version: 1 }).lean();
    expect(doc?.source).toBe('reconstructed_current');
    expect(doc?.fingerprint).toHaveLength(64);
    expect(doc?.snapshotStatus).toBe('active');
  });

  it('uses the snapshot configuration, not the current employee document (pinning)', async () => {
    await ensureEmployeeVersionSnapshot({ employeeId, organizationId: orgId });
    await casAdvance(employeeId, { name: 'Renamed', temperature: 0.9 });
    await snapshotEmployeeVersion({
      employee: (await EmployeeModel.findById(employeeId).lean()) as never,
      changeType: 'update',
    });

    const pinned = await employeePort.loadEmployee(employeeId, orgId, 1);
    expect(pinned?.version).toBe(1);
    expect(pinned?.name).toBe('Authority Agent');
    expect(pinned?.temperature).toBe(0.2);

    const latest = await employeePort.loadEmployee(employeeId, orgId);
    expect(latest?.version).toBe(2);
    expect(latest?.name).toBe('Renamed');
  });

  it('refuses dispatch when the revision is marked unavailable', async () => {
    await ensureEmployeeVersionSnapshot({ employeeId, organizationId: orgId });
    await EmployeeVersionModel.updateOne(
      { employeeId, version: 1 },
      { $set: { snapshotStatus: 'unavailable', snapshot: null } }
    );
    await expect(employeePort.loadEmployee(employeeId, orgId)).rejects.toMatchObject({
      code: 'AGENT_VERSION_UNAVAILABLE',
      reason: 'unavailable',
    });
  });

  it('refuses dispatch when the snapshot fingerprint does not match its configuration', async () => {
    await ensureEmployeeVersionSnapshot({ employeeId, organizationId: orgId });
    await EmployeeVersionModel.updateOne(
      { employeeId, version: 1 },
      { $set: { 'snapshot.temperature': 1.9 } }
    );
    await expect(employeePort.loadEmployee(employeeId, orgId)).rejects.toMatchObject({
      code: 'AGENT_VERSION_UNAVAILABLE',
      reason: 'fingerprint_mismatch',
    });
  });

  it('never fabricates a missing historical revision', async () => {
    await ensureEmployeeVersionSnapshot({ employeeId, organizationId: orgId });
    await casAdvance(employeeId, { name: 'V2' });
    // v1 exists; ask for v9 which never existed.
    await expect(employeePort.loadEmployee(employeeId, orgId, 9)).rejects.toMatchObject({
      code: 'AGENT_VERSION_UNAVAILABLE',
      reason: 'not_found',
    });
    expect(await EmployeeVersionModel.countDocuments({ employeeId, version: 9 })).toBe(0);
  });

  it('repairs only when revision identity is provable, otherwise tombstones', async () => {
    // Simulate a crash after the CAS: the employee is at v2 with a matching
    // fingerprint, but no snapshot was written.
    const v2 = await casAdvance(employeeId, { name: 'After Crash' });
    const repaired = await repairAgentVersionGap({
      employeeId,
      organizationId: orgId,
      version: v2,
    });
    expect(repaired).toMatchObject({ snapshotStatus: 'active', source: 'reconstructed_current' });
    const snapshot = await loadActiveAgentVersion({
      employeeId,
      organizationId: orgId,
      version: v2,
    });
    expect((snapshot?.snapshot as Record<string, unknown>).name).toBe('After Crash');

    // A later revision makes v2 unrecoverable: honest tombstone, no fabrication.
    await casAdvance(employeeId, { name: 'V3' });
    await EmployeeVersionModel.deleteOne({ employeeId, version: 2 });
    const tomb = await repairAgentVersionGap({ employeeId, organizationId: orgId, version: 2 });
    expect(tomb).toMatchObject({ snapshotStatus: 'unavailable', source: 'unavailable' });
    expect(await EmployeeVersionModel.countDocuments({ employeeId, version: 2, snapshot: null })).toBe(1);
  });

  it('lets exactly one concurrent CAS writer win (no lost update)', async () => {
    const [a, b] = await Promise.allSettled([
      casAdvance(employeeId, { name: 'Writer A' }),
      casAdvance(employeeId, { name: 'Writer B' }),
    ]);
    const winners = [a, b].filter((result) => result.status === 'fulfilled');
    expect(winners).toHaveLength(1);
    const doc = await EmployeeModel.findById(employeeId).lean();
    expect(doc?.version).toBe(2);
    expect(['Writer A', 'Writer B']).toContain(doc?.name);
  });

  it('makes concurrent snapshot repair idempotent', async () => {
    // eslint-disable-next-line no-console

    const results = await Promise.all([
      ensureEmployeeVersionSnapshot({ employeeId, organizationId: orgId }),
      ensureEmployeeVersionSnapshot({ employeeId, organizationId: orgId }),
      ensureEmployeeVersionSnapshot({ employeeId, organizationId: orgId }),
    ]);
    expect(results.filter((result) => result?.created === true)).toHaveLength(1);
    const docs = await EmployeeVersionModel.find({ employeeId, version: 1 }).lean();
    expect(docs).toHaveLength(1);
    expect(docs[0]?.fingerprint).toBe(docs[0]?.fingerprint);
  });

  it('denies cross-tenant snapshot access', async () => {
    await ensureEmployeeVersionSnapshot({ employeeId, organizationId: orgId });
    const otherOrg = new mongoose.Types.ObjectId().toString();
    await expect(employeePort.loadEmployee(employeeId, otherOrg)).resolves.toBeNull();
    expect(
      await loadActiveAgentVersion({ employeeId, organizationId: otherOrg, version: 1 })
    ).toBeNull();
  });

  it('stops refusing once a valid snapshot exists (normal execution path is read-only)', async () => {
    await ensureEmployeeVersionSnapshot({ employeeId, organizationId: orgId });
    const before = await EmployeeVersionModel.countDocuments({ employeeId });
    const loaded = await employeePort.loadEmployee(employeeId, orgId);
    expect(loaded?.version).toBe(1);
    // No repeated snapshot writes on the normal path.
    expect(await EmployeeVersionModel.countDocuments({ employeeId })).toBe(before);
  });
});
