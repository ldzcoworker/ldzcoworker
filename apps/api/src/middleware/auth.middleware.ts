// =============================================================================
// Authentication & Authorization Middleware — Security-Hardened
// =============================================================================
// NOTE: Express 4 does not catch rejected promises from async middleware.
// Every async middleware below is wrapped so a thrown AppError is forwarded to
// the error handler instead of crashing the process.

import { Request, Response, NextFunction } from 'express';
import type { OrgRole } from '@ai-coworker/shared';
import { ERROR_CODES } from '@ai-coworker/shared';
import { verifyAccessToken, verifyOrgMembership, isValidObjectId } from '../services/auth.service.js';
import { AppError } from './error-handler.js';
import { patchLogContext } from '../observability/context.js';

/**
 * Extended request with auth context
 */
declare global {
  namespace Express {
    interface Request {
      user?: {
        id: string;
        email: string;
        orgId?: string;
        role?: OrgRole;
        /** Session family id (P29-1a); absent on legacy access tokens. */
        sid?: string;
      };
    }
  }
}

type AsyncMiddleware = (req: Request, res: Response, next: NextFunction) => Promise<void>;

/** Forward async middleware rejections to the Express error handler. */
function wrap(fn: AsyncMiddleware) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void fn(req, res, next).catch(next);
  };
}

/**
 * Extract Bearer token from Authorization header
 */
function extractBearerToken(authHeader: string | undefined): string | undefined {
  if (!authHeader) return undefined;
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') return undefined;
  return parts[1];
}

/**
 * Require valid authentication.
 * Sets req.user from the verified JWT payload.
 */
export const requireAuth = wrap(async (req, _res, next) => {
  const token = extractBearerToken(req.headers.authorization);

  if (!token) {
    throw new AppError(ERROR_CODES.UNAUTHORIZED, 'Authentication required');
  }

  try {
    const payload = await verifyAccessToken(token);
    req.user = {
      id: payload.sub,
      email: payload.email,
      orgId: payload.orgId,
      role: payload.role,
      ...(payload.sid ? { sid: payload.sid } : {}),
    };
    next();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(ERROR_CODES.UNAUTHORIZED, 'Invalid authentication token');
  }
});

/**
 * Require specific organization role(s).
 *
 * SECURITY: authorization is always evaluated against the organization in the
 * URL (`:orgId` or legacy `:id`), never against the JWT's own organization.
 */
export function requireOrgRole(...allowedRoles: OrgRole[]) {
  return wrap(async (req, _res, next) => {
    if (!req.user) {
      throw new AppError(ERROR_CODES.UNAUTHORIZED, 'Authentication required');
    }

    const targetOrgId = req.params.orgId ?? req.params.id ?? req.user.orgId;

    if (!targetOrgId) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'No organization specified');
    }

    if (!isValidObjectId(targetOrgId)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID format');
    }

    // Verify actual membership in the TARGET organization.
    const { role } = await verifyOrgMembership(req.user.id, targetOrgId).catch(() => {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'Not a member of this organization');
    });

    if (!allowedRoles.includes(role)) {
      throw new AppError(
        ERROR_CODES.FORBIDDEN,
        `Requires one of the following roles: ${allowedRoles.join(', ')}`
      );
    }

    req.user.orgId = targetOrgId;
    req.user.role = role;
    next();
  });
}

/**
 * Optional authentication — sets req.user when the token is valid.
 */
export const optionalAuth = wrap(async (req, _res, next) => {
  const token = extractBearerToken(req.headers.authorization);

  if (token) {
    try {
      const payload = await verifyAccessToken(token);
      patchLogContext({ userId: payload.sub, organizationId: payload.orgId });
      req.user = {
        id: payload.sub,
        email: payload.email,
        orgId: payload.orgId,
        role: payload.role,
      };
    } catch {
      // Token invalid — continue unauthenticated.
    }
  }

  next();
});

/**
 * Require organization context (sync; no await needed).
 */
export function requireOrgContext(req: Request, _res: Response, next: NextFunction): void {
  if (!req.user) {
    next(new AppError(ERROR_CODES.UNAUTHORIZED, 'Authentication required'));
    return;
  }

  if (!req.user.orgId) {
    next(
      new AppError(
        ERROR_CODES.FORBIDDEN,
        'Organization context required. Please select an organization.'
      )
    );
    return;
  }

  next();
}
