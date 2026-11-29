// =============================================================================
// Origin Validation Middleware (P29-1a)
// =============================================================================
// Cookie-authenticated endpoints must be called from an allowlisted origin.
// Comparison uses parsed URL components (scheme + host + port), never string
// suffix/prefix matching. Missing Origin and Referer is rejected explicitly.

import type { RequestHandler } from 'express';
import { AppError } from './error-handler.js';
import { trustedOriginValues } from '../services/session.service.js';

export interface OriginCheckResult {
  ok: boolean;
  reason?: 'MALFORMED_ORIGIN' | 'MALFORMED_REFERER' | 'ORIGIN_REQUIRED' | 'ORIGIN_NOT_ALLOWED';
  origin?: string;
}

/** Normalize to a URL origin, or null when malformed/unsupported. */
export function normalizeOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    // WebSocket proxies may rewrite Origin to ws:// or wss://; compare on the
    // HTTP-equivalent origin so the same allowlist applies.
    if (url.protocol === 'ws:') return `http://${url.host}`;
    if (url.protocol === 'wss:') return `https://${url.host}`;
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Pure policy: Origin wins; Referer is a fallback; absent both is rejected.
 * A malformed header is rejected even if the other one is valid.
 */
export function evaluateRequestOrigin(
  originHeader: string | undefined,
  refererHeader: string | undefined,
  allowlist: readonly string[]
): OriginCheckResult {
  let origin: string | null = null;
  if (originHeader) {
    origin = normalizeOrigin(originHeader);
    if (!origin) return { ok: false, reason: 'MALFORMED_ORIGIN' };
  }

  let referer: string | null = null;
  if (refererHeader) {
    referer = normalizeOrigin(refererHeader);
    if (!referer) return { ok: false, reason: 'MALFORMED_REFERER' };
  }

  const candidate = origin ?? referer;
  if (!candidate) return { ok: false, reason: 'ORIGIN_REQUIRED' };

  const allowed = new Set(
    allowlist
      .map((value) => normalizeOrigin(value))
      .filter((value): value is string => Boolean(value))
  );

  if (!allowed.has(candidate)) {
    return { ok: false, reason: 'ORIGIN_NOT_ALLOWED', origin: candidate };
  }

  return { ok: true, origin: candidate };
}

/** Reject untrusted browser origins on cookie-authenticated endpoints. */
export const requireTrustedOrigin: RequestHandler = (req, _res, next) => {
  const result = evaluateRequestOrigin(
    req.headers.origin,
    req.headers.referer,
    trustedOriginValues()
  );

  if (!result.ok) {
    next(
      new AppError(
        'ORIGIN_FORBIDDEN',
        `Request origin rejected (${result.reason})`,
        403
      )
    );
    return;
  }

  next();
};
