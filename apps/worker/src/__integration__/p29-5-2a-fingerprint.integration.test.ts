// =============================================================================
// INTEGRATION — P29-5.2A fingerprint schema versioning (real MongoDB)
// =============================================================================
// Verifies that legacy v1 snapshots keep their stored fingerprints and still pass
// the execution gate, that new snapshots are written as v2, and that tampering,
// unknown versions and reads behave safely.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import crypto from 'node:crypto';
import mongoose from 'mongoose';
import {
  EmployeeModel,
  EmployeeVersionModel,
  OrganizationModel,
  UserModel,
  loadActiveAgentVersion,
  snapshotEmployeeVersion,
  repairAgentVersionGap,
  fingerprintAgentConfig,
  FINGERPRINT_SCHEMA_VERSION,
} from '@ai-coworker/database';

/** Independent reimplementation of the ORIGINAL (v1) canonicalization. */
const LEGACY_KEYS = [
  'name',
  'description',
  'systemPrompt',
  'instructions',
  'providerType',
  'modelName',
  'temperature',
  'maxTokens',
  'allowedTools',
  'memoryScopes',
  'maxSteps',
  'timeoutSeconds',
  'maxCostUsd',
  'agentType',
  'role',
  'capabilities',
  'delegationPolicy',
  'toolPolicy',
  'budgets',
  'defaultModel',
] as const;

function legacyCanonical(source: Record<string, unknown>): Record<string, unknown> {
  const canonical: Record<string, unknown> = {};
  for (const key of LEGACY_KEYS) canonical[key] = source[key] === undefined ? null : source[key];
  return canonical;
}

function legacyFingerprint(source: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(JSON.stringify(legacyCanonical(source))).digest('hex');
}

function legacyConfig(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'Legacy Agent',
    description: null,
    systemPrompt: 'Legacy prompt.',
    instructions: null,
    providerType: 'deepseek',
    modelName: 'deepseek-chat',
    temperature: 0.3,
    maxTokens: 1024,
    allowedTools: ['web.search'],
    memoryScopes: ['employee'],
    maxSteps: 9,
    timeoutSeconds: 300,
    maxCostUsd: 2,
    agentType: null,
    role: null,
    capabilities: null,
    delegationPolicy: null,
    toolPolicy: null,
    budgets: null,
    defaultModel: null,
    ...overrides,
  };
}

const DB_NAME = process.env.MONGODB_DB_NAME ?? 'ai_coworker_worker_integration';
let orgId = '';
let userId = '';

