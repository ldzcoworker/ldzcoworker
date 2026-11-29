// =============================================================================
// Request Context Middleware
// =============================================================================

import { Request, Response, NextFunction } from 'express';
import { createCorrelationId } from '@ai-coworker/shared';
import { runWithLogContext } from '../observability/context.js';

/**
 * Extended request type with context
 */
declare global {
  namespace Express {
    interface Request {
      correlationId: string;
      startTime: number;
      workspaceId?: string;
      userId?: string;
    }
  }
}

/**
 * Add correlation ID and timing to requests
 */
export function requestContextMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  // Accept a client request id only when it is well-formed; never allow
  // header content to inject log fields or unbounded values.
  const incoming = req.headers['x-request-id'];
  const candidate = typeof incoming === 'string' ? incoming : '';
  req.correlationId = /^[A-Za-z0-9._:-]{8,128}$/.test(candidate)
    ? candidate
    : createCorrelationId();
  req.startTime = Date.now();

  res.setHeader('X-Request-ID', req.correlationId);

  // Everything downstream (including async callbacks) inherits this context.
  runWithLogContext(
    { requestId: req.correlationId, correlationId: req.correlationId },
    () => next()
  );
}
