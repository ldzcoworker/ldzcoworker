// =============================================================================
// Session Service — Authoritative Refresh-Session State (P29-1a)
// =============================================================================
// One MongoDB document per login session ("family"). Rotation is a single-
// document CAS; correctness never depends on multi-document transactions.
//
// Invariants:
//   • exactly one current refresh credential per family
//   • a credential can rotate at most once
//   • a losing concurrent request never receives a valid successor
//   • reuse (outside a bounded grace window) revokes the family
//   • only SHA-256 hashes of refresh credentials are stored

import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { getAuthConfig, getEnvConfig } from '@ai-coworker/config';
import {
  RefreshSessionModel,
  OrgMembershipModel,
  UserModel,
  type IUserDocument,
} from '@ai-coworker/database';
import type { AuthTokens, JwtPayload, OrgRole } from '@ai-coworker/shared';
import { ERROR_CODES } from '@ai-coworker/shared';
import { AppError } from '../middleware/error-handler.js';
import { createLogger } from '../lib/logger.js';
import { recordAuditEvent } from './audit.service.js';
import { publishSecurityEvent } from '../realtime/security-channel.js';

const logger = createLogger('session-service');

export const SESSION_ERROR_CODES = {
  REFRESH_RACE: 'REFRESH_RACE',
  SESSION_REVOKED: 'SESSION_REVOKED',
  SESSION_REUSE_DETECTED: 'SESSION_REUSE_DETECTED',
  SESSION_LEGACY_INVALIDATED: 'SESSION_LEGACY_INVALIDATED',
  SESSION_EXPIRED: 'SESSION_EXPIRED',
  SESSION_UNKNOWN: 'SESSION_UNKNOWN',
  NO_ORGANIZATION: 'NO_ORGANIZATION',
} as const;

export interface SessionClientMeta {
  ip?: string;
  userAgent?: string;
}

export interface RotationFailureInput {
  now: number;
  presentedHash: string;
  session:
    | {
        currentGeneration: number;
        previousTokenHash?: string | null;
        previousUsedAt?: Date | null;
        revokedAt?: Date | null;
        expiresAt: Date;
        absoluteExpiresAt: Date;
      }
    | null;
  graceMs: number;
}

export type RotationFailure =
  | 'REVOKED'
  | 'EXPIRED'
  | 'ABSOLUTE_EXPIRED'
  | 'RACE'
  | 'REUSE'
  | 'UNKNOWN';

/**
 * Classify a failed CAS deterministically. Pure function — unit tested.
 * A previous-credential presentation inside the grace window is a legitimate
 * race (no successor, no revocation); outside it, it is confirmed reuse.
 */
export function classifyRotationFailure(input: RotationFailureInput): RotationFailure {
  const { session } = input;
  if (!session) return 'UNKNOWN';
  if (session.revokedAt) return 'REVOKED';
  if (input.now >= session.absoluteExpiresAt.getTime()) return 'ABSOLUTE_EXPIRED';
  if (input.now >= session.expiresAt.getTime()) return 'EXPIRED';

  if (session.previousTokenHash && session.previousTokenHash === input.presentedHash) {
    const usedAt = session.previousUsedAt?.getTime() ?? 0;
    if (input.now - usedAt <= input.graceMs) return 'RACE';
    return 'REUSE';
  }

  return 'UNKNOWN';
}

/** SHA-256 hex of a credential. Constant-time comparison is unnecessary for hashes. */
export function hashRefreshToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Parse `15m`, `7d`, `30d`, `3600` (seconds) into seconds. */
export function parseDurationSeconds(value: string | number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  const raw = String(value).trim();
  if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10);
  const match = /^(\d+)\s*(s|m|h|d)$/i.exec(raw);
  if (!match) return 900; // conservative default
  const amount = Number.parseInt(match[1]!, 10);
  const unit = match[2]!.toLowerCase();
  const multiplier = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86400;
  return amount * multiplier;
}

function refreshTtlSeconds(): number {
  return parseDurationSeconds(getAuthConfig().refreshTokenExpiresIn);
}

/** Cookie maxAge aligned with the configured refresh TTL. */
export function refreshCookieMaxAgeMs(): number {
  return refreshTtlSeconds() * 1000;
}

// -----------------------------------------------------------------------------
// Token signing
// -----------------------------------------------------------------------------

export interface AccessTokenInput {
  userId: string;
  email: string;
  tokenGeneration: number;
  organizationId?: string;
  role?: OrgRole;
  familyId?: string;
}

