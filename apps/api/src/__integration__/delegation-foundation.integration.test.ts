import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TaskModel } from '@ai-coworker/database';
import { delegationFields, delegationOperationId } from '@ai-coworker/shared/delegation';
import { connectTestDb, disconnectTestDb, mongoose } from '../test-utils/db.js';
import { httpRequest, startTestHttpServer, type TestHttpServer } from '../test-utils/http.js';
import { toSafeTask } from '../services/task.service.js';

const newId = () => new mongoose.Types.ObjectId();
const ordinary = () => ({
  _id: newId(),
  createdBy: newId(),
  organizationId: newId(),
  title: 'Fixture',
  description: 'Inert fixture',
  status: 'draft',
});
const forged = {
  delegationVersion: 1,
  rootTaskId: newId().toHexString(),
  parentTaskId: newId().toHexString(),
  tree: { rev: 99 },
  delegationDepth: 1,
  delegatedBySessionId: newId().toHexString(),
  issuingGeneration: 1,
  slot: 0,
  waveId: 'b'.repeat(64),
  delegationRequestId: 'a'.repeat(64),
  targetPin: { version: 7 },
};

describe('delegation foundation persistence', () => {
  let server: TestHttpServer;
  beforeAll(async () => {
    await connectTestDb();
    server = await startTestHttpServer();
  });
  afterAll(async () => {
    await server?.close();
    await disconnectTestDb();
  });

  it('keeps raw legacy BSON absent through normal hydration, serialization, query and update', async () => {
    const legacy = ordinary();
    const raw = mongoose.connection.collection('tasks');
    await raw.insertOne(legacy);
    const doc = await TaskModel.findOne({
      organizationId: legacy.organizationId,
      status: 'draft',
      _id: legacy._id,
    }).orFail();
    doc.title = 'Edited';
    await doc.save();
    for (const key of delegationFields) {
      expect(doc.toJSON()).not.toHaveProperty(key);
      expect(await raw.findOne({ _id: legacy._id })).not.toHaveProperty(key);
    }
  });

  it('round trips a standalone root fixture and omits reserved fields from the public projection', async () => {
    const fixture = ordinary();
    const tree = { version: 1, closed: false, rev: 0, totalIssued: 0, roster: [] };
    await TaskModel.create({
      ...fixture,
      delegationVersion: 1,
      rootTaskId: fixture._id,
      delegationDepth: 0,
      assignedEmployeeId: newId(),
      deadlineAt: new Date(),
      tree,
    });
    const row = await mongoose.connection.collection('tasks').findOne({ _id: fixture._id });
    expect(row?.rootTaskId).toBeInstanceOf(mongoose.Types.ObjectId);
    expect(row?.tree).toEqual(tree);
    const restored = await TaskModel.findById(fixture._id).orFail();
    await restored.validate();
    for (const k of delegationFields) expect(toSafeTask(restored)).not.toHaveProperty(k);
  });

  it('recognizes explicit null, empty, string and unsupported raw BSON markers after hydration', async () => {
    const raw = mongoose.connection.collection('tasks');
    for (const marker of [null, {}, 2, '1']) {
      const fixture = {
        ...ordinary(),
        deadlineAt: new Date(),
        assignedEmployeeId: newId(),
        delegationVersion: marker,
      };
      await raw.insertOne(fixture);
      const doc = await TaskModel.findById(fixture._id).orFail();
      await expect(doc.validate()).rejects.toThrow();
      const reread = await raw.findOne({ _id: fixture._id });
      expect(reread).toHaveProperty('delegationVersion', marker);
    }
  });

  it('preserves nested BSON roster IDs and validates a child projection without issuing work', async () => {
    const fixture = ordinary();
    const employee = newId();
    const waveId = '1'.repeat(64);
    const childTaskId = newId();
    const provenance = {
      waveId,
      slot: 0,
      issuingGeneration: 1,
      delegationRequestId: delegationOperationId(waveId, 0),
    };
    const row = {
      ...provenance,
      childTaskId,
      parentTaskId: fixture._id,
      ancestors: [fixture._id],
      depth: 1,
      pinDigest: '2'.repeat(64),
      waitCertificate: '3'.repeat(64),
      stage: 'void',
      face: {
        turns: 1,
        providerCalls: 1,
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
        costMicros: 1,
        toolCalls: 1,
      },
    };
    await TaskModel.create({
      ...fixture,
      assignedEmployeeId: employee,
      delegationVersion: 1,
      rootTaskId: fixture._id,
      deadlineAt: new Date(),
      delegationDepth: 0,
      tree: { version: 1, rev: 1, closed: false, totalIssued: 1, roster: [row] },
    });
    const raw = await mongoose.connection.collection('tasks').findOne({ _id: fixture._id });
    expect(raw?.tree.roster[0].ancestors[0]).toBeInstanceOf(mongoose.Types.ObjectId);
    await TaskModel.hydrate(raw).validate();
    const child = {
      ...fixture,
      ...provenance,
      _id: childTaskId,
      rootTaskId: fixture._id,
      parentTaskId: fixture._id,
      delegationVersion: 1,
      assignedEmployeeId: employee,
      delegatedBySessionId: newId(),
      delegationDepth: 1,
      deadlineAt: new Date(),
      targetPin: { employee, version: 1, schema: 2, fingerprint: '4'.repeat(64) },
    };
    await TaskModel.hydrate(child).validate();
    await expect(
      TaskModel.hydrate({
        ...child,
        targetPin: { ...child.targetPin, employee: employee.toHexString() },
      }).validate()
    ).rejects.toThrow();
    expect(await TaskModel.exists({ _id: childTaskId })).toBeNull();
  });

  it('preserves ordinary sparse idempotency and tenant query indexes on standalone', async () => {
    const raw = mongoose.connection.collection('tasks');
    const indexes = await raw.indexes();
    expect(indexes.find((i) => i.name === 'idempotencyKey_1')).toMatchObject({
      unique: true,
      sparse: true,
    });
    expect(indexes.map((i) => i.key)).toContainEqual({ organizationId: 1, status: 1 });
    expect(
      indexes.some((i) =>
        Object.keys(i.key).some((k) => delegationFields.some((f) => k.startsWith(f)))
      )
    ).toBe(false);
    await raw.insertMany([ordinary(), ordinary(), { ...ordinary(), idempotencyKey: 'foundation' }]);
    await expect(
      raw.insertOne({ ...ordinary(), idempotencyKey: 'foundation' })
    ).rejects.toMatchObject({ code: 11000 });
  });

  it('strips top-level reserved fields on authenticated HTTP create and update; metadata remains data', async () => {
    const registration = await httpRequest(server, '/api/v1/auth/register', {
      body: {
        name: 'Foundation',
        email: 'foundation@example.test',
        password: 'Strong-Test-Pass123!',
        organizationName: 'Foundation fixtures',
      },
    });
    expect(registration.status).toBe(201);
    const token = registration.body.data.accessToken;
    const path = '/api/v1/organizations/' + registration.body.data.organizations[0].id + '/tasks';
    const created = await httpRequest(server, path, {
      token,
      body: {
        title: 'Manual',
        description: 'Boundary fixture',
        executionMode: 'manual',
        ...forged,
        metadata: forged,
        input: forged,
      },
    });
    expect(created.status).toBe(201);
    const taskId = created.body.data.id;
    const patched = await httpRequest(server, path + '/' + taskId, {
      method: 'PATCH',
      token,
      body: { ...forged, metadata: { ...forged, slot: 2 }, title: 'Updated' },
    });
    expect(patched.status).toBe(200);
    const raw = await mongoose.connection
      .collection('tasks')
      .findOne({ _id: new mongoose.Types.ObjectId(taskId) });
    for (const obj of [created.body.data, patched.body.data, raw]) {
      expect(obj).toMatchObject({ status: 'draft', metadata: { delegationVersion: 1 } });
      for (const k of delegationFields) expect(obj).not.toHaveProperty(k);
    }
    expect(raw?.metadata.slot).toBe(2);
  });
});
