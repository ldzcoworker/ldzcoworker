// =============================================================================
// INTEGRATION — P29-4.2 Gate B: HTTP publish / rollback / authorization
// =============================================================================
// Real Express app, real routes, real auth middleware, real MongoDB.

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import {
  connectTestDb,
  disconnectTestDb,
  clearTestDb,
} from '../test-utils/db.js';
import {
  startTestHttpServer,
  httpRequest,
  type TestHttpServer,
} from '../test-utils/http.js';
import { register } from '../services/auth.service.js';
import {
  EmployeeModel,
  EmployeeVersionModel,
  LLMProviderConfigModel,
  OrgMembershipModel,
  encryptApiKey,
} from '@ai-coworker/database';

const PASSWORD = 'Str0ng-Passw0rd!2026';
let counter = 0;

interface Actor {
  userId: string;
  organizationId: string;
  token: string;
  email: string;
}

let server: TestHttpServer;

async function newUser(organizationName?: string): Promise<Actor> {
  counter += 1;
  const email = `gateb-${Date.now()}-${counter}@test.local`;
  const result = await register({
    email,
    password: PASSWORD,
    name: `GateB ${counter}`,
    organizationName: organizationName ?? `GateB Org ${counter}`,
  });
  return {
    userId: result.user.id,
    organizationId: result.organizations[0]!.id,
    token: result.tokens.accessToken,
    email,
  };
}

/** Add an existing user to an org with a given role. */
async function joinOrg(actor: Actor, organizationId: string, role: 'member' | 'admin'): Promise<void> {
  await OrgMembershipModel.create({
    organizationId,
    userId: actor.userId,
    role,
    status: 'active',
    joinedAt: new Date(),
  });
}

async function createAgent(actor: Actor, overrides: Record<string, unknown> = {}): Promise<string> {
  await LLMProviderConfigModel.create({
    organizationId: actor.organizationId,
    providerType: 'deepseek',
    displayName: 'GateB provider',
    apiKeyEncrypted: encryptApiKey('sk-gateb'),
    createdBy: actor.userId,
    isActive: true,
  });
  const config = {
    name: 'GateB Agent',
    systemPrompt: 'Do work.',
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
    ...overrides,
  };
  const created = await httpRequest(server, `/api/v1/organizations/${actor.organizationId}/employees`, {
    method: 'POST',
    token: actor.token,
    body: config,
  });
  expect(created.status).toBe(201);
  return created.body.data.id as string;
}

function employeePath(actor: Actor, employeeId: string): string {
  return `/api/v1/organizations/${actor.organizationId}/employees/${employeeId}`;
}