export function signAccessToken(input: AccessTokenInput): {
  accessToken: string;
  expiresIn: number;
} {
  const config = getAuthConfig();
  const accessToken = jwt.sign(
    {
      sub: input.userId,
      email: input.email,
      ...(input.organizationId ? { orgId: input.organizationId } : {}),
      ...(input.role ? { role: input.role } : {}),
      ...(input.familyId ? { sid: input.familyId } : {}),
      gen: input.tokenGeneration,
      type: 'access',
    },
    config.accessTokenSecret,
    { expiresIn: config.accessTokenExpiresIn as jwt.SignOptions['expiresIn'] }
  );

  const decoded = jwt.decode(accessToken) as JwtPayload;
  return { accessToken, expiresIn: decoded.exp - decoded.iat };
}

function signRefreshToken(input: {
  userId: string;
  email: string;
  tokenGeneration: number;
  familyId: string;
  generation: number;
  expiresInSeconds: number;
}): string {
  const config = getAuthConfig();
  return jwt.sign(
    {
      sub: input.userId,
      email: input.email,
      gen: input.tokenGeneration,
      sid: input.familyId,
      rgen: input.generation,
      jti: randomUUID(),
      type: 'refresh',
    },
    config.refreshTokenSecret,
    { expiresIn: input.expiresInSeconds }
  );
}

/** Verify signature/type and return the payload. Does not consult session state. */
export function verifyRefreshPayload(token: string): JwtPayload {
  const config = getAuthConfig();
  let decoded: JwtPayload;
  try {
    decoded = jwt.verify(token, config.refreshTokenSecret) as JwtPayload;
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      throw new AppError(ERROR_CODES.TOKEN_EXPIRED, 'Refresh token expired');
    }
    if (error instanceof jwt.JsonWebTokenError) {
      throw new AppError(ERROR_CODES.TOKEN_INVALID, 'Invalid refresh token');
    }
    throw error;
  }
  if (decoded.type !== 'refresh') {
    throw new AppError(ERROR_CODES.TOKEN_INVALID, 'Invalid token type');
  }
  return decoded;
}

// -----------------------------------------------------------------------------
// Organization resolution
// -----------------------------------------------------------------------------

export interface SessionOrganization {
  organizationId: string;
  role: OrgRole;
}

/**
 * Resolve the organization for a new access token. The selected organization is
 * used only while the user is still a member; otherwise the oldest remaining
 * membership is used. No membership → 403 and the session must be revoked.
 */
export async function resolveSessionOrganization(
  userId: string,
  preferredOrganizationId?: string
): Promise<SessionOrganization> {
  if (preferredOrganizationId) {
    const membership = await OrgMembershipModel.findOne({
      userId,
      organizationId: preferredOrganizationId,
    }).lean();
    if (membership) {
      return {
        organizationId: membership.organizationId.toString(),
        role: membership.role,
      };
    }
  }

  const fallback = await OrgMembershipModel.findOne({ userId })
    .sort({ joinedAt: 1 })
    .lean();

  if (!fallback) {
    throw new AppError(
      ERROR_CODES.FORBIDDEN,
      'No organization membership is available for this session'
    );
  }

  return {
    organizationId: fallback.organizationId.toString(),
    role: fallback.role,
  };
}

// -----------------------------------------------------------------------------
// Session lifecycle
// -----------------------------------------------------------------------------

export interface CreatedSession {
  tokens: AuthTokens;
  familyId: string;
  organizationId: string;
}

/**
 * Create a new login session: one authoritative document plus the first pair of
 * tokens. The refresh token is returned to the caller only for the cookie.
 */
