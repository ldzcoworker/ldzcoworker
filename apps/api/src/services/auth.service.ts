// =============================================================================
// Authentication Service — Security-Hardened
// =============================================================================

import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { getAuthConfig } from '@ai-coworker/config';
import type {
  JwtPayload,
  AuthTokens,
  SafeUser,
  SafeOrganization,
  LoginResponse,
  OrgRole,
} from '@ai-coworker/shared';
import { ERROR_CODES } from '@ai-coworker/shared';
import { AppError } from '../middleware/error-handler.js';
import {
  UserModel,
  OrganizationModel,
  OrgMembershipModel,
  type IUserDocument,
} from '@ai-coworker/database';
import { createLogger } from '../lib/logger.js';
import { publishSecurityEvent } from '../realtime/security-channel.js';
import {
  createSession,
  rotateSession,
  signAccessToken,
  revokeAllUserSessions,
  setSessionOrganization,
  verifyRefreshPayload,
  type SessionClientMeta,
} from './session.service.js';

const logger = createLogger('auth-service');

/**
 * Generate a slug from organization name
 */
function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 50);
}

/**
 * Validate that a string is a valid MongoDB ObjectId
 */
export function isValidObjectId(id: string): boolean {
  return mongoose.Types.ObjectId.isValid(id);
}

/**
 * Convert user document to safe user object
 */
export function toSafeUser(user: IUserDocument): SafeUser {
  return {
    id: user._id.toString(),
    email: user.email,
    name: user.name,
    avatarUrl: user.avatarUrl,
    isActive: user.isActive,
    createdAt: user.createdAt.toISOString(),
  };
}

/**
 * Hash a password
 */
export async function hashPassword(password: string): Promise<string> {
  const saltRounds = 12;
  return bcrypt.hash(password, saltRounds);
}

/**
 * Verify a password against a hash
 */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

/**
 * Verify and decode an access token — validates tokenGeneration
 */
export async function verifyAccessToken(token: string): Promise<JwtPayload> {
  const config = getAuthConfig();

  let decoded: JwtPayload;
  try {
    decoded = jwt.verify(token, config.accessTokenSecret) as JwtPayload;
  } catch (error) {
    if (error instanceof jwt.TokenExpiredError) {
      throw new AppError(ERROR_CODES.TOKEN_EXPIRED, 'Access token expired');
    }
    if (error instanceof jwt.JsonWebTokenError) {
      throw new AppError(ERROR_CODES.TOKEN_INVALID, 'Invalid access token');
    }
    throw error;
  }

  if (decoded.type !== 'access') {
    throw new AppError(ERROR_CODES.TOKEN_INVALID, 'Invalid token type');
  }

  // Validate token generation counter against current user state
  const user = await UserModel.findById(decoded.sub).select('tokenGeneration isActive');
  if (!user || !user.isActive) {
    throw new AppError(ERROR_CODES.UNAUTHORIZED, 'User not found or deactivated');
  }
  if (decoded.gen !== user.tokenGeneration) {
    throw new AppError(ERROR_CODES.TOKEN_INVALID, 'Token has been invalidated');
  }

  return decoded;
}

/**
 * Verify and decode a refresh token — signature/type plus global generation.
 * Session-family state is validated by `rotateSession`.
 */
export async function verifyRefreshToken(token: string): Promise<JwtPayload> {
  const decoded = verifyRefreshPayload(token);
  const user = await UserModel.findById(decoded.sub).select('tokenGeneration isActive');
  if (!user || !user.isActive) {
    throw new AppError(ERROR_CODES.UNAUTHORIZED, 'User not found or deactivated');
  }
  if (decoded.gen !== user.tokenGeneration) {
    throw new AppError(ERROR_CODES.TOKEN_INVALID, 'Refresh token has been invalidated');
  }
  return decoded;
}

/**
 * Register a new user with their first organization
 * Uses atomic slug generation to prevent race conditions (VULN-5)
 */
