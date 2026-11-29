// =============================================================================
// Model Catalog API (P29-5, PRV-01)
// =============================================================================
// Curated, authenticated, read-only model metadata. Global public data only: no
// organization credentials, no tenant-scoped availability, no secrets.

import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { LLMProviderTypeSchema } from '@ai-coworker/shared';
import { listModelProfiles } from '@ai-coworker/database';
import { mergeCatalog, type RegistryModelRecord } from '@ai-coworker/agent-runtime';
import { requireAuth } from '../middleware/auth.middleware.js';
import { AppError } from '../middleware/error-handler.js';
import { ERROR_CODES } from '@ai-coworker/shared';

export const modelRouter: Router = Router();

const ListModelsQuerySchema = z.object({
  providerType: LLMProviderTypeSchema.optional(),
  capability: z
    .enum(['toolCalling', 'structuredOutput', 'streaming', 'vision', 'reasoning'])
    .optional(),
  status: z.enum(['available', 'deprecated', 'all']).default('available'),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/**
 * GET /models — curated model catalog.
 *
 * `source` in the response states whether the data came from the registry, the
 * built-in static fallback, or a mix of both, so a client never has to guess.
 */
modelRouter.get(
  '/models',
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = ListModelsQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          parsed.error.issues.map((issue) => issue.message).join('; ') || 'Invalid query'
        );
      }
      const query = parsed.data;

      // Bounded read: registry is global and small; the fallback is compiled in.
      const registry = (await listModelProfiles({
        status: 'all',
        limit: 500,
      })) as unknown as RegistryModelRecord[];

      const catalog = mergeCatalog({
        registry,
        includeDeprecated: query.status !== 'available',
        ...(query.providerType ? { providerType: query.providerType } : {}),
        ...(query.capability ? { capability: query.capability } : {}),
      });

      const start = (query.page - 1) * query.limit;
      const page = catalog.models.slice(start, start + query.limit);

      res.json({
        success: true,
        data: page,
        meta: {
          page: query.page,
          limit: query.limit,
          total: catalog.models.length,
          source: catalog.source,
          registryRevision: catalog.revision,
          registryCount: catalog.registryCount,
          staticCount: catalog.staticCount,
        },
      });
    } catch (error) {
      next(error);
    }
  }
);