export async function createSession(
  user: IUserDocument,
  input: SessionClientMeta & { organizationId: string; role: OrgRole }
): Promise<CreatedSession> {
  const config = getAuthConfig();
  const now = new Date();
  const ttlSeconds = refreshTtlSeconds();
  const absoluteSeconds = parseDurationSeconds(config.refreshAbsoluteExpiresIn);
  const absoluteExpiresAt = new Date(now.getTime() + absoluteSeconds * 1000);

  const familyId = randomUUID();
  const refreshToken = signRefreshToken({
    userId: user._id.toString(),
    email: user.email,
    tokenGeneration: user.tokenGeneration,
    familyId,
    generation: 0,
    expiresInSeconds: Math.min(
      ttlSeconds,
      Math.max(60, Math.floor((absoluteExpiresAt.getTime() - now.getTime()) / 1000))
    ),
  });

  await RefreshSessionModel.create({
    userId: user._id,
    familyId,
    currentTokenHash: hashRefreshToken(refreshToken),
    currentGeneration: 0,
    rotationCount: 0,
    createdAt: now,
    lastUsedAt: now,
    expiresAt: new Date(now.getTime() + ttlSeconds * 1000),
    absoluteExpiresAt,
    lastOrganizationId: input.organizationId,
    ...(input.ip ? { ip: input.ip } : {}),
    ...(input.userAgent ? { userAgent: input.userAgent } : {}),
  });

  const access = signAccessToken({
    userId: user._id.toString(),
    email: user.email,
    tokenGeneration: user.tokenGeneration,
    organizationId: input.organizationId,
    role: input.role,
    familyId,
  });

  // Security audit is awaited so a failure is surfaced, not silently assumed.
  await recordAuditEvent({
    action: 'session.created',
    userId: user._id.toString(),
    organizationId: input.organizationId,
    targetType: 'session',
    targetId: familyId,
    ...(input.ip ? { ip: input.ip } : {}),
    ...(input.userAgent ? { userAgent: input.userAgent } : {}),
  });

  return {
    tokens: {
      accessToken: access.accessToken,
      refreshToken,
      expiresIn: access.expiresIn,
    },
    familyId,
    organizationId: input.organizationId,
  };
}

export interface RotatedSession {
  tokens: AuthTokens;
  familyId: string;
  organizationId: string;
  userId: string;
  generation: number;
}

/**
 * Rotate the refresh credential with a single-document CAS.
 * Exactly one concurrent caller can succeed.
 */
