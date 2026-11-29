// =============================================================================
// LLM Provider Configuration Routes — Encrypted Credentials
// =============================================================================

import { Router, Request, Response, NextFunction, type Router as RouterType } from 'express';
import {
  CreateLLMProviderConfigInputSchema,
  UpdateLLMProviderConfigInputSchema,
} from '@ai-coworker/shared';
import { ERROR_CODES } from '@ai-coworker/shared';
import { requireAuth, requireOrgRole } from '../middleware/auth.middleware.js';
import { AppError } from '../middleware/error-handler.js';
import {
  createProviderConfig,
  listProviderConfigs,
  getProviderConfig,
  updateProviderConfig,
  deleteProviderConfig,
} from '../services/llm-provider.service.js';
import { isValidObjectId } from '../services/auth.service.js';

export const llmProviderRouter: RouterType = Router();

// All provider routes require authentication
llmProviderRouter.use(requireAuth);

/**
 * GET /organizations/:orgId/providers - List provider configs (no secrets)
 */
llmProviderRouter.get('/organizations/:orgId/providers', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.orgId!;
    const userId = req.user!.id;

    if (!isValidObjectId(orgId)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');
    }

    const configs = await listProviderConfigs(orgId, userId);

    res.json({
      success: true,
      data: configs,
      meta: {
        requestId: req.correlationId,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /organizations/:orgId/providers - Create provider config
 * Only owner/admin can add provider configurations
 */
llmProviderRouter.post(
  '/organizations/:orgId/providers',
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = req.params.orgId!;
      const userId = req.user!.id;

      if (!isValidObjectId(orgId)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');
      }

      const input = CreateLLMProviderConfigInputSchema.parse(req.body);
      const config = await createProviderConfig(orgId, userId, input);

      res.status(201).json({
        success: true,
        data: config,
        meta: {
          requestId: req.correlationId,
          timestamp: new Date().toISOString(),
        },
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * GET /organizations/:orgId/providers/:id - Get provider config (no secrets)
 */
llmProviderRouter.get('/organizations/:orgId/providers/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.orgId!;
    const configId = req.params.id!;
    const userId = req.user!.id;

    const config = await getProviderConfig(configId, orgId, userId);

    res.json({
      success: true,
      data: config,
      meta: {
        requestId: req.correlationId,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error) {
    next(error);
  }
});

/**
 * PATCH /organizations/:orgId/providers/:id - Update provider config
 */
llmProviderRouter.patch(
  '/organizations/:orgId/providers/:id',
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = req.params.orgId!;
      const configId = req.params.id!;
      const userId = req.user!.id;

      const input = UpdateLLMProviderConfigInputSchema.parse(req.body);
      const config = await updateProviderConfig(configId, orgId, userId, input);

      res.json({
        success: true,
        data: config,
        meta: {
          requestId: req.correlationId,
          timestamp: new Date().toISOString(),
        },
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * DELETE /organizations/:orgId/providers/:id - Delete provider config
 */
llmProviderRouter.delete(
  '/organizations/:orgId/providers/:id',
  requireOrgRole('owner'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = req.params.orgId!;
      const configId = req.params.id!;
      const userId = req.user!.id;

      await deleteProviderConfig(configId, orgId, userId);

      res.json({
        success: true,
        data: { message: 'Provider configuration deleted successfully' },
        meta: {
          requestId: req.correlationId,
          timestamp: new Date().toISOString(),
        },
      });
    } catch (error) {
      next(error);
    }
  }
);
