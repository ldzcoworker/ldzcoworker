// =============================================================================
// Active Session Guard (P29-1b)
// =============================================================================
// Sensitive mutations additionally verify that the access token's session
// family still exists and is not revoked. Legacy tokens without `sid` are
// allowed (documented compatibility); MongoDB failures fail closed.

import type { RequestHandler } from 'express';
import { RefreshSessionModel } from '@ai-coworker/database';
import { AppError } from './error-handler.js';

export const requireActiveSession: RequestHandler = (req, _res, next) => {
  const sid = req.user?.sid;
  const userId = req.user?.id;

  // Legacy access tokens predate session families; documented compatibility.
  if (!sid || !userId) {
    next();
    return;
  }

  void RefreshSessionModel.findOne({ familyId: sid, userId })
    .select('revokedAt expiresAt absoluteExpiresAt')
    .lean()
    .then((session) => {
      const now = Date.now();
      if (
        !session ||
        session.revokedAt ||
        session.expiresAt.getTime() <= now ||
        session.absoluteExpiresAt.getTime() <= now
      ) {
        next(new AppError('SESSION_REVOKED', 'Session has been revoked or expired', 401));
        return;
      }
      next();
    })
    .catch(() => {
      next(
        new AppError(
          'SESSION_CHECK_UNAVAILABLE',
          'Unable to verify the session right now. Try again.',
          503
        )
      );
    });
};
