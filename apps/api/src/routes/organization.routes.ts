// =============================================================================
// Organization Routes — Security-Hardened
// =============================================================================

import { Router, Request, Response, NextFunction, type Router as RouterType } from 'express';
import { z } from 'zod';
import { CreateOrganizationInputSchema, InviteMemberInputSchema } from '@ai-coworker/shared';
import { ERROR_CODES } from '@ai-coworker/shared';
import { requireAuth, requireOrgRole } from '../middleware/auth.middleware.js';
import { AppError } from '../middleware/error-handler.js';
import {
  OrganizationModel,
  OrgMembershipModel,
  UserModel,
} from '@ai-coworker/database';
import { countOrgOwners, isValidObjectId } from '../services/auth.service.js';
import { createLogger } from '../lib/logger.js';

const logger = createLogger('org-routes');

export const organizationRouter: RouterType = Router();

/** Settings that owners/admins may change. */
const OrganizationSettingsSchema = z.object({
  defaultLLMProvider: z.enum(['deepseek', 'qwen', 'openai', 'openai-compatible']).optional(),
  defaultModel: z.string().max(200).optional(),
  maxEmployees: z.number().int().min(1).max(1000).optional(),
  allowExternalIntegrations: z.boolean().optional(),
  toolPolicy: z
    .object({
      disabledTools: z.array(z.string().max(200)).max(100).optional(),
      enabledTools: z.array(z.string().max(200)).max(100).optional(),
      maxRiskLevel: z.enum(['read', 'write_reversible', 'external_action', 'financial']).optional(),
      requireApprovalForRisks: z
        .array(z.enum(['read', 'write_reversible', 'external_action', 'financial']))
        .optional(),
      allowedDomains: z.array(z.string().max(253)).max(50).optional(),
      workspaceRoot: z.string().max(1024).optional(),
      maxOutputBytes: z.number().int().min(256).max(1_048_576).optional(),
      maxDurationMs: z.number().int().min(100).max(120_000).optional(),
    })
    .optional(),
});

const UpdateOrganizationSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  settings: OrganizationSettingsSchema.optional(),
});

// All organization routes require authentication
organizationRouter.use(requireAuth);

/**
 * GET /organizations - List user's organizations
 */
organizationRouter.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const memberships = await OrgMembershipModel.find({ userId: req.user!.id }).populate(
      'organizationId'
    );

    const organizations = memberships
      .filter((m) => m.organizationId && (m.organizationId as any).isActive)
      .map((m) => ({
        id: (m.organizationId as any)._id.toString(),
        name: (m.organizationId as any).name,
        slug: (m.organizationId as any).slug,
        role: m.role,
        createdAt: (m.organizationId as any).createdAt.toISOString(),
      }));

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
 * POST /organizations - Create a new organization
 */
