// =============================================================================
// Approval Routes — Human Authorization Inbox
// =============================================================================

import { Router, Request, Response, NextFunction, type Router as RouterType } from 'express';
import { z } from 'zod';
import { ERROR_CODES } from '@ai-coworker/shared';
import { requireAuth, requireOrgRole } from '../middleware/auth.middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { requireActiveSession } from '../middleware/session-guard.middleware.js';
import { approvalDecisionRateLimit } from '../lib/rate-limit.js';
import { recordAuditEvent } from '../services/audit.service.js';
import { approvalDecisions } from '../observability/metrics.js';
import { isValidObjectId } from '../services/auth.service.js';
import {
  listApprovals,
  getApproval,
  approveRequest,
  rejectRequest,
  countPending,
} from '../services/approval.service.js';

export const approvalRouter: RouterType = Router();

approvalRouter.use(requireAuth);

const DecisionSchema = z.object({ note: z.string().max(2000).optional() }).default({});

/** GET /organizations/:orgId/approvals */
approvalRouter.get('/organizations/:orgId/approvals', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.orgId!;
    if (!isValidObjectId(orgId)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');

    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);

    const result = await listApprovals(orgId, req.user!.id, {
      ...(typeof req.query.status === 'string' ? { status: req.query.status } : {}),
      ...(typeof req.query.taskId === 'string' ? { taskId: req.query.taskId } : {}),
      page,
      limit,
    });

    res.json({
      success: true,
      data: result.approvals,
      pagination: {
        page,
        limit,
        total: result.total,
        totalPages: Math.ceil(result.total / limit),
        hasNext: page * limit < result.total,
        hasPrev: page > 1,
      },
      meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
    });
  } catch (error) { next(error); }
});

/** GET /organizations/:orgId/approvals/pending-count */
approvalRouter.get(
  '/organizations/:orgId/approvals/pending-count',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = req.params.orgId!;
      if (!isValidObjectId(orgId)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');

      const count = await countPending(orgId, req.user!.id);

      res.json({
        success: true,
        data: { pending: count },
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);

/** GET /organizations/:orgId/approvals/:approvalId */
approvalRouter.get(
  '/organizations/:orgId/approvals/:approvalId',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, approvalId } = req.params;
      const approval = await getApproval(approvalId!, orgId!, req.user!.id);

      res.json({
        success: true,
        data: approval,
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);

/**
 * POST /organizations/:orgId/approvals/:approvalId/approve
 * Only owners/admins may authorize high-risk actions.
 */
approvalRouter.post(
  '/organizations/:orgId/approvals/:approvalId/approve',
  requireOrgRole('owner', 'admin'),
  requireActiveSession,
  approvalDecisionRateLimit,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, approvalId } = req.params;
      const { note } = DecisionSchema.parse(req.body ?? {});

      const result = await approveRequest(approvalId!, orgId!, req.user!.id, note);
      approvalDecisions.inc({ decision: 'approved' });

      await recordAuditEvent({
        action: 'approval.approved',
        userId: req.user!.id,
        organizationId: orgId!,
        targetType: 'approval',
        targetId: approvalId!,
        metadata: {
          taskId: String((result.approval as { taskId?: unknown }).taskId ?? ''),
          tool: (result.approval as { toolName?: string }).toolName,
          requestId: req.correlationId,
        },
        ...(req.ip ? { ip: req.ip } : {}),
      });

      res.json({
        success: true,
        data: result,
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);

/** POST /organizations/:orgId/approvals/:approvalId/reject */
approvalRouter.post(
  '/organizations/:orgId/approvals/:approvalId/reject',
  requireOrgRole('owner', 'admin'),
  requireActiveSession,
  approvalDecisionRateLimit,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { orgId, approvalId } = req.params;
      const { note } = DecisionSchema.parse(req.body ?? {});

      const result = await rejectRequest(approvalId!, orgId!, req.user!.id, note);
      approvalDecisions.inc({ decision: 'rejected' });

      await recordAuditEvent({
        action: 'approval.rejected',
        userId: req.user!.id,
        organizationId: orgId!,
        targetType: 'approval',
        targetId: approvalId!,
        metadata: {
          taskId: String((result.approval as { taskId?: unknown }).taskId ?? ''),
          tool: (result.approval as { toolName?: string }).toolName,
          requestId: req.correlationId,
        },
        ...(req.ip ? { ip: req.ip } : {}),
      });

      res.json({
        success: true,
        data: result,
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);