export async function rotateSession(
  presentedToken: string,
  meta: SessionClientMeta = {}
): Promise<RotatedSession> {
  const config = getAuthConfig();
  const payload = verifyRefreshPayload(presentedToken);
  const presentedHash = hashRefreshToken(presentedToken);
  const now = new Date();

  // User generation is the global kill switch (password change / revoke-all).
  const user = await UserModel.findById(payload.sub).select('+tokenGeneration');
  if (!user || !user.isActive) {
    throw new AppError(ERROR_CODES.UNAUTHORIZED, 'User not found or deactivated');
  }
  if (payload.gen !== user.tokenGeneration) {
    throw new AppError(ERROR_CODES.TOKEN_INVALID, 'Refresh token has been invalidated');
  }

  if (!payload.sid || payload.rgen === undefined) {
    await recordAuditEvent({
      action: 'session.security_failure',
      userId: user._id.toString(),
      targetType: 'session',
      targetId: 'legacy',
      metadata: { reason: 'legacy_stateless_refresh' },
      ...(meta.ip ? { ip: meta.ip } : {}),
      ...(meta.userAgent ? { userAgent: meta.userAgent } : {}),
    });
    throw new AppError(
      SESSION_ERROR_CODES.SESSION_LEGACY_INVALIDATED,
      'This session must sign in again',
      401
    );
  }

  const familyId = payload.sid;
  const session = await RefreshSessionModel.findOne({
    familyId,
    userId: user._id,
  });

  if (!session) {
    await recordAuditEvent({
      action: 'session.security_failure',
      userId: user._id.toString(),
      targetType: 'session',
      targetId: familyId,
      metadata: { reason: 'unknown_session' },
    });
    throw new AppError(SESSION_ERROR_CODES.SESSION_UNKNOWN, 'Session is not recognized', 401);
  }

  // Resolve organization before rotating so a removed membership cannot mint a
  // token for an organization the user no longer belongs to.
  let organization: SessionOrganization;
  try {
    organization = await resolveSessionOrganization(
      user._id.toString(),
      session.lastOrganizationId?.toString()
    );
  } catch (error) {
    await revokeSessionFamily(familyId, 'no_organization_membership');
    throw error;
  }

  const ttlSeconds = refreshTtlSeconds();
  const remainingAbsoluteMs = session.absoluteExpiresAt.getTime() - now.getTime();
  if (remainingAbsoluteMs <= 0) {
    throw new AppError(SESSION_ERROR_CODES.SESSION_EXPIRED, 'Session has expired', 401);
  }
  const nextGeneration = session.currentGeneration + 1;

  const nextRefreshToken = signRefreshToken({
    userId: user._id.toString(),
    email: user.email,
    tokenGeneration: user.tokenGeneration,
    familyId,
    generation: nextGeneration,
    expiresInSeconds: Math.min(
      ttlSeconds,
      Math.max(60, Math.floor(remainingAbsoluteMs / 1000))
    ),
  });
  const nextHash = hashRefreshToken(nextRefreshToken);

  // THE authoritative transition: one document, one CAS.
  const rotated = await RefreshSessionModel.findOneAndUpdate(
    {
      _id: session._id,
      familyId,
      currentTokenHash: presentedHash,
      currentGeneration: payload.rgen,
      revokedAt: { $exists: false },
      expiresAt: { $gt: now },
      absoluteExpiresAt: { $gt: now },
    },
    {
      $set: {
        currentTokenHash: nextHash,
        currentGeneration: nextGeneration,
        previousTokenHash: presentedHash,
        previousGeneration: payload.rgen,
        previousUsedAt: now,
        lastUsedAt: now,
        expiresAt: new Date(now.getTime() + ttlSeconds * 1000),
        lastOrganizationId: organization.organizationId,
        ...(meta.ip ? { ip: meta.ip } : {}),
        ...(meta.userAgent ? { userAgent: meta.userAgent } : {}),
      },
      $inc: { rotationCount: 1 },
    },
    { new: true }
  );

  if (!rotated) {
    // A successor was minted above but is discarded — a loser never returns it.
    const current = await RefreshSessionModel.findOne({ familyId, userId: user._id });
    const failure = classifyRotationFailure({
      now: now.getTime(),
      presentedHash,
      session: current
        ? {
            currentGeneration: current.currentGeneration,
            previousTokenHash: current.previousTokenHash,
            previousUsedAt: current.previousUsedAt,
            revokedAt: current.revokedAt,
            expiresAt: current.expiresAt,
            absoluteExpiresAt: current.absoluteExpiresAt,
          }
        : null,
      graceMs: config.refreshRaceGraceMs,
    });

    if (failure === 'RACE') {
      logger.warn({ familyId, userId: user._id.toString() }, 'Concurrent refresh race detected');
      throw new AppError(
        SESSION_ERROR_CODES.REFRESH_RACE,
        'A concurrent refresh already rotated this session; retry with the updated cookie',
        409
      );
    }

    if (failure === 'REUSE') {
      const revoked = await revokeSessionFamily(familyId, 'refresh_reuse_detected');
      await recordAuditEvent({
        action: 'session.reuse_detected',
        userId: user._id.toString(),
        targetType: 'session',
        targetId: familyId,
        metadata: {
          revoked,
          presentedGeneration: payload.rgen,
          currentGeneration: current?.currentGeneration,
        },
        ...(meta.ip ? { ip: meta.ip } : {}),
        ...(meta.userAgent ? { userAgent: meta.userAgent } : {}),
      });
      throw new AppError(
        SESSION_ERROR_CODES.SESSION_REUSE_DETECTED,
        'Session has been revoked after credential reuse was detected',
        401
      );
    }

    if (failure === 'REVOKED') {
      throw new AppError(SESSION_ERROR_CODES.SESSION_REVOKED, 'Session has been revoked', 401);
    }
    if (failure === 'EXPIRED' || failure === 'ABSOLUTE_EXPIRED') {
      throw new AppError(SESSION_ERROR_CODES.SESSION_EXPIRED, 'Session has expired', 401);
    }

    await recordAuditEvent({
      action: 'session.security_failure',
      userId: user._id.toString(),
      targetType: 'session',
      targetId: familyId,
      metadata: { reason: 'rotation_cas_mismatch', presentedGeneration: payload.rgen },
    });
    throw new AppError(ERROR_CODES.TOKEN_INVALID, 'Invalid refresh token', 401);
  }

  const access = signAccessToken({
    userId: user._id.toString(),
    email: user.email,
    tokenGeneration: user.tokenGeneration,
    organizationId: organization.organizationId,
    role: organization.role,
    familyId,
  });

  // Sampled audit: one row per 10 rotations bounds write amplification.
  if (rotated.rotationCount === 1 || rotated.rotationCount % 10 === 0) {
    void recordAuditEvent({
      action: 'session.refreshed',
      userId: user._id.toString(),
      organizationId: organization.organizationId,
      targetType: 'session',
      targetId: familyId,
      metadata: { generation: nextGeneration, rotationCount: rotated.rotationCount },
    });
  }

  return {
    tokens: {
      accessToken: access.accessToken,
      refreshToken: nextRefreshToken,
      expiresIn: access.expiresIn,
    },
    familyId,
    organizationId: organization.organizationId,
    userId: user._id.toString(),
    generation: nextGeneration,
  };
}

