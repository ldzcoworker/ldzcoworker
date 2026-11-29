// =============================================================================
// Operations API (P29-2) — Read-only operational visibility
// =============================================================================
// Organization-scoped, admin-only. No task/approval/receipt mutations, no
// execution-generation changes. Global infrastructure data is limited to
// callers who are owners/admins of the organization being queried.

import { Router, Request, Response, NextFunction, type Router as RouterType } from 'express';
import mongoose from 'mongoose';
import {
  TaskModel,
  TaskEventModel,
  AgentExecutionStepModel,
  ApprovalModel,
  ToolExecutionReceiptModel,
  WorkerHeartbeatModel,
} from '@ai-coworker/database';
import { getEnvConfig } from '@ai-coworker/config';
import { ERROR_CODES } from '@ai-coworker/shared';
import { requireAuth, requireOrgRole } from '../middleware/auth.middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { getQueueCounts } from '../lib/queue.js';

export const operationsRouter: RouterType = Router();

operationsRouter.use(requireAuth);

function orgObjectId(orgId: string): mongoose.Types.ObjectId {
  if (!mongoose.isValidObjectId(orgId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');
  }
  return new mongoose.Types.ObjectId(orgId);
}

const TIMELINE_PAYLOAD_KEYS = new Set([
  'status',
  'tool',
  'toolName',
  'approvalId',
  'stepsUsed',
  'durationMs',
  'error',
  'reason',
  'limitType',
]);

function sanitizeTimelinePayload(
  payload: Record<string, unknown> | undefined
): Record<string, unknown> {
  if (!payload) return {};
  const result: Record<string, unknown> = {};
  for (const key of TIMELINE_PAYLOAD_KEYS) {
    const value = payload[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'object') continue;
    result[key] = typeof value === 'string' ? value.slice(0, 240) : value;
  }
  return result;
}

/** GET /organizations/:orgId/operations/overview */
operationsRouter.get(
  '/organizations/:orgId/operations/overview',
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = orgObjectId(req.params.orgId!);
      const config = getEnvConfig();
      const staleCutoff = new Date(Date.now() - config.WORKER_HEARTBEAT_STALE_MS);

      const [statusCounts, pendingApprovals, uncertainReceipts, workers, counts] =
        await Promise.all([
          TaskModel.aggregate<{ _id: string; count: number }>([
            { $match: { organizationId: orgId } },
            { $group: { _id: '$status', count: { $sum: 1 } } },
          ]),
          ApprovalModel.countDocuments({ organizationId: orgId, status: 'pending' }),
          ToolExecutionReceiptModel.countDocuments({
            organizationId: orgId,
            $or: [{ status: 'interrupted' }, { uncertain: true }],
          }),
          WorkerHeartbeatModel.find({
            status: { $in: ['starting', 'ready', 'draining'] },
          })
            .sort({ lastHeartbeatAt: -1 })
            .lean(),
          getQueueCounts(),
        ]);

      const tasksByStatus: Record<string, number> = {};
      for (const row of statusCounts) tasksByStatus[row._id] = row.count;

      res.json({
        success: true,
        data: {
          tasks: {
            byStatus: tasksByStatus,
            active: (tasksByStatus.running ?? 0) + (tasksByStatus.queued ?? 0),
            failed: tasksByStatus.failed ?? 0,
          },
          pendingApprovals,
          uncertainReceipts,
          workers: {
            total: workers.length,
            live: workers.filter((w) => w.lastHeartbeatAt >= staleCutoff).length,
            stale: workers.filter((w) => w.lastHeartbeatAt < staleCutoff).length,
          },
          queue: counts,
          recoveryWarnings: uncertainReceipts,
        },
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) {
      next(error);
    }
  }
);

/** GET /organizations/:orgId/operations/queues */
operationsRouter.get(
  '/organizations/:orgId/operations/queues',
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      orgObjectId(req.params.orgId!);
      const counts = await getQueueCounts();
      res.json({
        success: true,
        data: { queue: 'agent-execution', counts },
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) {
      next(error);
    }
  }
);

/** GET /organizations/:orgId/operations/workers */
operationsRouter.get(
  '/organizations/:orgId/operations/workers',
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      orgObjectId(req.params.orgId!);
      const config = getEnvConfig();
      const now = Date.now();
      const workers = await WorkerHeartbeatModel.find({})
        .sort({ lastHeartbeatAt: -1 })
        .limit(200)
        .lean();

      res.json({
        success: true,
        data: workers.map((worker) => {
          const ageMs = now - worker.lastHeartbeatAt.getTime();
          return {
            workerId: worker.workerId,
            status: worker.status,
            activeJobs: worker.activeJobs,
            concurrency: worker.concurrency,
            startedAt: worker.startedAt.toISOString(),
            lastHeartbeatAt: worker.lastHeartbeatAt.toISOString(),
            heartbeatAgeSeconds: Math.round(ageMs / 1000),
            alive:
              worker.status !== 'stopped' && ageMs <= config.WORKER_HEARTBEAT_STALE_MS,
          };
        }),
        meta: {
          requestId: req.correlationId,
          timestamp: new Date().toISOString(),
          staleAfterMs: config.WORKER_HEARTBEAT_STALE_MS,
        },
      });
    } catch (error) {
      next(error);
    }
  }
);

