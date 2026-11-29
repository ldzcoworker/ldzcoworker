// =============================================================================
// Task Routes — CRUD + Lifecycle Operations
// =============================================================================

import { Router, Request, Response, NextFunction, type Router as RouterType } from 'express';
import {
  CreateTaskInputSchema,
  UpdateTaskInputSchema,
  AssignEmployeeInputSchema,
  TaskFilterSchema,
} from '@ai-coworker/shared';
import { ERROR_CODES } from '@ai-coworker/shared';
import { requireAuth, requireOrgRole } from '../middleware/auth.middleware.js';
import { taskMutationRateLimit } from '../lib/rate-limit.js';
import { AppError } from '../middleware/error-handler.js';
import { isValidObjectId } from '../services/auth.service.js';
import {
  createTask,
  getTask,
  getTaskExecution,
  listTasks,
  updateTask,
  assignEmployee,
  queueTask,
  cancelTask,
  retryTask,
  deleteTask,
  getTaskEvents,
  getTaskStatistics,
} from '../services/task.service.js';
import { enqueueTaskExecution } from '../lib/queue.js';
import { publishEvent, buildEvent } from '../realtime/publish.js';

export const taskRouter: RouterType = Router();

taskRouter.use(requireAuth);

/**
 * GET /organizations/:orgId/tasks - List tasks with filtering/pagination
 */
taskRouter.get('/organizations/:orgId/tasks', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.orgId!;
    if (!isValidObjectId(orgId)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');

    const filter = TaskFilterSchema.parse(req.query);
    const result = await listTasks(orgId, req.user!.id, filter);

    res.json({
      success: true,
      data: result.tasks,
      pagination: {
        page: filter.page,
        limit: filter.limit,
        total: result.total,
        totalPages: Math.ceil(result.total / filter.limit),
        hasNext: filter.page * filter.limit < result.total,
        hasPrev: filter.page > 1,
      },
      meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
    });
  } catch (error) { next(error); }
});

/**
 * GET /organizations/:orgId/tasks/statistics - Task statistics
 */
taskRouter.get('/organizations/:orgId/tasks/statistics', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.orgId!;
    if (!isValidObjectId(orgId)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');

    const stats = await getTaskStatistics(orgId, req.user!.id);

    res.json({
      success: true,
      data: stats,
      meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
    });
  } catch (error) { next(error); }
});

/**
 * POST /organizations/:orgId/tasks - Create task
 */
taskRouter.post(
  '/organizations/:orgId/tasks',
  requireOrgRole('owner', 'admin', 'member'),
  taskMutationRateLimit,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = req.params.orgId!;
      if (!isValidObjectId(orgId)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');

      const input = CreateTaskInputSchema.parse(req.body);
      const task = await createTask(orgId, req.user!.id, input);

      // Realtime: notify organization members immediately.
      await publishEvent(
        buildEvent('task.created', orgId, {
          taskId: task.id,
          ...(task.assignedEmployeeId ? { employeeId: task.assignedEmployeeId } : {}),
          data: { title: task.title, status: task.status, priority: task.priority },
        })
      );

      // Immediate execution: queue right away when an employee is assigned.
      let queued = task;
      if (task.executionMode === 'immediate' && task.assignedEmployeeId) {
        try {
          queued = await queueTask(task.id, orgId, req.user!.id);
          await enqueueTaskExecution({
            taskId: queued.id,
            organizationId: orgId,
            requestedAt: new Date().toISOString(),
            ...(req.correlationId ? { correlationId: req.correlationId } : {}),
          });
        } catch (queueError) {
          // Task creation succeeded; surface the queue failure without rolling back.
          req.log?.warn({ err: queueError, taskId: task.id }, 'Failed to enqueue task');
        }
      }

      res.status(201).json({
        success: true,
        data: queued,
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);

/**
 * GET /organizations/:orgId/tasks/:taskId - Get task details
 */
taskRouter.get('/organizations/:orgId/tasks/:taskId', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId, taskId } = req.params;
    const task = await getTask(taskId!, orgId!, req.user!.id);

    res.json({
      success: true,
      data: task,
      meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
    });
  } catch (error) { next(error); }
});