/** Revoke one session family atomically. Idempotent. */
export async function revokeSessionFamily(
  familyId: string,
  reason: string
): Promise<boolean> {
  if (!familyId) return false;
  const now = new Date();
  const result = await RefreshSessionModel.findOneAndUpdate(
    { familyId, revokedAt: { $exists: false } },
    { $set: { revokedAt: now, revokedReason: reason.slice(0, 200) } },
    { new: false }
  );

  if (result) {
    await recordAuditEvent({
      action: 'session.revoked',
      userId: result.userId.toString(),
      targetType: 'session',
      targetId: familyId,
      metadata: { reason },
    });
    void publishSecurityEvent({
      type: 'session.revoked',
      userId: result.userId.toString(),
      sessionId: familyId,
    });
    return true;
  }
  return false;
}

/** Logout the current session only. */
export async function logoutCurrentSession(input: {
  userId: string;
  familyId?: string;
  refreshToken?: string;
}): Promise<{ revoked: boolean; familyId?: string }> {
  let familyId = input.familyId;

  if (!familyId && input.refreshToken) {
    try {
      familyId = verifyRefreshPayload(input.refreshToken).sid;
    } catch {
      familyId = undefined;
    }
  }

  if (!familyId) return { revoked: false };

  // Only revoke a session that belongs to this user.
  const session = await RefreshSessionModel.findOne({
    familyId,
    userId: input.userId,
  })
    .select('_id')
    .lean();
  if (!session) return { revoked: false, familyId };

  const revoked = await revokeSessionFamily(familyId, 'logout');
  return { revoked, familyId };
}

/** Revoke every session for a user (used by revoke-all and password change). */
export async function revokeAllUserSessions(
  userId: string,
  reason: string
): Promise<number> {
  const now = new Date();
  const result = await RefreshSessionModel.updateMany(
    { userId, revokedAt: { $exists: false } },
    { $set: { revokedAt: now, revokedReason: reason.slice(0, 200) } }
  );
  const count = result.modifiedCount ?? 0;
  await recordAuditEvent({
    action: 'sessions.revoked_all',
    userId,
    targetType: 'user',
    targetId: userId,
    metadata: { count, reason },
  });
  void publishSecurityEvent({ type: 'user.sessions_revoked_all', userId });
  return count;
}

/** Persist the organization selection for a session (selection only). */
export async function setSessionOrganization(
  familyId: string,
  userId: string,
  organizationId: string
): Promise<void> {
  await RefreshSessionModel.updateOne(
    { familyId, userId, revokedAt: { $exists: false } },
    { $set: { lastOrganizationId: organizationId, lastUsedAt: new Date() } }
  );
}

/** Count active sessions for a user (ops/tests). */
export async function countActiveSessions(userId: string): Promise<number> {
  return RefreshSessionModel.countDocuments({ userId, revokedAt: { $exists: false } });
}

/** Test/ops helper: current session state without secrets. */
export async function inspectSession(familyId: string): Promise<{
  familyId: string;
  userId: string;
  currentGeneration: number;
  rotationCount: number;
  revoked: boolean;
  revokedReason?: string;
  previousUsedAt?: Date;
  expiresAt: Date;
  absoluteExpiresAt: Date;
} | null> {
  const session = await RefreshSessionModel.findOne({ familyId }).lean();
  if (!session) return null;
  return {
    familyId: session.familyId,
    userId: session.userId.toString(),
    currentGeneration: session.currentGeneration,
    rotationCount: session.rotationCount,
    revoked: Boolean(session.revokedAt),
    ...(session.revokedReason ? { revokedReason: session.revokedReason } : {}),
    ...(session.previousUsedAt ? { previousUsedAt: session.previousUsedAt } : {}),
    expiresAt: session.expiresAt,
    absoluteExpiresAt: session.absoluteExpiresAt,
  };
}

/** Read env-derived allowlist for cookie endpoints (used by origin middleware). */
export function trustedOriginValues(): string[] {
  const env = getEnvConfig();
  const values: string[] = [];
  if (env.PUBLIC_APP_URL) values.push(env.PUBLIC_APP_URL);
  if (env.TRUSTED_ORIGINS) {
    values.push(...env.TRUSTED_ORIGINS.split(',').map((v) => v.trim()).filter(Boolean));
  }
  if (env.NODE_ENV !== 'production') {
    values.push('http://localhost:5173', 'http://127.0.0.1:5173');
  }
  return values;
}
