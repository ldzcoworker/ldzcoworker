// =============================================================================
// Authentication Routes — Security-Hardened
// =============================================================================

import { Router, Request, Response, NextFunction, type Router as RouterType } from 'express';
import {
  LoginInputSchema,
  RegisterInputSchema,
  UpdateProfileInputSchema,
} from '@ai-coworker/shared';
import {
  register,
  login,
  refreshAccessToken,
  getUserProfile,
  updateUserProfile,
  changePassword,
  getUserOrganizations,
  switchOrganization,
  logoutAllSessions,
} from '../services/auth.service.js';
import { requireAuth } from '../middleware/auth.middleware.js';
import { requireTrustedOrigin } from '../middleware/origin.middleware.js';
import { closeRealtimeSessions } from '../realtime/ws-server.js';
import { publishSecurityEvent } from '../realtime/security-channel.js';
import {
  refreshCookieMaxAgeMs,
  logoutCurrentSession,
  SESSION_ERROR_CODES,
} from '../services/session.service.js';
import { AppError } from '../middleware/error-handler.js';
import { ERROR_CODES } from '@ai-coworker/shared';

export const authRouter: RouterType = Router();

import {
  authLoginRateLimit,
  authRegisterRateLimit,
  refreshRateLimit,
  securityRateLimit,
} from '../lib/rate-limit.js';

const cookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === 'production',
  sameSite: 'strict' as const,
  // Aligned with AUTH_REFRESH_TOKEN_EXPIRES_IN.
  maxAge: refreshCookieMaxAgeMs(),
  path: '/api/v1/auth',
};

/** Client metadata for session audit (bounded). */
function clientMeta(req: Request): { ip?: string; userAgent?: string } {
  const forwarded = req.headers['x-forwarded-for'];
  const ip =
    (typeof forwarded === 'string' ? forwarded.split(',')[0]?.trim() : undefined) ??
    req.ip;
  const userAgent = req.headers['user-agent'];
  return {
    ...(ip ? { ip } : {}),
    ...(typeof userAgent === 'string' ? { userAgent } : {}),
  };
}

/** Session-family failures that must also clear the stale cookie. */
const CLEAR_COOKIE_ERRORS = new Set<string>([
  SESSION_ERROR_CODES.SESSION_REVOKED,
  SESSION_ERROR_CODES.SESSION_REUSE_DETECTED,
  SESSION_ERROR_CODES.SESSION_LEGACY_INVALIDATED,
  SESSION_ERROR_CODES.SESSION_EXPIRED,
  SESSION_ERROR_CODES.SESSION_UNKNOWN,
]);

/**
 * POST /auth/register - Register a new user
 */