export async function register(
  input: {
    email: string;
    password: string;
    name: string;
    organizationName: string;
  },
  meta: SessionClientMeta = {}
): Promise<LoginResponse> {
  const normalizedEmail = input.email.toLowerCase().trim();

  // Check if user already exists
  const existingUser = await UserModel.findOne({ email: normalizedEmail });
  if (existingUser) {
    throw new AppError(ERROR_CODES.ALREADY_EXISTS, 'An account with this email already exists');
  }

  // Hash password
  const passwordHash = await hashPassword(input.password);

  // Create user
  const user = await UserModel.create({
    email: normalizedEmail,
    name: input.name.trim(),
    passwordHash,
    tokenGeneration: 0,
  });

  // Generate unique slug with retry on duplicate key (VULN-5 fix)
  const baseSlug = generateSlug(input.organizationName);
  let slug = baseSlug;
  let slugCounter = 1;
  let organization;

  // Retry loop on duplicate slug (unique index) — bounded by the counter guard.
  for (;;) {
    try {
      organization = await OrganizationModel.create({
        name: input.organizationName.trim(),
        slug,
        ownerId: user._id,
      });
      break; // Success
    } catch (err: any) {
      // Duplicate key error (MongoDB code 11000) — retry with incremented counter
      if (err?.code === 11000) {
        slug = `${baseSlug}-${slugCounter}`;
        slugCounter++;
        if (slugCounter > 100) {
          throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Failed to generate unique organization slug');
        }
        continue;
      }
      throw err;
    }
  }

  // Create membership (user is owner of their org)
  await OrgMembershipModel.create({
    organizationId: organization._id,
    userId: user._id,
    role: 'owner',
  });

  logger.info({ userId: user._id, orgId: organization._id }, 'User registered successfully');

  const session = await createSession(user, {
    organizationId: organization._id.toString(),
    role: 'owner',
    ...(meta.ip ? { ip: meta.ip } : {}),
    ...(meta.userAgent ? { userAgent: meta.userAgent } : {}),
  });

  return {
    user: toSafeUser(user),
    tokens: session.tokens,
    organizations: [
      {
        id: organization._id.toString(),
        name: organization.name,
        slug: organization.slug,
        role: 'owner',
      },
    ],
  };
}

/**
 * Login a user
 */
export async function login(
  email: string,
  password: string,
  meta: SessionClientMeta = {}
): Promise<LoginResponse> {
  const normalizedEmail = email.toLowerCase().trim();

  // Find user with password hash and tokenGeneration
  const user = await UserModel.findOne({ email: normalizedEmail }).select('+passwordHash +tokenGeneration');
  if (!user) {
    throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid email or password');
  }

  if (!user.isActive) {
    throw new AppError(ERROR_CODES.FORBIDDEN, 'Account is deactivated');
  }

  // Verify password
  const isValid = await verifyPassword(password, user.passwordHash);
  if (!isValid) {
    throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Invalid email or password');
  }

  // Update last login
  user.lastLoginAt = new Date();
  await user.save();

  // Get user's organizations
  const memberships = await OrgMembershipModel.find({ userId: user._id }).populate('organizationId');
  const organizations: SafeOrganization[] = memberships
    .filter((m) => m.organizationId && (m.organizationId as any).isActive)
    .map((m) => ({
      id: (m.organizationId as any)._id.toString(),
      name: (m.organizationId as any).name,
      slug: (m.organizationId as any).slug,
      role: m.role,
    }));

  if (organizations.length === 0) {
    throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'User has no organization membership');
  }

  // Use first organization as default
  const defaultOrg = organizations[0]!;
  const session = await createSession(user, {
    organizationId: defaultOrg.id,
    role: defaultOrg.role,
    ...(meta.ip ? { ip: meta.ip } : {}),
    ...(meta.userAgent ? { userAgent: meta.userAgent } : {}),
  });

  logger.info({ userId: user._id }, 'User logged in successfully');

  return {
    user: toSafeUser(user),
    tokens: session.tokens,
    organizations,
  };
}

/**
 * Refresh access token using a refresh credential.
 * Delegates to the authoritative session-family CAS rotation.
 */
export async function refreshAccessToken(
  refreshToken: string,
  meta: SessionClientMeta = {}
): Promise<AuthTokens> {
  const rotated = await rotateSession(refreshToken, meta);
  return rotated.tokens;
}

/**
 * Get user profile
 */
export async function getUserProfile(userId: string): Promise<SafeUser> {
  const user = await UserModel.findById(userId);
  if (!user) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found');
  }
  return toSafeUser(user);
}

/**
 * Update user profile
 */
