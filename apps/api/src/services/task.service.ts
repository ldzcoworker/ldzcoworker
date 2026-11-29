// =============================================================================
// Task Service — Lifecycle Management with State Machine
// =============================================================================

import mongoose from 'mongoose';
import type {
  SafeTask,
  SafeTaskEvent,
  TaskStatus,
  TaskStatistics,
  CreateTaskInput,
  UpdateTaskInput,
  TaskFilter,
} from '@ai-coworker/shared';
import { ERROR_CODES } from '@ai-coworker/shared';
import { canTransitionTask, allowedSourceStates } from '@ai-coworker/shared';
import { AppError } from '../middleware/error-handler.js';
import {
  TaskModel,
  TaskEventModel,
  OrgMembershipModel,
  EmployeeModel,
  AgentSessionModel,
  AgentExecutionStepModel,
  ToolExecutionReceiptModel,
  ApprovalModel,
  type ITaskDocument,
} from '@ai-coworker/database';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('task-service');

// =============================================================================
// State Machine — single authoritative policy from @ai-coworker/shared
// =============================================================================

function isValidTransition(from: TaskStatus, to: TaskStatus): boolean {
  return canTransitionTask(from, to);
}

// =============================================================================
// Helpers
// =============================================================================

async function verifyOrgAccess(userId: string, orgId: string): Promise<void> {
  if (!mongoose.Types.ObjectId.isValid(orgId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');
  }
  const membership = await OrgMembershipModel.findOne({ userId, organizationId: orgId });
  if (!membership) {
    throw new AppError(ERROR_CODES.FORBIDDEN, 'Not a member of this organization');
  }
}

export function toSafeTask(doc: ITaskDocument, employeeName?: string): SafeTask {
  return {
    id: doc._id.toString(),
    organizationId: doc.organizationId.toString(),
    createdBy: doc.createdBy.toString(),
    assignedEmployeeId: doc.assignedEmployeeId?.toString(),
    assignedEmployeeName: employeeName,
    title: doc.title,
    description: doc.description,
    input: doc.input,
    status: doc.status,
    priority: doc.priority,
    executionMode: doc.executionMode,
    scheduledAt: doc.scheduledAt?.toISOString(),
    startedAt: doc.startedAt?.toISOString(),
    completedAt: doc.completedAt?.toISOString(),
    cancelledAt: doc.cancelledAt?.toISOString(),
    failedAt: doc.failedAt?.toISOString(),
    result: doc.result,
    error: doc.error,
    progress: doc.progress,
    metadata: doc.metadata,
    createdAt: doc.createdAt.toISOString(),
    updatedAt: doc.updatedAt.toISOString(),
  };
}

async function recordEvent(
  taskId: string,
  orgId: string,
  eventType: string,
  actorType: 'user' | 'system' | 'employee',
  actorId?: string,
  payload?: Record<string, unknown>
): Promise<void> {
  await TaskEventModel.create({
    taskId,
    organizationId: orgId,
    eventType,
    timestamp: new Date(),
    actorType,
    actorId: actorId ? new mongoose.Types.ObjectId(actorId) : undefined,
    payload,
  });
}

// =============================================================================
// CRUD Operations
// =============================================================================

export async function createTask(
  orgId: string,
  userId: string,
  input: CreateTaskInput
): Promise<SafeTask> {
  await verifyOrgAccess(userId, orgId);

  // Idempotency check
  if (input.idempotencyKey) {
    const existing = await TaskModel.findOne({ idempotencyKey: input.idempotencyKey, organizationId: orgId });
    if (existing) {
      return toSafeTask(existing);
    }
  }

  // Validate employee assignment if provided
  let employeeName: string | undefined;
  if (input.assignedEmployeeId) {
    if (!mongoose.Types.ObjectId.isValid(input.assignedEmployeeId)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid employee ID');
    }
    const employee = await EmployeeModel.findOne({
      _id: input.assignedEmployeeId,
      organizationId: orgId,
    });
    if (!employee) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Employee not found in this organization');
    }
    if (employee.status !== 'active') {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Employee '${employee.name}' is not active (status: ${employee.status})`);
    }
    employeeName = employee.name;
  }

  const task = await TaskModel.create({
    organizationId: orgId,
    createdBy: userId,
    assignedEmployeeId: input.assignedEmployeeId || undefined,
    title: input.title.trim(),
    description: input.description.trim(),
    input: input.input,
    status: 'draft',
    priority: input.priority,
    executionMode: input.executionMode,
    scheduledAt: input.scheduledAt ? new Date(input.scheduledAt) : undefined,
    metadata: input.metadata,
    idempotencyKey: input.idempotencyKey,
  });

  await recordEvent(task._id.toString(), orgId, 'task.created', 'user', userId, {
    title: task.title,
    priority: task.priority,
  });

  logger.info({ taskId: task._id, orgId, userId }, 'Task created');

  return toSafeTask(task, employeeName);
}

export async function getTask(
  taskId: string,
  orgId: string,
  userId: string
): Promise<SafeTask> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(taskId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid task ID');
  }

  const task = await TaskModel.findOne({ _id: taskId, organizationId: orgId });
  if (!task) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Task not found');
  }

  let employeeName: string | undefined;
  if (task.assignedEmployeeId) {
    const emp = await EmployeeModel.findById(task.assignedEmployeeId).select('name');
    employeeName = emp?.name;
  }

  return toSafeTask(task, employeeName);
}

export async function listTasks(
  orgId: string,
  userId: string,
  filter: TaskFilter
): Promise<{ tasks: SafeTask[]; total: number }> {
  await verifyOrgAccess(userId, orgId);

  const query: Record<string, unknown> = { organizationId: orgId };
  if (filter.status) query.status = filter.status;
  if (filter.priority) query.priority = filter.priority;
  if (filter.assignedEmployeeId) query.assignedEmployeeId = filter.assignedEmployeeId;
  if (filter.search) {
    query.$or = [
      { title: { $regex: filter.search, $options: 'i' } },
      { description: { $regex: filter.search, $options: 'i' } },
    ];
  }

  const skip = (filter.page - 1) * filter.limit;
  const sortDir = filter.sortOrder === 'asc' ? 1 : -1;
  const sortField: Record<string, 1 | -1> = { [filter.sortBy]: sortDir };

  const [tasks, total] = await Promise.all([
    TaskModel.find(query).sort(sortField).skip(skip).limit(filter.limit),
    TaskModel.countDocuments(query),
  ]);

  // Batch-resolve employee names
  const employeeIds = tasks.map((t) => t.assignedEmployeeId).filter(Boolean);
  const employees = employeeIds.length > 0
    ? await EmployeeModel.find({ _id: { $in: employeeIds } }).select('name')
    : [];
  const nameMap = new Map(employees.map((e) => [e._id.toString(), e.name]));

  return {
    tasks: tasks.map((t) => toSafeTask(t, t.assignedEmployeeId ? nameMap.get(t.assignedEmployeeId.toString()) : undefined)),
    total,
  };
}

export async function updateTask(
  taskId: string,
  orgId: string,
  userId: string,
  input: UpdateTaskInput
): Promise<SafeTask> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(taskId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid task ID');
  }

  const task = await TaskModel.findOne({ _id: taskId, organizationId: orgId });
  if (!task) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Task not found');
  }

  // Only allow editing draft/pending tasks
  if (!['draft', 'pending'].includes(task.status)) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `Cannot edit task in '${task.status}' status`);
  }

  if (input.title !== undefined) task.title = input.title.trim();
  if (input.description !== undefined) task.description = input.description.trim();
  if (input.priority !== undefined) task.priority = input.priority;
  if (input.metadata !== undefined) task.metadata = input.metadata;

  await task.save();

  await recordEvent(taskId, orgId, 'task.updated', 'user', userId, { changes: Object.keys(input) });

  logger.info({ taskId, orgId, userId }, 'Task updated');

  return toSafeTask(task);
}

// =============================================================================
// Assignment
// =============================================================================

export async function assignEmployee(
  taskId: string,
  orgId: string,
  userId: string,
  employeeId: string
): Promise<SafeTask> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(taskId) || !mongoose.Types.ObjectId.isValid(employeeId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid ID format');
  }

  const task = await TaskModel.findOne({ _id: taskId, organizationId: orgId });
  if (!task) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Task not found');
  }

  // Cannot assign to terminal tasks
  if (['completed', 'cancelled'].includes(task.status)) {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, `Cannot assign employee to '${task.status}' task`);
  }

  // Validate employee belongs to same org and is active
  const employee = await EmployeeModel.findOne({ _id: employeeId, organizationId: orgId });
  if (!employee) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Employee not found in this organization');
  }
  if (employee.status !== 'active') {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, `Employee '${employee.name}' is not active`);
  }

  task.assignedEmployeeId = new mongoose.Types.ObjectId(employeeId);
  await task.save();

  await recordEvent(taskId, orgId, 'task.assigned', 'user', userId, {
    employeeId,
    employeeName: employee.name,
  });

  logger.info({ taskId, orgId, employeeId, userId }, 'Employee assigned to task');

  return toSafeTask(task, employee.name);
}

// =============================================================================
// Priority Change
// =============================================================================

export async function changePriority(
  taskId: string,
  orgId: string,
  userId: string,
  priority: string
): Promise<SafeTask> {
  await verifyOrgAccess(userId, orgId);

  const validPriorities = ['low', 'normal', 'high', 'urgent'];
  if (!validPriorities.includes(priority)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid priority value');
  }

  const task = await TaskModel.findOneAndUpdate(
    { _id: taskId, organizationId: orgId },
    { $set: { priority } },
    { new: true }
  );

  if (!task) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Task not found');
  }

  return toSafeTask(task);
}

// =============================================================================
// Queue (submit for execution)
// =============================================================================

/**
 * Move a task into the `queued` state so the worker can claim it.
 * Idempotent when the task is already queued.
 * Records the state-machine transitions with events.
 */
export async function queueTask(
  taskId: string,
  orgId: string,
  userId: string
): Promise<SafeTask> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(taskId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid task ID');
  }

  const task = await TaskModel.findOne({ _id: taskId, organizationId: orgId });
  if (!task) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Task not found');
  }

  if (task.status === 'queued') {
    return toSafeTask(task);
  }

  if (task.status === 'running') {
    throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, 'Task is already running');
  }

  if (!['draft', 'pending', 'waiting_for_input'].includes(task.status)) {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `Cannot queue task in '${task.status}' status`
    );
  }

  if (!task.assignedEmployeeId) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      'Assign an employee before queuing this task for execution'
    );
  }

  const employee = await EmployeeModel.findOne({
    _id: task.assignedEmployeeId,
    organizationId: orgId,
  });
  if (!employee || employee.status !== 'active') {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      'The assigned employee is not active and cannot execute tasks'
    );
  }

  // Walk the state machine explicitly so every transition stays auditable.
  if (task.status === 'draft') {
    task.status = 'pending';
    await task.save();
    await recordEvent(taskId, orgId, 'task.updated', 'user', userId, {
      transition: 'draft->pending',
    });
  }

  task.status = 'queued';
  await task.save();
  await recordEvent(taskId, orgId, 'task.queued', 'user', userId, {
    employeeId: employee._id.toString(),
  });

  logger.info({ taskId, orgId, userId }, 'Task queued for execution');

  return toSafeTask(task, employee.name);
}

// =============================================================================
// Cancel
// =============================================================================

export async function cancelTask(
  taskId: string,
  orgId: string,
  userId: string
): Promise<SafeTask> {
  await verifyOrgAccess(userId, orgId);

  const task = await TaskModel.findOne({ _id: taskId, organizationId: orgId });
  if (!task) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Task not found');
  }

  // Atomic: only a task still in a cancellable state may be cancelled. This
  // prevents a racing completion/failure from being overwritten.
  const cancelledTask = await TaskModel.findOneAndUpdate(
    {
      _id: task._id,
      organizationId: orgId,
      status: { $in: allowedSourceStates('cancelled') },
    },
    { $set: { status: 'cancelled', cancelledAt: new Date() } },
    { new: true }
  );

  if (!cancelledTask) {
    const current = await TaskModel.findById(task._id).select('status').lean();
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `Cannot cancel task in '${current?.status ?? 'unknown'}' status`
    );
  }

  // A task waiting for a human no longer has anything to approve.
  await ApprovalModel.updateMany(
    { taskId: task._id, organizationId: orgId, status: 'pending' },
    { $set: { status: 'cancelled', decidedAt: new Date(), decisionNote: 'Task cancelled' } }
  );

  await recordEvent(taskId, orgId, 'task.cancelled', 'user', userId);

  logger.info({ taskId, orgId, userId }, 'Task cancelled');

  return toSafeTask(cancelledTask);
}

// =============================================================================
// Retry
// =============================================================================

export async function retryTask(
  taskId: string,
  orgId: string,
  userId: string
): Promise<SafeTask> {
  await verifyOrgAccess(userId, orgId);

  const task = await TaskModel.findOne({ _id: taskId, organizationId: orgId });
  if (!task) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Task not found');
  }

  if (task.status !== 'failed') {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `Only failed tasks can be retried (current: '${task.status}')`
    );
  }

  task.status = 'pending';
  task.error = undefined;
  task.result = undefined;
  task.progress = undefined;
  task.startedAt = undefined;
  task.completedAt = undefined;
  task.failedAt = undefined;
  await task.save();

  await recordEvent(taskId, orgId, 'task.retried', 'user', userId);

  logger.info({ taskId, orgId, userId }, 'Task retried');

  return toSafeTask(task);
}

// =============================================================================
// Delete
// =============================================================================

export async function deleteTask(
  taskId: string,
  orgId: string,
  userId: string
): Promise<void> {
  await verifyOrgAccess(userId, orgId);

  const task = await TaskModel.findOne({ _id: taskId, organizationId: orgId });
  if (!task) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Task not found');
  }

  // Only allow deleting draft or cancelled tasks
  if (!['draft', 'cancelled'].includes(task.status)) {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `Cannot delete task in '${task.status}' status. Cancel it first.`
    );
  }

  await TaskModel.deleteOne({ _id: taskId, organizationId: orgId });
  await TaskEventModel.deleteMany({ taskId, organizationId: orgId });

  logger.info({ taskId, orgId, userId }, 'Task deleted');
}

// =============================================================================
// Execution Inspector — Task → Session → Step → Receipt → Approval
// =============================================================================

export interface TaskExecutionView {
  taskId: string;
  sessions: Array<{
    id: string;
    employeeId: string;
    employeeVersion: number;
    status: string;
    currentStep: number;
    startedAt: string;
    completedAt?: string;
    lastActivityAt: string;
  }>;
  steps: Array<{
    id: string;
    stepNumber: number;
    stepType: string;
    status: string;
    startedAt: string;
    completedAt: string;
    error?: string;
    input?: Record<string, unknown>;
    output?: Record<string, unknown>;
  }>;
  receipts: Array<{
    id: string;
    toolName: string;
    toolVersion: string;
    status: string;
    startedAt: string;
    completedAt?: string;
    errorCode?: string;
  }>;
  approvals: Array<{
    id: string;
    toolName: string;
    riskLevel: string;
    status: string;
    requestedAt: string;
    decidedAt?: string;
    expiresAt: string;
  }>;
}

/**
 * Load the execution trail for a task, strictly scoped to one organization.
 * Only data that is safe for the UI is returned (no prompts, no credentials).
 */
export async function getTaskExecution(
  taskId: string,
  orgId: string,
  userId: string
): Promise<TaskExecutionView> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(taskId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid task ID');
  }

  const task = await TaskModel.findOne({ _id: taskId, organizationId: orgId }).select('_id').lean();
  if (!task) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Task not found');
  }

  const [sessions, steps, receipts, approvals] = await Promise.all([
    AgentSessionModel.find({ taskId, organizationId: orgId }).sort({ startedAt: 1 }).lean(),
    AgentExecutionStepModel.find({ taskId, organizationId: orgId })
      .sort({ stepNumber: 1, startedAt: 1 })
      .limit(500)
      .lean(),
    ToolExecutionReceiptModel.find({ taskId, organizationId: orgId })
      .sort({ startedAt: 1 })
      .limit(200)
      .lean(),
    ApprovalModel.find({ taskId, organizationId: orgId }).sort({ requestedAt: 1 }).lean(),
  ]);

  return {
    taskId,
    sessions: sessions.map((s) => ({
      id: s._id.toString(),
      employeeId: s.employeeId.toString(),
      employeeVersion: s.employeeVersion,
      status: s.status,
      currentStep: s.currentStep,
      startedAt: s.startedAt.toISOString(),
      ...(s.completedAt ? { completedAt: s.completedAt.toISOString() } : {}),
      lastActivityAt: s.lastActivityAt.toISOString(),
    })),
    steps: steps.map((s) => ({
      id: s._id.toString(),
      stepNumber: s.stepNumber,
      stepType: s.stepType,
      status: s.status,
      startedAt: s.startedAt.toISOString(),
      completedAt: s.completedAt.toISOString(),
      ...(s.error ? { error: s.error } : {}),
      ...(s.input ? { input: s.input } : {}),
      ...(s.output ? { output: s.output } : {}),
    })),
    receipts: receipts.map((r) => ({
      id: r._id.toString(),
      toolName: r.toolName,
      toolVersion: r.toolVersion,
      status: r.status,
      startedAt: r.startedAt.toISOString(),
      ...(r.completedAt ? { completedAt: r.completedAt.toISOString() } : {}),
      ...(r.errorCode ? { errorCode: r.errorCode } : {}),
    })),
    approvals: approvals.map((a) => ({
      id: a._id.toString(),
      toolName: a.toolName,
      riskLevel: a.riskLevel,
      status: a.status,
      requestedAt: a.requestedAt.toISOString(),
      ...(a.decidedAt ? { decidedAt: a.decidedAt.toISOString() } : {}),
      expiresAt: a.expiresAt.toISOString(),
    })),
  };
}

// =============================================================================
// Task Event History
// =============================================================================

export async function getTaskEvents(
  taskId: string,
  orgId: string,
  userId: string
): Promise<SafeTaskEvent[]> {
  await verifyOrgAccess(userId, orgId);

  if (!mongoose.Types.ObjectId.isValid(taskId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid task ID');
  }

  // Verify task belongs to org
  const task = await TaskModel.findOne({ _id: taskId, organizationId: orgId }).select('_id');
  if (!task) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Task not found');
  }

  const events = await TaskEventModel.find({ taskId, organizationId: orgId })
    .sort({ timestamp: 1 });

  return events.map((e) => ({
    id: e._id.toString(),
    taskId: e.taskId.toString(),
    eventType: e.eventType,
    timestamp: e.timestamp.toISOString(),
    actorType: e.actorType,
    actorId: e.actorId?.toString(),
    payload: e.payload,
  }));
}

// =============================================================================
// Statistics
// =============================================================================

export async function getTaskStatistics(
  orgId: string,
  userId: string
): Promise<TaskStatistics> {
  await verifyOrgAccess(userId, orgId);

  const [byStatus, byPriority, recentCompleted, recentFailed] = await Promise.all([
    TaskModel.aggregate([
      { $match: { organizationId: new mongoose.Types.ObjectId(orgId) } },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]),
    TaskModel.aggregate([
      { $match: { organizationId: new mongoose.Types.ObjectId(orgId) } },
      { $group: { _id: '$priority', count: { $sum: 1 } } },
    ]),
    TaskModel.countDocuments({
      organizationId: orgId,
      status: 'completed',
      completedAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
    }),
    TaskModel.countDocuments({
      organizationId: orgId,
      status: 'failed',
      failedAt: { $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
    }),
  ]);

  const statusMap: Record<string, number> = {};
  for (const s of byStatus) statusMap[s._id] = s.count;

  const priorityMap: Record<string, number> = {};
  for (const p of byPriority) priorityMap[p._id] = p.count;

  const total = Object.values(statusMap).reduce((a, b) => a + b, 0);

  return {
    total,
    byStatus: statusMap as any,
    byPriority: priorityMap as any,
    recentCompleted,
    recentFailed,
  };
}

// =============================================================================
// Internal Status Transition (for Phase 2.5 runtime)
// =============================================================================

/**
 * Transition task status — used internally by the runtime.
 * Validates against the state machine. Records an event.
 */
export async function transitionTaskStatus(
  taskId: string,
  orgId: string,
  newStatus: TaskStatus,
  actorType: 'user' | 'system' | 'employee',
  actorId?: string,
  extra?: { error?: string; result?: Record<string, unknown>; progress?: number }
): Promise<void> {
  const task = await TaskModel.findOne({ _id: taskId, organizationId: orgId });
  if (!task) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Task not found');
  }

  if (!isValidTransition(task.status, newStatus)) {
    throw new AppError(
      ERROR_CODES.INVALID_STATE_TRANSITION,
      `Cannot transition from '${task.status}' to '${newStatus}'`
    );
  }

  task.status = newStatus;

  // Set timestamps based on new status
  const now = new Date();
  if (newStatus === 'running') task.startedAt = now;
  if (newStatus === 'completed') task.completedAt = now;
  if (newStatus === 'failed') { task.failedAt = now; if (extra?.error) task.error = extra.error; }
  if (newStatus === 'cancelled') task.cancelledAt = now;
  if (extra?.result) task.result = extra.result;
  if (extra?.progress !== undefined) task.progress = extra.progress;

  await task.save();

  const eventTypeMap: Partial<Record<TaskStatus, string>> = {
    queued: 'task.queued',
    running: 'task.started',
    waiting_for_input: 'task.waiting_for_input',
    completed: 'task.completed',
    failed: 'task.failed',
    cancelled: 'task.cancelled',
  };

  const eventType = eventTypeMap[newStatus];
  if (eventType) {
    await recordEvent(taskId, orgId, eventType, actorType, actorId, extra as any);
  }
}