/**
 * PATCH /organizations/:orgId/tasks/:taskId - Update task (draft/pending only)
 */
taskRouter.patch(
  '/organizations/:orgId/tasks/:taskId',
  requireOrgRole('owner', 'admin', 'member'),
  taskMutationRateLimit,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, taskId } = req.params;
      const input = UpdateTaskInputSchema.parse(req.body);
      const task = await updateTask(taskId!, orgId!, req.user!.id, input);

      res.json({
        success: true,
        data: task,
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);

/**
 * POST /organizations/:orgId/tasks/:taskId/assign - Assign employee
 */
taskRouter.post(
  '/organizations/:orgId/tasks/:taskId/assign',
  requireOrgRole('owner', 'admin'),
  taskMutationRateLimit,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, taskId } = req.params;
      const { employeeId } = AssignEmployeeInputSchema.parse(req.body);
      const task = await assignEmployee(taskId!, orgId!, req.user!.id, employeeId);

      res.json({
        success: true,
        data: task,
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);

/**
 * POST /organizations/:orgId/tasks/:taskId/queue - Submit task for execution
 */
taskRouter.post(
  '/organizations/:orgId/tasks/:taskId/queue',
  requireOrgRole('owner', 'admin', 'member'),
  taskMutationRateLimit,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, taskId } = req.params;
      const task = await queueTask(taskId!, orgId!, req.user!.id);

      await enqueueTaskExecution({
        taskId: task.id,
        organizationId: orgId!,
        requestedAt: new Date().toISOString(),
        ...(req.correlationId ? { correlationId: req.correlationId } : {}),
      });

      res.json({
        success: true,
        data: task,
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);

/**
 * POST /organizations/:orgId/tasks/:taskId/cancel - Cancel task
 */
taskRouter.post(
  '/organizations/:orgId/tasks/:taskId/cancel',
  requireOrgRole('owner', 'admin', 'member'),
  taskMutationRateLimit,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, taskId } = req.params;
      const task = await cancelTask(taskId!, orgId!, req.user!.id);

      res.json({
        success: true,
        data: task,
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);

/**
 * POST /organizations/:orgId/tasks/:taskId/retry - Retry failed task
 */
taskRouter.post(
  '/organizations/:orgId/tasks/:taskId/retry',
  requireOrgRole('owner', 'admin'),
  taskMutationRateLimit,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, taskId } = req.params;
      let task = await retryTask(taskId!, orgId!, req.user!.id);

      // Re-queue automatically when the task still has an active employee.
      if (task.assignedEmployeeId) {
        try {
          task = await queueTask(task.id, orgId!, req.user!.id);
          await enqueueTaskExecution({
            taskId: task.id,
            organizationId: orgId!,
            requestedAt: new Date().toISOString(),
            ...(req.correlationId ? { correlationId: req.correlationId } : {}),
          });
        } catch (queueError) {
          req.log?.warn({ err: queueError, taskId: task.id }, 'Failed to re-enqueue retried task');
        }
      }

      res.json({
        success: true,
        data: task,
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);

/**
 * DELETE /organizations/:orgId/tasks/:taskId - Delete task (draft/cancelled only)
 */
taskRouter.delete(
  '/organizations/:orgId/tasks/:taskId',
  requireOrgRole('owner', 'admin'),
  taskMutationRateLimit,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, taskId } = req.params;
      await deleteTask(taskId!, orgId!, req.user!.id);

      res.json({
        success: true,
        data: { message: 'Task deleted successfully' },
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);

/**
 * GET /organizations/:orgId/tasks/:taskId/execution - Execution inspector
 */
taskRouter.get(
  '/organizations/:orgId/tasks/:taskId/execution',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, taskId } = req.params;
      const execution = await getTaskExecution(taskId!, orgId!, req.user!.id);

      res.json({
        success: true,
        data: execution,
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);

/**
 * GET /organizations/:orgId/tasks/:taskId/events - Task event history
 */
taskRouter.get('/organizations/:orgId/tasks/:taskId/events', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { orgId, taskId } = req.params;
    const events = await getTaskEvents(taskId!, orgId!, req.user!.id);

    res.json({
      success: true,
      data: events,
      meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
    });
  } catch (error) { next(error); }
});