export async function updateUserProfile(
  userId: string,
  updates: { name?: string; avatarUrl?: string }
): Promise<SafeUser> {
  const user = await UserModel.findById(userId);
  if (!user) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found');
  }

  if (updates.name !== undefined) {
    user.name = updates.name.trim();
  }
  if (updates.avatarUrl !== undefined) {
    user.avatarUrl = updates.avatarUrl;
  }

  await user.save();
  logger.info({ userId }, 'User profile updated');

  return toSafeUser(user);
}

/**
 * Change user password — increments tokenGeneration to invalidate ALL existing tokens (VULN-1 fix)
 */
export async function changePassword(
  userId: string,
  currentPassword: string,
  newPassword: string
): Promise<void> {
  const user = await UserModel.findById(userId).select('+passwordHash +tokenGeneration');
  if (!user) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found');
  }

  const isValid = await verifyPassword(currentPassword, user.passwordHash);
  if (!isValid) {
    throw new AppError(ERROR_CODES.INVALID_CREDENTIALS, 'Current password is incorrect');
  }

  user.passwordHash = await hashPassword(newPassword);
  user.tokenGeneration += 1; // Invalidate all existing tokens
  await user.save();

  await revokeAllUserSessions(userId, 'password_changed');
  void publishSecurityEvent({ type: 'user.password_changed', userId });
  logger.info({ userId, newGeneration: user.tokenGeneration }, 'Password changed — all sessions invalidated');
}

/**
 * Logout — increments tokenGeneration to invalidate ALL existing tokens
 */
export async function logoutAllSessions(userId: string): Promise<void> {
  const user = await UserModel.findById(userId).select('+tokenGeneration');
  if (!user) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found');
  }

  user.tokenGeneration += 1;
  await user.save();
  await revokeAllUserSessions(userId, 'revoke_all');

  logger.info({ userId, newGeneration: user.tokenGeneration }, 'All sessions revoked');
}

/**
 * Get user's organizations
 */
export async function getUserOrganizations(userId: string): Promise<SafeOrganization[]> {
  const memberships = await OrgMembershipModel.find({ userId }).populate('organizationId');

  return memberships
    .filter((m) => m.organizationId && (m.organizationId as any).isActive)
    .map((m) => ({
      id: (m.organizationId as any)._id.toString(),
      name: (m.organizationId as any).name,
      slug: (m.organizationId as any).slug,
      role: m.role,
    }));
}

/**
 * Switch active organization (returns new tokens with updated org context)
 * Validates ObjectId format (VULN-7 fix)
 */
export async function switchOrganization(
  userId: string,
  orgId: string,
  familyId?: string
): Promise<{ accessToken: string; expiresIn: number }> {
  // Validate ObjectId format
  if (!isValidObjectId(orgId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID format');
  }

  const user = await UserModel.findById(userId).select('+tokenGeneration');
  if (!user) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found');
  }

  // Verify membership
  const membership = await OrgMembershipModel.findOne({
    userId,
    organizationId: orgId,
  });

  if (!membership) {
    throw new AppError(ERROR_CODES.FORBIDDEN, 'You are not a member of this organization');
  }

  const org = await OrganizationModel.findById(orgId);
  if (!org || !org.isActive) {
    throw new AppError(ERROR_CODES.NOT_FOUND, 'Organization not found or inactive');
  }

  if (familyId) {
    await setSessionOrganization(familyId, userId, orgId);
  }

  const access = signAccessToken({
    userId,
    email: user.email,
    tokenGeneration: user.tokenGeneration,
    organizationId: orgId,
    role: membership.role,
    ...(familyId ? { familyId } : {}),
  });

  logger.info({ userId, orgId }, 'Switched organization');

  return access;
}

/**
 * Verify that a user is a member of a specific organization and return their role.
 * Used by middleware to validate URL param org IDs against actual membership (VULN-3 fix).
 */
export async function verifyOrgMembership(
  userId: string,
  orgId: string
): Promise<{ role: OrgRole }> {
  if (!isValidObjectId(orgId)) {
    throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID format');
  }

  const membership = await OrgMembershipModel.findOne({ userId, organizationId: orgId });
  if (!membership) {
    throw new AppError(ERROR_CODES.FORBIDDEN, 'Not a member of this organization');
  }

  return { role: membership.role };
}

/**
 * Count owners in an organization (VULN-4 helper)
 */
export async function countOrgOwners(orgId: string): Promise<number> {
  return OrgMembershipModel.countDocuments({ organizationId: orgId, role: 'owner' });
}
