// =============================================================================
// INTEGRATION — Approval Lifecycle (real MongoDB)
// =============================================================================

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { connectTestDb, disconnectTestDb, clearTestDb, createActor, createEmployee } from '../test-utils/db.js';
import { ApprovalModel, TaskModel, AgentSessionModel } from '@ai-coworker/database';
import {
  listApprovals,
  getApproval,
  approveRequest,
  rejectRequest,
  countPending,
} from '../services/approval.service.js';
import { createTask } from '../services/task.service.js';

async function seedApproval(options: { expiresInMs?: number; taskStatus?: string } = {}) {
  const actor = await createActor();
  const employeeId = await createEmployee(actor.organizationId, actor.userId);
  const task = await createTask(actor.organizationId, actor.userId, {
    title: 'Approval task',
    description: 'x',
    priority: 'normal',
    executionMode: 'manual',
    input: {},
    assignedEmployeeId: employeeId,
  });

  await TaskModel.updateOne(
    { _id: task.id },
    { $set: { status: options.taskStatus ?? 'waiting_for_input' } }
  );

  const session = await AgentSessionModel.create({
    taskId: task.id,
    organizationId: actor.organizationId,
    employeeId,
    employeeVersion: 1,
    status: 'suspended',
  });

  const approval = await ApprovalModel.create({
    organizationId: actor.organizationId,
    taskId: task.id,
    sessionId: session._id,
    employeeId,
    toolName: 'filesystem.write',
    toolVersion: '1.0.0',
    toolCallId: 'call-1',
    arguments: { path: 'a.txt', content: 'x' },
    riskLevel: 'write_reversible',
    reason: 'Tool requires human approval',
    status: 'pending',
    requestedAt: new Date(),
    expiresAt: new Date(Date.now() + (options.expiresInMs ?? 60 * 60 * 1000)),
  });

  return { actor, task, approval, employeeId };
}

describe('INTEGRATION: approval lifecycle', () => {
  beforeAll(async () => {
    await connectTestDb();
  });
  afterAll(async () => {
    await disconnectTestDb();
  });
  beforeEach(async () => {
    await clearTestDb();
  });

  it('lists pending approvals scoped to the organization', async () => {
    const { actor, approval } = await seedApproval();
    const other = await createActor({ email: 'other-approvals@test' });

    const mine = await listApprovals(actor.organizationId, actor.userId, { status: 'pending' });
    expect(mine.total).toBe(1);
    expect(mine.approvals[0]!.id).toBe(approval._id.toString());

    const theirs = await listApprovals(other.organizationId, other.userId, { status: 'pending' });
    expect(theirs.total).toBe(0);
  });

  it('denies approval detail to non-members and hides foreign approvals', async () => {
    const { actor, approval } = await seedApproval();
    const outsider = await createActor({ email: 'other-detail@test' });

    // Non-member of the organization in the path → FORBIDDEN.
    await expect(
      getApproval(approval._id.toString(), actor.organizationId, outsider.userId)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Member of a different organization → NOT_FOUND (no existence disclosure).
    await expect(
      getApproval(approval._id.toString(), outsider.organizationId, outsider.userId)
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('records an approval decision exactly once', async () => {
    const { actor, approval, task } = await seedApproval();

    const result = await approveRequest(
      approval._id.toString(),
      actor.organizationId,
      actor.userId,
      'looks safe'
    );
    expect(result.approval.status).toBe('approved');
    expect(result.approval.decisionNote).toBe('looks safe');
    expect(result.approval.decidedBy).toBe(actor.userId);

    const stored = await ApprovalModel.findById(approval._id).lean();
    expect(stored?.status).toBe('approved');
    expect(stored?.decidedAt).toBeInstanceOf(Date);

    // Duplicate decision must be rejected (no double approval).
    await expect(
      approveRequest(approval._id.toString(), actor.organizationId, actor.userId)
    ).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });

    await expect(
      rejectRequest(approval._id.toString(), actor.organizationId, actor.userId)
    ).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });

    // The task remains waiting because resume could not run without a queue
    // (Redis unavailable in this environment) — approval itself is recorded.
    const taskDoc = await TaskModel.findById(task.id).lean();
    expect(['waiting_for_input', 'queued']).toContain(taskDoc?.status);
  });

  it('rejection cancels the waiting task', async () => {
    const { actor, approval, task } = await seedApproval();

    await rejectRequest(approval._id.toString(), actor.organizationId, actor.userId, 'not allowed');

    const taskDoc = await TaskModel.findById(task.id).lean();
    expect(taskDoc?.status).toBe('cancelled');
    expect(taskDoc?.cancelledAt).toBeInstanceOf(Date);
  });

  it('expires stale pending approvals lazily on read', async () => {
    const { actor, approval } = await seedApproval({ expiresInMs: -1000 });

    const listed = await listApprovals(actor.organizationId, actor.userId, { status: 'pending' });
    expect(listed.total).toBe(0);

    const stored = await ApprovalModel.findById(approval._id).lean();
    expect(stored?.status).toBe('expired');
  });

  it('refuses to approve an expired request', async () => {
    const { actor, approval } = await seedApproval({ expiresInMs: -1000 });

    await expect(
      approveRequest(approval._id.toString(), actor.organizationId, actor.userId)
    ).rejects.toMatchObject({ code: 'INVALID_STATE_TRANSITION' });

    const stored = await ApprovalModel.findById(approval._id).lean();
    expect(stored?.status).toBe('expired');
  });

  it('counts only pending approvals', async () => {
    const { actor, approval } = await seedApproval();
    expect(await countPending(actor.organizationId, actor.userId)).toBe(1);

    await approveRequest(approval._id.toString(), actor.organizationId, actor.userId);
    expect(await countPending(actor.organizationId, actor.userId)).toBe(0);
  });
});