/** GET /organizations/:orgId/operations/tasks/:taskId/timeline */
operationsRouter.get(
  '/organizations/:orgId/operations/tasks/:taskId/timeline',
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = orgObjectId(req.params.orgId!);
      const { taskId } = req.params;
      if (!mongoose.isValidObjectId(taskId)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid task ID');
      }
      const taskOid = new mongoose.Types.ObjectId(taskId);

      const task = await TaskModel.findOne({ _id: taskOid, organizationId: orgId })
        .select('status executionGeneration assignedEmployeeId createdAt startedAt completedAt')
        .lean();
      if (!task) throw new AppError(ERROR_CODES.NOT_FOUND, 'Task not found');

      const [events, steps, approvals, receipts] = await Promise.all([
        TaskEventModel.find({ taskId: taskOid, organizationId: orgId })
          .sort({ timestamp: 1 })
          .limit(500)
          .lean(),
        AgentExecutionStepModel.find({ taskId: taskOid, organizationId: orgId })
          .sort({ startedAt: 1 })
          .limit(500)
          .lean(),
        ApprovalModel.find({ taskId: taskOid, organizationId: orgId })
          .sort({ requestedAt: 1 })
          .limit(200)
          .lean(),
        ToolExecutionReceiptModel.find({ taskId: taskOid, organizationId: orgId })
          .sort({ startedAt: 1 })
          .limit(500)
          .lean(),
      ]);

      const entries = [
        ...events.map((event) => ({
          at: event.timestamp.toISOString(),
          kind: 'task_event',
          observed: true,
          summary: event.eventType,
          status: (event.payload?.status as string | undefined) ?? undefined,
          actorType: event.actorType,
          payload: sanitizeTimelinePayload(event.payload),
        })),
        ...steps.map((step) => ({
          at: step.startedAt.toISOString(),
          kind: 'agent_step',
          observed: true,
          summary: `${step.stepType} step ${step.stepNumber} (${step.status})`,
          status: step.status,
          durationMs: Math.max(0, step.completedAt.getTime() - step.startedAt.getTime()),
          tool: (step as { toolName?: string }).toolName,
        })),
        ...approvals.map((approval) => ({
          at: approval.requestedAt.toISOString(),
          kind: 'approval',
          observed: true,
          summary: `approval ${approval.status}`,
          status: approval.status,
          tool: approval.toolName,
          riskLevel: approval.riskLevel,
          ...(approval.decidedAt ? { decidedAt: approval.decidedAt.toISOString() } : {}),
        })),
        ...receipts.map((receipt) => ({
          at: receipt.startedAt.toISOString(),
          kind: 'tool_receipt',
          observed: true,
          summary: `tool ${receipt.toolName} (${receipt.status}${receipt.uncertain ? ', uncertain' : ''})`,
          status: receipt.status,
          tool: receipt.toolName,
          uncertain: receipt.uncertain === true,
          ...(receipt.errorCode ? { errorCode: receipt.errorCode } : {}),
          ...(receipt.completedAt ? { completedAt: receipt.completedAt.toISOString() } : {}),
        })),
      ]
        .sort((a, b) => a.at.localeCompare(b.at))
        .slice(-getEnvConfig().OPERATIONS_MAX_TIMELINE_ITEMS);

      res.json({
        success: true,
        data: {
          task: {
            id: task._id.toString(),
            status: task.status,
            executionGeneration: task.executionGeneration,
            assignedEmployeeId: task.assignedEmployeeId?.toString(),
            createdAt: task.createdAt?.toISOString(),
            startedAt: task.startedAt?.toISOString(),
            completedAt: task.completedAt?.toISOString(),
          },
          // Status above is authoritative; timeline entries are observed records.
          timeline: entries,
          uncertain: receipts.some((receipt) => receipt.uncertain === true),
        },
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) {
      next(error);
    }
  }
);

/** GET /organizations/:orgId/operations/tasks/:taskId/receipts */
operationsRouter.get(
  '/organizations/:orgId/operations/tasks/:taskId/receipts',
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = orgObjectId(req.params.orgId!);
      const { taskId } = req.params;
      if (!mongoose.isValidObjectId(taskId)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid task ID');
      }
      const taskOid = new mongoose.Types.ObjectId(taskId);

      const exists = await TaskModel.exists({ _id: taskOid, organizationId: orgId });
      if (!exists) throw new AppError(ERROR_CODES.NOT_FOUND, 'Task not found');

      const receipts = await ToolExecutionReceiptModel.find({
        taskId: taskOid,
        organizationId: orgId,
      })
        .sort({ startedAt: 1 })
        .limit(500)
        .lean();

      res.json({
        success: true,
        // Output previews and argument payloads are intentionally excluded.
        data: receipts.map((receipt) => ({
          receiptId: receipt._id.toString(),
          toolName: receipt.toolName,
          toolVersion: receipt.toolVersion,
          status: receipt.status,
          uncertain: receipt.uncertain === true,
          errorCode: receipt.errorCode,
          retryCount: receipt.retryCount,
          executionGeneration: receipt.executionGeneration,
          startedAt: receipt.startedAt.toISOString(),
          completedAt: receipt.completedAt?.toISOString(),
        })),
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) {
      next(error);
    }
  }
);
