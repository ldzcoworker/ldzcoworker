// =============================================================================
// Audit Query API (P29-1b)
// =============================================================================
// Organization-scoped, admin-only, paginated. User-global security events are
// visible only when their organizationId matches the requested organization.

import { Router, Request, Response, NextFunction, type Router as RouterType } from 'express';
import { AuditLogModel } from '@ai-coworker/database';
import { getEnvConfig } from '@ai-coworker/config';
import { ERROR_CODES } from '@ai-coworker/shared';
import { requireAuth, requireOrgRole } from '../middleware/auth.middleware.js';
import { requireActiveSession } from '../middleware/session-guard.middleware.js';
import { AppError } from '../middleware/error-handler.js';

export const auditRouter: RouterType = Router();

auditRouter.use(requireAuth);

const ACTION_PATTERN = /^[a-z0-9._-]{1,100}$/i;

/** GET /organizations/:orgId/audit?action=&from=&to=&page=&limit= */
auditRouter.get(
  '/organizations/:orgId/audit',
  requireActiveSession,
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = req.params.orgId!;
      const config = getEnvConfig();

      const page = Math.max(1, Number.parseInt(String(req.query.page ?? '1'), 10) || 1);
      const maxPageSize = config.AUDIT_QUERY_MAX_PAGE_SIZE;
      const limit = Math.min(
        Math.max(1, Number.parseInt(String(req.query.limit ?? '20'), 10) || 20),
        maxPageSize
      );

      const action = typeof req.query.action === 'string' ? req.query.action : undefined;
      if (action && !ACTION_PATTERN.test(action)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid action filter');
      }

      const from = typeof req.query.from === 'string' ? new Date(req.query.from) : undefined;
      const to = typeof req.query.to === 'string' ? new Date(req.query.to) : undefined;
      if (from && Number.isNaN(from.getTime())) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid from date');
      }
      if (to && Number.isNaN(to.getTime())) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid to date');
      }

      const filter: Record<string, unknown> = { organizationId: orgId };
      if (action) filter.action = action;
      if (from || to) {
        filter.createdAt = {
          ...(from ? { $gte: from } : {}),
          ...(to ? { $lte: to } : {}),
        };
      }

      const [total, rows] = await Promise.all([
        AuditLogModel.countDocuments(filter),
        AuditLogModel.find(filter)
          .sort({ createdAt: -1, _id: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
      ]);

      res.json({
        success: true,
        data: rows.map((row) => ({
          id: row._id.toString(),
          action: row.action,
          userId: row.userId?.toString(),
          organizationId: row.organizationId?.toString(),
          targetType: row.targetType,
          targetId: row.targetId,
          metadata: row.metadata ?? {},
          ip: row.ip,
          userAgent: row.userAgent,
          createdAt: row.createdAt.toISOString(),
        })),
        pagination: {
          page,
          limit,
          total,
          totalPages: Math.ceil(total / limit),
          hasNext: page * limit < total,
          hasPrev: page > 1,
        },
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) {
      next(error);
    }
  }
);
