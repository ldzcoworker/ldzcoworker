// =============================================================================
// INTEGRATION — Organization Isolation (real MongoDB)
// =============================================================================

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { connectTestDb, disconnectTestDb, clearTestDb, createActor, createEmployee } from '../test-utils/db.js';
import { createTask, getTask, listTasks, getTaskEvents } from '../services/task.service.js';
import { listEmployees, getEmployee } from '../services/employee.service.js';

describe('INTEGRATION: organization isolation', () => {
  beforeAll(async () => {
    await connectTestDb();
  });

  afterAll(async () => {
    await disconnectTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
  });

  it('scopes task lists to the authenticated organization', async () => {
    const alice = await createActor({ email: 'alice@isolation.test', orgName: 'Alice Org' });
    const bob = await createActor({ email: 'bob@isolation.test', orgName: 'Bob Org' });

    await createTask(alice.organizationId, alice.userId, {
      title: 'Alice task',
      description: 'owned by alice',
      priority: 'normal',
      executionMode: 'immediate',
      input: {},
    });
    await createTask(bob.organizationId, bob.userId, {
      title: 'Bob task',
      description: 'owned by bob',
      priority: 'normal',
      executionMode: 'immediate',
      input: {},
    });

    const aliceList = await listTasks(alice.organizationId, alice.userId, {
      page: 1,
      limit: 20,
      sortBy: 'createdAt',
      sortOrder: 'desc',
    });
    const bobList = await listTasks(bob.organizationId, bob.userId, {
      page: 1,
      limit: 20,
      sortBy: 'createdAt',
      sortOrder: 'desc',
    });

    expect(aliceList.total).toBe(1);
    expect(aliceList.tasks[0]!.title).toBe('Alice task');
    expect(bobList.total).toBe(1);
    expect(bobList.tasks[0]!.title).toBe('Bob task');
  });

  it('rejects reading another organization’s task even with a valid id', async () => {
    const alice = await createActor({ email: 'alice2@isolation.test' });
    const bob = await createActor({ email: 'bob2@isolation.test' });

    const task = await createTask(alice.organizationId, alice.userId, {
      title: 'Secret',
      description: 'secret',
      priority: 'normal',
      executionMode: 'immediate',
      input: {},
    });

    // Bob is a valid user, but not a member of Alice's org.
    await expect(getTask(task.id, alice.organizationId, bob.userId)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('rejects event access across organizations', async () => {
    const alice = await createActor({ email: 'alice3@isolation.test' });
    const bob = await createActor({ email: 'bob3@isolation.test' });

    const task = await createTask(alice.organizationId, alice.userId, {
      title: 'Events',
      description: 'x',
      priority: 'normal',
      executionMode: 'immediate',
      input: {},
    });

    await expect(getTaskEvents(task.id, alice.organizationId, bob.userId)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('scopes employee lists and detail reads per organization', async () => {
    const alice = await createActor({ email: 'alice4@isolation.test' });
    const bob = await createActor({ email: 'bob4@isolation.test' });

    const aliceEmployee = await createEmployee(alice.organizationId, alice.userId, { name: 'Alice Worker' });
    await createEmployee(bob.organizationId, bob.userId, { name: 'Bob Worker' });

    const list = await listEmployees(alice.organizationId, alice.userId, {});
    expect(list.total).toBe(1);
    expect(list.employees[0]!.name).toBe('Alice Worker');

    await expect(
      getEmployee(aliceEmployee, bob.organizationId, bob.userId)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('denies non-members entirely', async () => {
    const alice = await createActor({ email: 'alice5@isolation.test' });
    const outsider = await createActor({ email: 'outsider@isolation.test' });

    await expect(
      listTasks(alice.organizationId, outsider.userId, {
        page: 1,
        limit: 20,
        sortBy: 'createdAt',
        sortOrder: 'desc',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
