// =============================================================================
// Express Application Setup
// =============================================================================

import express, { type Express } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import pinoHttp from 'pino-http';
import { getEnvConfig } from '@ai-coworker/config';
import { API_PREFIX } from '@ai-coworker/shared';
import { createLogger } from './lib/logger.js';
import { errorHandler } from './middleware/error-handler.js';
import { requestContextMiddleware } from './middleware/request-context.js';
import { healthRouter } from './routes/health.js';
import { authRouter } from './routes/auth.routes.js';
import { organizationRouter } from './routes/organization.routes.js';
import { employeeRouter } from './routes/employee.routes.js';
import { llmProviderRouter } from './routes/llm-provider.routes.js';
import { modelRouter } from './routes/model.routes.js';
import { taskRouter } from './routes/task.routes.js';
import { toolRouter } from './routes/tool.routes.js';
import { approvalRouter } from './routes/approval.routes.js';
import { eventRouter } from './routes/event.routes.js';
import { auditRouter } from './routes/audit.routes.js';
import { operationsRouter } from './routes/operations.routes.js';
import { apiReadRateLimit } from './lib/rate-limit.js';
import { metricsMiddleware, metricsContentType, renderMetrics } from './observability/metrics.js';
import type { Request as ExpressRequest, Response as ExpressResponse } from 'express';

const logger = createLogger('server');

export function createServer(): Express {
  const config = getEnvConfig();
  const app = express();

  // Trusted proxy configuration: never trust raw X-Forwarded-For by default.
  const trustProxy = config.TRUST_PROXY;
  app.set(
    'trust proxy',
    trustProxy === 'false'
      ? false
      : /^\d+$/.test(trustProxy)
        ? Number(trustProxy)
        : trustProxy
  );

  // Security middleware
  app.use(helmet());

  // CORS configuration
  app.use(
    cors({
      origin: config.PUBLIC_APP_URL || 'http://localhost:5173',
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Request-ID'],
    })
  );

  // Body parsing
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use(cookieParser());

  // Request logging
  app.use(
    pinoHttp({
      logger: logger.child({ module: 'http' }),
      // pino-http invokes this as (req, res, err) — the order matters.
      customLogLevel: (_req, res, err) => {
        const statusCode = res.statusCode ?? 0;
        if (statusCode >= 500 || err) return 'error';
        if (statusCode >= 400) return 'warn';
        return 'info';
      },
      redact: {
        paths: ['req.headers.authorization', 'req.headers.cookie'],
        censor: '[REDACTED]',
      },
    })
  );

  // Request context (correlation ID, timing)
  app.use(requestContextMiddleware);
  app.use(metricsMiddleware);

  // Prometheus metrics: token-protected, otherwise loopback-only.
  app.get('/metrics', (req: ExpressRequest, res: ExpressResponse) => {
    if (!config.METRICS_ENABLED) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (config.METRICS_TOKEN) {
      if (req.headers.authorization !== `Bearer ${config.METRICS_TOKEN}`) {
        res.status(403).json({ error: 'forbidden' });
        return;
      }
    } else {
      const ip = req.ip ?? '';
      const loopback =
        ip === '::1' ||
        ip === '127.0.0.1' ||
        ip.startsWith('127.') ||
        ip.startsWith('::ffff:127.');
      if (!loopback) {
        res.status(403).json({ error: 'forbidden' });
        return;
      }
    }
    void renderMetrics()
      .then((body) => {
        res.setHeader('Content-Type', metricsContentType());
        res.setHeader('Cache-Control', 'no-store');
        res.send(body);
      })
      .catch(() => {
        res.status(500).json({ error: 'metrics_unavailable' });
      });
  });

  // Health check routes (no auth required)
  app.use('/health', healthRouter);
  app.use(`${API_PREFIX}/health`, healthRouter);

  // Distributed read-only limiter (fail-open when Redis is unavailable).
  app.use(API_PREFIX, apiReadRateLimit);

  // Authentication routes
  app.use(`${API_PREFIX}/auth`, authRouter);

  // Organization routes (require auth)
  app.use(`${API_PREFIX}/organizations`, organizationRouter);

  // Employee routes (nested under organizations for org isolation)
  app.use(`${API_PREFIX}`, employeeRouter);

  // LLM Provider routes (nested under organizations)
  app.use(`${API_PREFIX}`, llmProviderRouter);

  // Curated model catalog (global public metadata)
  app.use(`${API_PREFIX}`, modelRouter);

  // Task routes (nested under organizations)
  app.use(`${API_PREFIX}`, taskRouter);

  // Tool availability + approvals (organization-scoped)
  app.use(`${API_PREFIX}`, toolRouter);
  app.use(`${API_PREFIX}`, approvalRouter);

  // Security audit queries (admin-only, organization-scoped)
  app.use(`${API_PREFIX}`, auditRouter);

  // Read-only operations visibility (admin-only, organization-scoped)
  app.use(`${API_PREFIX}`, operationsRouter);

  // Durable event replay (cursor-based)
  app.use(`${API_PREFIX}`, eventRouter);

  // 404 handler
  app.use((req, res) => {
    res.status(404).json({
      success: false,
      error: {
        code: 'NOT_FOUND',
        message: `Route ${req.method} ${req.path} not found`,
      },
    });
  });

  // Global error handler
  app.use(errorHandler);

  return app;
}