authRouter.post('/register', authRegisterRateLimit, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = RegisterInputSchema.parse(req.body);
    const result = await register(input, clientMeta(req));

    // Set refresh token as HTTP-only cookie ONLY (VULN-2: never in response body for production)
    res.cookie('refreshToken', result.tokens.refreshToken, cookieOptions);

    res.status(201).json({
      success: true,
      data: {
        user: result.user,
        accessToken: result.tokens.accessToken,
        expiresIn: result.tokens.expiresIn,
        organizations: result.organizations,
        // NOTE: refreshToken is NOT included in response body — cookie only
      },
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
 * POST /auth/login - Login with email and password
 */
authRouter.post('/login', authLoginRateLimit, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = LoginInputSchema.parse(req.body);
    const result = await login(input.email, input.password, clientMeta(req));

    // Set refresh token as HTTP-only cookie ONLY
    res.cookie('refreshToken', result.tokens.refreshToken, cookieOptions);

    res.json({
      success: true,
      data: {
        user: result.user,
        accessToken: result.tokens.accessToken,
        expiresIn: result.tokens.expiresIn,
        organizations: result.organizations,
        // NOTE: refreshToken is NOT included in response body — cookie only
      },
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
 * POST /auth/refresh - Refresh access token
 * SECURITY FIX (VULN-2): Only accepts refresh token from HTTP-only cookie.
 * Body-based refresh tokens are rejected to prevent XSS exfiltration.
 */
authRouter.post('/refresh', requireTrustedOrigin, refreshRateLimit, async (req: Request, res: Response, next: NextFunction) => {
  try {
    // ONLY accept refresh token from HTTP-only cookie (VULN-2 fix)
    const refreshToken = req.cookies?.refreshToken;

    if (!refreshToken) {
      throw new AppError(ERROR_CODES.UNAUTHORIZED, 'Refresh token required. Please log in again.');
    }

    const tokens = await refreshAccessToken(refreshToken, clientMeta(req));

    // Rotate: set new refresh token cookie
    res.cookie('refreshToken', tokens.refreshToken, cookieOptions);

    res.json({
      success: true,
      data: {
        accessToken: tokens.accessToken,
        expiresIn: tokens.expiresIn,
        // NOTE: new refreshToken is NOT in body — rotated via cookie only
      },
      meta: {
        requestId: req.correlationId,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error) {
    if (error instanceof AppError && CLEAR_COOKIE_ERRORS.has(error.code)) {
      res.clearCookie('refreshToken', {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict',
        path: '/api/v1/auth',
      });
    }
    next(error);
  }
});

/**
 * POST /auth/logout - Logout (invalidate all sessions + clear cookie)
 * SECURITY FIX (VULN-1): Increments tokenGeneration to invalidate ALL existing tokens
 */
authRouter.post('/logout', requireTrustedOrigin, requireAuth, securityRateLimit, async (req: Request, res: Response, next: NextFunction) => {
  try {
    // Revoke only the current session family. Other devices stay signed in.
    await logoutCurrentSession({
      userId: req.user!.id,
      ...(req.user!.sid ? { familyId: req.user!.sid } : {}),
      ...(req.cookies?.refreshToken ? { refreshToken: req.cookies.refreshToken as string } : {}),
    });

    // Close live realtime sockets for this session (legacy tokens: whole user).
    if (req.user!.sid) {
      closeRealtimeSessions({ familyId: req.user!.sid }, 'logout');
    } else {
      closeRealtimeSessions({ userId: req.user!.id }, 'logout');
    }

    void publishSecurityEvent({
      type: 'session.revoked',
      userId: req.user!.id,
      ...(req.user!.sid ? { sessionId: req.user!.sid } : {}),
    });

    res.clearCookie('refreshToken', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      path: '/api/v1/auth',
    });

    res.json({
      success: true,
      data: { message: 'Logged out successfully.' },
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
 * POST /auth/sessions/revoke-all - Revoke every session for the current user
 * Bumps tokenGeneration (invalidates access tokens) and revokes all families.
 */
authRouter.post(
  '/sessions/revoke-all',
  requireTrustedOrigin,
  requireAuth,
  securityRateLimit,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      await logoutAllSessions(req.user!.id);
      closeRealtimeSessions({ userId: req.user!.id }, 'sessions_revoked');

      res.clearCookie('refreshToken', {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'strict',
        path: '/api/v1/auth',
      });

      res.json({
        success: true,
        data: { message: 'All sessions have been revoked. Please sign in again.' },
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
 * GET /auth/me - Get current user profile
 */
authRouter.get('/me', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const user = await getUserProfile(req.user!.id);

    res.json({
      success: true,
      data: user,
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
 * PATCH /auth/profile - Update user profile
 */
authRouter.patch('/profile', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = UpdateProfileInputSchema.parse(req.body);
    const user = await updateUserProfile(req.user!.id, input);

    res.json({
      success: true,
      data: user,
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
 * POST /auth/change-password - Change password
 * SECURITY FIX (VULN-1): Invalidates ALL existing sessions after password change
 */
authRouter.post('/change-password', requireTrustedOrigin, requireAuth, securityRateLimit, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Current password and new password are required');
    }

    if (newPassword.length < 8) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'New password must be at least 8 characters');
    }

    // This now increments tokenGeneration, invalidating all existing tokens
    await changePassword(req.user!.id, currentPassword, newPassword);
    closeRealtimeSessions({ userId: req.user!.id }, 'password_changed');

    // Clear the old refresh token cookie since it's now invalid
    res.clearCookie('refreshToken', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'strict',
      path: '/api/v1/auth',
    });

    res.json({
      success: true,
      data: { message: 'Password changed successfully. All previous sessions have been invalidated. Please log in again.' },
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
 * GET /auth/organizations - Get user's organizations
 */
authRouter.get('/organizations', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const organizations = await getUserOrganizations(req.user!.id);

    res.json({
      success: true,
      data: organizations,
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
 * POST /auth/switch-organization - Switch active organization
 */
authRouter.post('/switch-organization', requireTrustedOrigin, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { organizationId } = req.body;

    if (!organizationId) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Organization ID is required');
    }

    // Access-token only: the refresh session (and cookie) is unchanged.
    const tokens = await switchOrganization(req.user!.id, organizationId, req.user!.sid);

    res.json({
      success: true,
      data: {
        accessToken: tokens.accessToken,
        expiresIn: tokens.expiresIn,
      },
      meta: {
        requestId: req.correlationId,
        timestamp: new Date().toISOString(),
      },
    });
  } catch (error) {
    next(error);
  }
});
