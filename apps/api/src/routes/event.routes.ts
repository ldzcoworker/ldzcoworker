// =============================================================================
// Event Replay Routes — Durable Cursor Retrieval
// =============================================================================

import { Router, Request, Response, NextFunction, type Router as RouterType } from 'express';
import { z } from 'zod';
import { ERROR_CODES } from '@ai-coworker/shared';
import { listEventsAfter, getLatestSequence } from '@ai-coworker/database';
import { requireAuth, requireOrgRole } from '../middleware/auth.middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { isValidObjectId } from '../services/auth.service.js';

export const eventRouter: RouterType = Router();

eventRouter.use(requireAuth);

const QuerySchema = z.object({
  after: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

/**
 * GET /organizations/:orgId/events?after=<sequence>&limit=<n>
 * Returns durable events with sequence > `after`, oldest first.
 */
eventRouter.get(
  '/organizations/:orgId/events',
  requireOrgRole('owner', 'admin', 'member'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = req.params.orgId!;
      if (!isValidObjectId(orgId)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');
      }

      const { after, limit } = QuerySchema.parse(req.query);
      const events = await listEventsAfter(orgId, after, limit);
      const latest = await getLatestSequence(orgId);

      res.json({
        success: true,
        data: events.map((e) => ({
          id: e.eventId,
          type: e.type,
          organizationId: e.organizationId,
          sequence: e.sequence,
          timestamp: e.createdAt.toISOString(),
          ...(e.taskId ? { taskId: e.taskId } : {}),
          ...(e.sessionId ? { sessionId: e.sessionId } : {}),
          ...(e.employeeId ? { employeeId: e.employeeId } : {}),
          ...(e.payload ? { data: e.payload } : {}),
        })),
        cursor: {
          after,
          latest,
          nextAfter: events.length > 0 ? events[events.length - 1]!.sequence : after,
          hasMore: events.length === limit,
        },
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) {
      next(error);
    }
  }
);
