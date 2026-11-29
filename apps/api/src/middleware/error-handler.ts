// =============================================================================
// Global Error Handler
// =============================================================================

import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { ERROR_CODES, ERROR_STATUS_MAP } from '@ai-coworker/shared';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('error-handler');

/**
 * Custom application error
 */
export class AppError extends Error {
  public readonly code: string;
  public readonly statusCode: number;
  public readonly details?: unknown;

  constructor(code: string, message: string, statusCode?: number, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode || ERROR_STATUS_MAP[code] || 500;
    this.details = details;
  }
}

/**
 * Global error handler middleware
 */
export function errorHandler(
  err: Error,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  // Handle Zod validation errors
  if (err instanceof ZodError) {
    const issues = err.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));

    res.status(400).json({
      success: false,
      error: {
        code: ERROR_CODES.VALIDATION_ERROR,
        message: 'Validation failed',
        details: issues,
      },
      meta: {
        requestId: req.correlationId,
        timestamp: new Date().toISOString(),
      },
    });
    return;
  }

  // Handle custom app errors
  if (err instanceof AppError) {
    // Log based on severity
    if (err.statusCode >= 500) {
      logger.error(
        {
          err,
          correlationId: req.correlationId,
          method: req.method,
          path: req.path,
        },
        'Application error'
      );
    } else {
      logger.warn(
        {
          code: err.code,
          message: err.message,
          correlationId: req.correlationId,
          method: req.method,
          path: req.path,
        },
        'Client error'
      );
    }

    res.status(err.statusCode).json({
      success: false,
      error: {
        code: err.code,
        message: err.message,
        details: err.details,
      },
      meta: {
        requestId: req.correlationId,
        timestamp: new Date().toISOString(),
      },
    });
    return;
  }

  // Handle unexpected errors
  logger.fatal(
    {
      err,
      correlationId: req.correlationId,
      method: req.method,
      path: req.path,
    },
    'Unexpected error'
  );

  res.status(500).json({
    success: false,
    error: {
      code: ERROR_CODES.INTERNAL_ERROR,
      message: 'An unexpected error occurred',
    },
    meta: {
      requestId: req.correlationId,
      timestamp: new Date().toISOString(),
    },
  });
}
