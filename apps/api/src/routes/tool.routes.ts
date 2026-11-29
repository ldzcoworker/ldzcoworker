// =============================================================================
// Tool Routes — Organization Tool Availability
// =============================================================================

import { Router, Request, Response, NextFunction, type Router as RouterType } from 'express';
import { z } from 'zod';
import { ERROR_CODES } from '@ai-coworker/shared';
import { requireAuth, requireOrgRole } from '../middleware/auth.middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { isValidObjectId } from '../services/auth.service.js';
import { listTools, getTool, upsertToolConfig, removeToolConfig } from '../services/tool.service.js';

export const toolRouter: RouterType = Router();

toolRouter.use(requireAuth);

const ToolConfigSchema = z.object({
  enabled: z.boolean().optional(),
  overrides: z
    .object({
      requiresApproval: z.boolean().optional(),
      maxDurationMs: z.number().int().min(100).max(120_000).optional(),
      maxOutputBytes: z.number().int().min(256).max(1_048_576).optional(),
    })
    .optional(),
});

/** GET /organizations/:orgId/tools */
toolRouter.get('/organizations/:orgId/tools', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.orgId!;
    if (!isValidObjectId(orgId)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');

    const tools = await listTools(orgId, req.user!.id);

    res.json({
      success: true,
      data: tools,
      meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
    });
  } catch (error) { next(error); }
});

/** GET /organizations/:orgId/tools/:name */
toolRouter.get('/organizations/:orgId/tools/:name', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.orgId!;
    if (!isValidObjectId(orgId)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');

    const tool = await getTool(orgId, req.user!.id, req.params.name!);

    res.json({
      success: true,
      data: tool,
      meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
    });
  } catch (error) { next(error); }
});

/**
 * POST /organizations/:orgId/tools
 * Enables a registered tool. Only owner/admin may change tool availability.
 */
toolRouter.post(
  '/organizations/:orgId/tools',
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = req.params.orgId!;
      if (!isValidObjectId(orgId)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');

      const body = z.object({ name: z.string().min(1).max(200) }).merge(ToolConfigSchema).parse(req.body);

      const tool = await upsertToolConfig(orgId, req.user!.id, body.name, {
        enabled: body.enabled ?? true,
        ...(body.overrides ? { overrides: body.overrides } : {}),
      });

      res.status(201).json({
        success: true,
        data: tool,
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);

/** PATCH /organizations/:orgId/tools/:name */
toolRouter.patch(
  '/organizations/:orgId/tools/:name',
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = req.params.orgId!;
      if (!isValidObjectId(orgId)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');

      const body = ToolConfigSchema.parse(req.body);

      const tool = await upsertToolConfig(orgId, req.user!.id, req.params.name!, {
        ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
        ...(body.overrides !== undefined ? { overrides: body.overrides } : {}),
      });

      res.json({
        success: true,
        data: tool,
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);

/** DELETE /organizations/:orgId/tools/:name — revert to registry defaults */
toolRouter.delete(
  '/organizations/:orgId/tools/:name',
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = req.params.orgId!;
      if (!isValidObjectId(orgId)) throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');

      await removeToolConfig(orgId, req.user!.id, req.params.name!);

      res.json({
        success: true,
        data: { message: 'Tool configuration reset to defaults' },
        meta: { requestId: req.correlationId, timestamp: new Date().toISOString() },
      });
    } catch (error) { next(error); }
  }
);