beforeAll(async () => {
  await mongoose.connect(process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017', { dbName: DB_NAME });
  await Promise.all([EmployeeVersionModel.syncIndexes(), EmployeeModel.syncIndexes(), OrganizationModel.syncIndexes()]);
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
    email: `fp-${Date.now()}-${Math.random().toString(16).slice(2)}@test.local`,
    name: 'FP',
    passwordHash: 'x'.repeat(60),
  });
  const org = await OrganizationModel.create({
    name: `FP ${Date.now()}`,
    slug: `fp-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    ownerId: user._id,
  });
  userId = user._id.toString();
  orgId = org._id.toString();
});

describe('INTEGRATION: P29-5.2A fingerprint schema versioning', () => {
  it('loads a legacy v1 snapshot whose fingerprint was produced by the original algorithm', async () => {
    const config = legacyConfig();
    const fingerprint = legacyFingerprint(config);
    const doc = await EmployeeVersionModel.create({
      organizationId: orgId,
      employeeId: new mongoose.Types.ObjectId(),
      version: 1,
      snapshot: { ...config, version: 1 },
      fingerprint,
      snapshotStatus: 'active',
      source: 'write',
      changeType: 'create',
    });

    const loaded = await loadActiveAgentVersion({
      employeeId: doc.employeeId.toString(),
      organizationId: orgId,
      version: 1,
    });

    expect(loaded).not.toBeNull();
    expect(loaded?.fingerprintSchemaVersion).toBe(1);
    expect(loaded?.fingerprint).toBe(fingerprint);
    // The historical document is not rewritten by the read.
    const after = await EmployeeVersionModel.findById(doc._id).lean();
    expect(after?.fingerprint).toBe(fingerprint);
    expect(after?.fingerprintSchemaVersion).toBeUndefined();
  });

  it('rejects a corrupted legacy fingerprint', async () => {
    const config = legacyConfig();
    const doc = await EmployeeVersionModel.create({
      organizationId: orgId,
      employeeId: new mongoose.Types.ObjectId(),
      version: 1,
      snapshot: { ...config, version: 1, temperature: 1.9 },
      fingerprint: legacyFingerprint(config),
      snapshotStatus: 'active',
      source: 'write',
      changeType: 'create',
    });
    const loaded = await loadActiveAgentVersion({
      employeeId: doc.employeeId.toString(),
      organizationId: orgId,
      version: 1,
    });
    expect(loaded).toBeNull();
  });

  it('ignores unknown snapshot fields under v1 canonicalization', async () => {
    const config = legacyConfig();
    const doc = await EmployeeVersionModel.create({
      organizationId: orgId,
      employeeId: new mongoose.Types.ObjectId(),
      version: 1,
      // A future field must not change the v1 canonicalization.
      snapshot: { ...config, version: 1, providerFallback: { enabled: true, candidates: [] }, someFutureField: 42 },
      fingerprint: legacyFingerprint(config),
      snapshotStatus: 'active',
      source: 'write',
      changeType: 'create',
    });
    const loaded = await loadActiveAgentVersion({
      employeeId: doc.employeeId.toString(),
      organizationId: orgId,
      version: 1,
    });
    expect(loaded).not.toBeNull();
    expect(loaded?.fingerprintSchemaVersion).toBe(1);
  });

  it('fails closed for an unsupported fingerprint schema version', async () => {
    const config = legacyConfig();
    // A future writer is modelled with a raw insert: mongoose validation would
    // refuse the version, but the database does not.
    const employeeId = new mongoose.Types.ObjectId();
    await EmployeeVersionModel.collection.insertOne({
      organizationId: new mongoose.Types.ObjectId(orgId),
      employeeId,
      version: 1,
      snapshot: { ...config, version: 1 },
      fingerprint: legacyFingerprint(config),
      snapshotStatus: 'active',
      source: 'write',
      changeType: 'create',
      fingerprintSchemaVersion: 3,
      createdAt: new Date(),
    });
    const doc = { employeeId };
    expect(
      await loadActiveAgentVersion({ employeeId: doc.employeeId.toString(), organizationId: orgId, version: 1 })
    ).toBeNull();
  });

  it('writes new snapshots as v2 and verifies them', async () => {
    const employee = await EmployeeModel.create({
      organizationId: orgId,
      createdBy: userId,
      name: 'V2 Agent',
      systemPrompt: 'V2.',
      providerType: 'deepseek',
      modelName: 'deepseek-chat',
      temperature: 0.2,
      maxTokens: 512,
      allowedTools: [],
      memoryScopes: ['employee'],
      maxSteps: 5,
      timeoutSeconds: 60,
      maxCostUsd: 1,
      status: 'draft',
      version: 1,
      providerFallback: {
        enabled: true,
        candidates: [{ providerType: 'qwen', modelId: 'qwen-max' }],
      },
    });

    const written = await snapshotEmployeeVersion({ employee, changeType: 'create', createdBy: userId });
    expect(written.created).toBe(true);
    const doc = await EmployeeVersionModel.findOne({ employeeId: employee._id, version: 1 }).lean();
    expect(doc?.fingerprintSchemaVersion).toBe(FINGERPRINT_SCHEMA_VERSION);
    expect(doc?.fingerprint).toBe(fingerprintAgentConfig(employee.toObject() as never));

    const loaded = await loadActiveAgentVersion({
      employeeId: employee._id.toString(),
      organizationId: orgId,
      version: 1,
    });
    expect(loaded?.fingerprintSchemaVersion).toBe(2);
    expect((loaded?.snapshot as Record<string, unknown>).providerFallback).toEqual({
      enabled: true,
      candidates: [{ providerType: 'qwen', modelId: 'qwen-max' }],
    });
  });

  it('changes the v2 fingerprint when the fallback policy or its order changes', async () => {
    const base = {
      name: 'A',
      providerType: 'deepseek',
      modelName: 'deepseek-chat',
      providerFallback: {
        enabled: true,
        candidates: [
          { providerType: 'qwen', modelId: 'qwen-max' },
          { providerType: 'openai', modelId: 'gpt-4o-mini' },
        ],
      },
    };
    const reordered = {
      ...base,
      providerFallback: {
        enabled: true,
        candidates: [
          { providerType: 'openai', modelId: 'gpt-4o-mini' },
          { providerType: 'qwen', modelId: 'qwen-max' },
        ],
      },
    };
    const disabled = {
      ...base,
      providerFallback: { enabled: false, candidates: base.providerFallback.candidates },
    };
    const noPolicy = { ...base, providerFallback: undefined };

    const fp = (value: Record<string, unknown>) => fingerprintAgentConfig(value);
    expect(fp(base)).not.toBe(fp(reordered));
    expect(fp(base)).not.toBe(fp(disabled));
    expect(fp(noPolicy)).toBe(fp({ ...base, providerFallback: { enabled: false, candidates: [] } }));
  });

  it('proves revision identity for a legacy employee fingerprint and writes a v2 snapshot', async () => {
    const legacy = legacyConfig();
    const employee = await EmployeeModel.create({
      organizationId: orgId,
      createdBy: userId,
      ...legacy,
      status: 'draft',
      version: 2,
      configFingerprint: legacyFingerprint(legacy),
    });

    const repaired = await repairAgentVersionGap({
      employeeId: employee._id.toString(),
      organizationId: orgId,
      version: 2,
      createdBy: userId,
    });
    expect(repaired).toMatchObject({ snapshotStatus: 'active', source: 'reconstructed_current' });

    const doc = await EmployeeVersionModel.findOne({ employeeId: employee._id, version: 2 }).lean();
    expect(doc?.fingerprintSchemaVersion).toBe(2);
    expect((doc?.snapshot as Record<string, unknown>).providerFallback).toEqual({
      enabled: false,
      candidates: [],
    });
    // The employee document's historical fingerprint is untouched.
    const after = await EmployeeModel.findById(employee._id).lean();
    expect(after?.configFingerprint).toBe(legacyFingerprint(legacy));
  });
});