describe('INTEGRATION: P29-4.2 Gate B — HTTP publish/rollback', () => {
  beforeAll(async () => {
    await connectTestDb();
    server = await startTestHttpServer();
  });

  afterAll(async () => {
    await server?.close();
    await disconnectTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
    await Promise.all([EmployeeVersionModel.deleteMany({})]);
  });

  it('lists and reads versions over HTTP for an organization member', async () => {
    const owner = await newUser();
    const employeeId = await createAgent(owner);
    await httpRequest(server, employeePath(owner, employeeId), {
      method: 'PATCH',
      token: owner.token,
      body: { maxCostUsd: 2, expectedVersion: 1 },
    });

    const list = await httpRequest(server, `${employeePath(owner, employeeId)}/versions`, {
      method: 'GET',
      token: owner.token,
    });
    expect(list.status).toBe(200);
    expect(list.body.data.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    expect(list.body.data[0].snapshotStatus).toBe('active');

    const one = await httpRequest(server, `${employeePath(owner, employeeId)}/versions/1`, {
      method: 'GET',
      token: owner.token,
    });
    expect(one.status).toBe(200);
    expect(one.body.data.version).toBe(1);
    expect(one.body.data.snapshot.name).toBe('GateB Agent');
  });

  it('rejects unauthenticated and cross-tenant version reads', async () => {
    const owner = await newUser();
    const stranger = await newUser();
    const employeeId = await createAgent(owner);

    const anon = await httpRequest(server, `${employeePath(owner, employeeId)}/versions`, {
      method: 'GET',
    });
    expect(anon.status).toBe(401);

    const foreign = await httpRequest(
      server,
      `/api/v1/organizations/${stranger.organizationId}/employees/${employeeId}/versions`,
      { method: 'GET', token: stranger.token }
    );
    expect([403, 404]).toContain(foreign.status);
    expect(JSON.stringify(foreign.body)).not.toContain('GateB Agent');
  });

  it('lets an owner publish a draft and is idempotent for the same revision', async () => {
    const owner = await newUser();
    const employeeId = await createAgent(owner);

    const published = await httpRequest(server, `${employeePath(owner, employeeId)}/publish`, {
      method: 'POST',
      token: owner.token,
      body: { expectedVersion: 1 },
    });
    expect(published.status).toBe(200);
    expect(published.body.data.status).toBe('active');
    expect(published.body.data.version).toBe(1); // operational transition, no new revision

    const again = await httpRequest(server, `${employeePath(owner, employeeId)}/publish`, {
      method: 'POST',
      token: owner.token,
      body: { expectedVersion: 1 },
    });
    expect(again.status).toBe(200);
    expect(again.body.data.version).toBe(1);
    // Exactly one revision exists: publishing never mutates or duplicates history.
    expect(await EmployeeVersionModel.countDocuments({ employeeId })).toBe(1);
  });

  it('denies publish for a member and requires expectedVersion', async () => {
    const owner = await newUser();
    const member = await newUser();
    await joinOrg(member, owner.organizationId, 'member');
    const employeeId = await createAgent(owner);

    const denied = await httpRequest(server, `${employeePath(owner, employeeId)}/publish`, {
      method: 'POST',
      token: member.token,
      body: { expectedVersion: 1 },
    });
    expect(denied.status).toBe(403);

    const missing = await httpRequest(server, `${employeePath(owner, employeeId)}/publish`, {
      method: 'POST',
      token: owner.token,
      body: {},
    });
    expect(missing.status).toBe(400);
  });

  it('refuses to publish an archived agent', async () => {
    const owner = await newUser();
    const employeeId = await createAgent(owner);
    await EmployeeModel.updateOne({ _id: employeeId }, { $set: { status: 'archived' } });

    const response = await httpRequest(server, `${employeePath(owner, employeeId)}/publish`, {
      method: 'POST',
      token: owner.token,
      body: { expectedVersion: 1 },
    });
    expect(response.status).toBe(400);
    expect(JSON.stringify(response.body)).toMatch(/archived/i);
  });

  it('rejects a stale expectedVersion with 409 VERSION_CONFLICT', async () => {
    const owner = await newUser();
    const employeeId = await createAgent(owner);
    await httpRequest(server, employeePath(owner, employeeId), {
      method: 'PATCH',
      token: owner.token,
      body: { maxCostUsd: 2, expectedVersion: 1 },
    });

    const stale = await httpRequest(server, `${employeePath(owner, employeeId)}/publish`, {
      method: 'POST',
      token: owner.token,
      body: { expectedVersion: 1 },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('CONFLICT');
    expect(stale.body.error.message).toContain('VERSION_CONFLICT');
  });

  it('rolls back to a previous revision by creating a new one (history untouched)', async () => {
    const owner = await newUser();
    const employeeId = await createAgent(owner);
    // v2: change the model
    await httpRequest(server, employeePath(owner, employeeId), {
      method: 'PATCH',
      token: owner.token,
      body: { modelName: 'deepseek-reasoner', expectedVersion: 1 },
    });

    const rollback = await httpRequest(
      server,
      `${employeePath(owner, employeeId)}/versions/1/rollback`,
      { method: 'POST', token: owner.token, body: { expectedVersion: 2 } }
    );
    expect(rollback.status).toBe(200);
    expect(rollback.body.data.version).toBe(3);
    expect(rollback.body.data.modelName).toBe('deepseek-chat');

    const versions = await EmployeeVersionModel.find({ employeeId }).sort({ version: 1 }).lean();
    expect(versions.map((v) => v.version)).toEqual([1, 2, 3]);
    // Source history is intact; the new revision is a rollback copy.
    expect((versions[0]!.snapshot as Record<string, unknown>).modelName).toBe('deepseek-chat');
    expect((versions[1]!.snapshot as Record<string, unknown>).modelName).toBe('deepseek-reasoner');
    expect(versions[2]!.changeType).toBe('rollback');
    expect(versions[2]!.sourceVersion).toBe(1);
    expect((versions[2]!.snapshot as Record<string, unknown>).modelName).toBe('deepseek-chat');
  });

  it('denies rollback for a member and for a foreign tenant', async () => {
    const owner = await newUser();
    const member = await newUser();
    await joinOrg(member, owner.organizationId, 'member');
    const stranger = await newUser();
    const employeeId = await createAgent(owner);
    await httpRequest(server, employeePath(owner, employeeId), {
      method: 'PATCH',
      token: owner.token,
      body: { maxCostUsd: 2, expectedVersion: 1 },
    });

    const memberAttempt = await httpRequest(
      server,
      `${employeePath(owner, employeeId)}/versions/1/rollback`,
      { method: 'POST', token: member.token, body: { expectedVersion: 2 } }
    );
    expect(memberAttempt.status).toBe(403);

    const foreignAttempt = await httpRequest(
      server,
      `/api/v1/organizations/${stranger.organizationId}/employees/${employeeId}/versions/1/rollback`,
      { method: 'POST', token: stranger.token, body: { expectedVersion: 2 } }
    );
    expect([403, 404]).toContain(foreignAttempt.status);
  });

  it('rejects an invalid or unavailable rollback source', async () => {
    const owner = await newUser();
    const employeeId = await createAgent(owner);

    const missing = await httpRequest(
      server,
      `${employeePath(owner, employeeId)}/versions/99/rollback`,
      { method: 'POST', token: owner.token, body: { expectedVersion: 1 } }
    );
    expect(missing.status).toBe(404);

    await EmployeeVersionModel.updateOne(
      { employeeId, version: 1 },
      { $set: { snapshotStatus: 'unavailable', snapshot: null } }
    );
    const unavailable = await httpRequest(
      server,
      `${employeePath(owner, employeeId)}/versions/1/rollback`,
      { method: 'POST', token: owner.token, body: { expectedVersion: 1 } }
    );
    expect(unavailable.status).toBe(409);
    expect(JSON.stringify(unavailable.body)).toContain('AGENT_VERSION_UNAVAILABLE');
  });

  it('does not create a second revision when the same rollback is retried', async () => {
    const owner = await newUser();
    const employeeId = await createAgent(owner);
    await httpRequest(server, employeePath(owner, employeeId), {
      method: 'PATCH',
      token: owner.token,
      body: { maxCostUsd: 2, expectedVersion: 1 },
    });

    const first = await httpRequest(server, `${employeePath(owner, employeeId)}/versions/1/rollback`, {
      method: 'POST',
      token: owner.token,
      body: { expectedVersion: 2 },
    });
    expect(first.status).toBe(200);

    const retry = await httpRequest(server, `${employeePath(owner, employeeId)}/versions/1/rollback`, {
      method: 'POST',
      token: owner.token,
      body: { expectedVersion: 2 },
    });
    expect(retry.status).toBe(409);
    expect(await EmployeeVersionModel.countDocuments({ employeeId })).toBe(3);
  });

  it('keeps a running session pinned to its own agent version through publish and update', async () => {
    const owner = await newUser();
    const employeeId = await createAgent(owner);
    const { AgentSessionModel } = await import('@ai-coworker/database');
    const session = await AgentSessionModel.create({
      organizationId: owner.organizationId,
      taskId: new (await import('mongoose')).default.Types.ObjectId(),
      employeeId,
      employeeVersion: 1,
      status: 'failed',
      currentStep: 1,
      startedAt: new Date(),
      lastActivityAt: new Date(),
    });

    // Publish v1, then change the configuration to v2.
    await httpRequest(server, `${employeePath(owner, employeeId)}/publish`, {
      method: 'POST',
      token: owner.token,
      body: { expectedVersion: 1 },
    });
    await httpRequest(server, employeePath(owner, employeeId), {
      method: 'PATCH',
      token: owner.token,
      body: { modelName: 'deepseek-reasoner', expectedVersion: 1 },
    });

    const employee = await EmployeeModel.findById(employeeId).lean();
    expect(employee?.version).toBe(2);
    expect(employee?.publishedVersion).toBe(2);

    // The existing session is untouched: it still executes revision 1.
    const reloaded = await AgentSessionModel.findById(session._id).lean();
    expect(reloaded?.employeeVersion).toBe(1);
    const v1 = await EmployeeVersionModel.findOne({ employeeId, version: 1 }).lean();
    expect((v1?.snapshot as Record<string, unknown>).modelName).toBe('deepseek-chat');
  });
});