organizationRouter.post('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const input = CreateOrganizationInputSchema.parse(req.body);

    // Generate unique slug with retry on duplicate key
    const baseSlug = input.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 50);

    let slug = baseSlug;
    let counter = 1;
    let org;

    // Retry loop on duplicate slug (unique index) — bounded by the counter guard.
    for (;;) {
      try {
        org = await OrganizationModel.create({
          name: input.name.trim(),
          slug,
          ownerId: req.user!.id,
        });
        break;
      } catch (err: any) {
        if (err?.code === 11000) {
          slug = `${baseSlug}-${counter}`;
          counter++;
          if (counter > 100) {
            throw new AppError(ERROR_CODES.INTERNAL_ERROR, 'Failed to generate unique organization slug');
          }
          continue;
        }
        throw err;
      }
    }

    // Add creator as owner
    await OrgMembershipModel.create({
      organizationId: org._id,
      userId: req.user!.id,
      role: 'owner',
    });

    logger.info({ orgId: org._id, userId: req.user!.id }, 'Organization created');

    res.status(201).json({
      success: true,
      data: {
        id: org._id.toString(),
        name: org.name,
        slug: org.slug,
        role: 'owner',
        createdAt: org.createdAt.toISOString(),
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
 * GET /organizations/:id - Get organization details
 * SECURITY FIX (VULN-3): Verifies membership against URL param org ID
 */
organizationRouter.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.id!;

    if (!isValidObjectId(orgId)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID format');
    }

    // Verify user is a member of THIS specific organization
    const membership = await OrgMembershipModel.findOne({
      organizationId: orgId,
      userId: req.user!.id,
    });

    if (!membership) {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'Not a member of this organization');
    }

    const org = await OrganizationModel.findById(orgId);
    if (!org) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Organization not found');
    }

    // Get member count
    const memberCount = await OrgMembershipModel.countDocuments({ organizationId: orgId });

    res.json({
      success: true,
      data: {
        id: org._id.toString(),
        name: org.name,
        slug: org.slug,
        role: membership.role,
        settings: org.settings,
        memberCount,
        isActive: org.isActive,
        createdAt: org.createdAt.toISOString(),
        updatedAt: org.updatedAt.toISOString(),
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
 * PATCH /organizations/:id - Update organization (admin/owner only)
 * SECURITY FIX (VULN-3): requireOrgRole now validates against URL param org ID
 */
organizationRouter.patch('/:id', requireOrgRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.id;

    const org = await OrganizationModel.findById(orgId);
    if (!org) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'Organization not found');
    }

    // Validated partial update (prevents arbitrary settings injection).
    const input = UpdateOrganizationSchema.parse(req.body ?? {});

    if (input.name !== undefined) {
      org.name = input.name.trim();
    }
    if (input.settings !== undefined) {
      const current = (org.settings ?? {}) as Record<string, unknown>;
      const next: Record<string, unknown> = { ...current, ...input.settings };
      if (input.settings.toolPolicy !== undefined) {
        next.toolPolicy = {
          ...((current.toolPolicy as Record<string, unknown> | undefined) ?? {}),
          ...input.settings.toolPolicy,
        };
      }
      org.settings = next as typeof org.settings;
    }

    await org.save();

    logger.info({ orgId, userId: req.user!.id }, 'Organization updated');

    res.json({
      success: true,
      data: {
        id: org._id.toString(),
        name: org.name,
        slug: org.slug,
        settings: org.settings,
        updatedAt: org.updatedAt.toISOString(),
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
 * GET /organizations/:id/members - List organization members (admin/owner only)
 */
organizationRouter.get('/:id/members', requireOrgRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.id;

    const memberships = await OrgMembershipModel.find({ organizationId: orgId })
      .populate('userId', 'name email avatarUrl')
      .sort({ joinedAt: 1 });

    const members = memberships.map((m) => ({
      id: m._id.toString(),
      userId: (m.userId as any)._id.toString(),
      name: (m.userId as any).name,
      email: (m.userId as any).email,
      avatarUrl: (m.userId as any).avatarUrl,
      role: m.role,
      joinedAt: m.joinedAt.toISOString(),
    }));

    res.json({
      success: true,
      data: members,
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
 * POST /organizations/:id/members - Invite/add member (admin/owner only)
 * SECURITY FIX: Cannot add someone as owner (only owner can transfer ownership)
 */
organizationRouter.post('/:id/members', requireOrgRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.id;
    const input = InviteMemberInputSchema.parse(req.body);

    // Prevent non-owners from adding owners
    const currentUserRole = req.user!.role;
    if (input.role === 'owner' && currentUserRole !== 'owner') {
      throw new AppError(ERROR_CODES.FORBIDDEN, 'Only owners can assign the owner role');
    }

    // Find user by email
    const user = await UserModel.findOne({ email: input.email.toLowerCase() });
    if (!user) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'User not found. They must register first.');
    }

    // Check if already a member
    const existing = await OrgMembershipModel.findOne({
      organizationId: orgId,
      userId: user._id,
    });

    if (existing) {
      throw new AppError(ERROR_CODES.ALREADY_EXISTS, 'User is already a member of this organization');
    }

    // Add member
    const membership = await OrgMembershipModel.create({
      organizationId: orgId,
      userId: user._id,
      role: input.role,
      invitedBy: req.user!.id,
    });

    logger.info({ orgId, userId: user._id, role: input.role }, 'Member added to organization');

    res.status(201).json({
      success: true,
      data: {
        id: membership._id.toString(),
        userId: user._id.toString(),
        name: user.name,
        email: user.email,
        role: membership.role,
        joinedAt: membership.joinedAt.toISOString(),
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
 * DELETE /organizations/:id/members/:userId - Remove member (admin/owner only)
 * SECURITY FIX (VULN-4): Prevents removing the last owner
 */
organizationRouter.delete('/:id/members/:userId', requireOrgRole('owner', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.id!;
    const targetUserId = req.params.userId!;

    if (!isValidObjectId(targetUserId)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid user ID format');
    }

    // Cannot remove yourself this way
    if (targetUserId === req.user!.id) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Cannot remove yourself. Use leave organization instead.');
    }

    // Check target membership
    const targetMembership = await OrgMembershipModel.findOne({
      organizationId: orgId,
      userId: targetUserId,
    });

    if (!targetMembership) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'User is not a member of this organization');
    }

    // VULN-4: If target is an owner, ensure there will still be at least one owner
    if (targetMembership.role === 'owner') {
      const ownerCount = await countOrgOwners(orgId);
      if (ownerCount <= 1) {
        throw new AppError(
          ERROR_CODES.FORBIDDEN,
          'Cannot remove the last owner. Transfer ownership to another member first.'
        );
      }
    }

    await OrgMembershipModel.deleteOne({ _id: targetMembership._id });

    logger.info({ orgId, removedUserId: targetUserId, byUserId: req.user!.id }, 'Member removed');

    res.json({
      success: true,
      data: { message: 'Member removed successfully' },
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
 * PATCH /organizations/:id/members/:userId/role - Update member role (owner only)
 * SECURITY FIX (VULN-4): Prevents demoting the last owner, prevents self-demotion of last owner
 */
organizationRouter.patch('/:id/members/:userId/role', requireOrgRole('owner'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.id!;
    const targetUserId = req.params.userId!;
    const { role } = req.body;

    if (!isValidObjectId(targetUserId)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid user ID format');
    }

    if (!role || !['owner', 'admin', 'member'].includes(role)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Valid role (owner, admin, or member) is required');
    }

    const membership = await OrgMembershipModel.findOne({
      organizationId: orgId,
      userId: targetUserId,
    });

    if (!membership) {
      throw new AppError(ERROR_CODES.NOT_FOUND, 'User is not a member of this organization');
    }

    // If changing FROM owner role, ensure at least one owner remains
    if (membership.role === 'owner' && role !== 'owner') {
      const ownerCount = await countOrgOwners(orgId);
      if (ownerCount <= 1) {
        throw new AppError(
          ERROR_CODES.FORBIDDEN,
          'Cannot demote the last owner. Transfer ownership to another member first.'
        );
      }
    }

    // If promoting TO owner, that's fine (multiple owners allowed)
    membership.role = role;
    await membership.save();

    logger.info({ orgId, targetUserId, oldRole: membership.role, newRole: role }, 'Member role updated');

    res.json({
      success: true,
      data: {
        userId: targetUserId,
        role: membership.role,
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
