// =============================================================================
// AI Employee Routes — CRUD + Status Management
// =============================================================================

import { Router, Request, Response, NextFunction, type Router as RouterType } from 'express';
import {
  CreateEmployeeInputSchema,
  UpdateEmployeeInputSchema,
  PublishAgentInputSchema,
  RollbackAgentVersionInputSchema,
  EmployeeStatusSchema,
} from '@ai-coworker/shared';
import { ERROR_CODES } from '@ai-coworker/shared';
import { requireAuth, requireOrgRole } from '../middleware/auth.middleware.js';
import { AppError } from '../middleware/error-handler.js';
import {
  createEmployee,
  publishAgent,
  rollbackAgentVersion,
  listEmployeeVersionsService,
  getEmployeeVersionService,
  getEmployee,
  listEmployees,
  updateEmployee,
  changeEmployeeStatus,
  deleteEmployee,
} from '../services/employee.service.js';
import { isValidObjectId } from '../services/auth.service.js';

export const employeeRouter: RouterType = Router();

// All employee routes require authentication
employeeRouter.use(requireAuth);

/**
 * GET /organizations/:orgId/employees - List employees
 */
employeeRouter.get('/organizations/:orgId/employees', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.orgId!;
    const userId = req.user!.id;

    if (!isValidObjectId(orgId)) {
      throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');
    }

    const status = req.query.status as string | undefined;
    const search = req.query.search as string | undefined;
    const page = parseInt(req.query.page as string) || 1;
    const limit = Math.min(parseInt(req.query.limit as string) || 20, 100);

    const result = await listEmployees(orgId, userId, {
      status: status && EmployeeStatusSchema.safeParse(status).success ? (status as any) : undefined,
      search,
      page,
      limit,
    });

    res.json({
      success: true,
      data: result.employees,
      pagination: {
        page,
        limit,
        total: result.total,
        totalPages: Math.ceil(result.total / limit),
        hasNext: page * limit < result.total,
        hasPrev: page > 1,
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
 * POST /organizations/:orgId/employees - Create employee
 */
employeeRouter.post(
  '/organizations/:orgId/employees',
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = req.params.orgId!;
      const userId = req.user!.id;

      if (!isValidObjectId(orgId)) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid organization ID');
      }

      const input = CreateEmployeeInputSchema.parse(req.body);
      const employee = await createEmployee(orgId, userId, input);

      res.status(201).json({
        success: true,
        data: employee,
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
 * GET /organizations/:orgId/employees/:id - Get employee details
 */
employeeRouter.get(
  '/organizations/:orgId/employees/:id/versions',
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const versions = await listEmployeeVersionsService(
        req.params.id as string,
        req.params.orgId as string,
        req.user!.id
      );
      res.json({ success: true, data: versions });
    } catch (error) {
      next(error);
    }
  }
);

employeeRouter.get(
  '/organizations/:orgId/employees/:id/versions/:version',
  requireAuth,
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const version = await getEmployeeVersionService(
        req.params.id as string,
        req.params.orgId as string,
        req.user!.id,
        Number(req.params.version)
      );
      res.json({ success: true, data: version });
    } catch (error) {
      next(error);
    }
  }
);
employeeRouter.post(
  '/organizations/:orgId/employees/:id/publish',
  requireAuth,
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = PublishAgentInputSchema.parse(req.body);
      const employee = await publishAgent(req.params.id as string, req.params.orgId as string, req.user!.id, input);
      res.json({ success: true, data: employee });
    } catch (error) {
      next(error);
    }
  }
);

employeeRouter.post(
  '/organizations/:orgId/employees/:id/versions/:version/rollback',
  requireAuth,
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = RollbackAgentVersionInputSchema.parse(req.body);
      const employee = await rollbackAgentVersion(
        req.params.id as string,
        req.params.orgId as string,
        req.user!.id,
        Number(req.params.version),
        input
      );
      res.json({ success: true, data: employee });
    } catch (error) {
      next(error);
    }
  }
);
employeeRouter.get('/organizations/:orgId/employees/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const orgId = req.params.orgId!;
    const employeeId = req.params.id!;
    const userId = req.user!.id;

    const employee = await getEmployee(employeeId, orgId, userId);

    res.json({
      success: true,
      data: employee,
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
 * PATCH /organizations/:orgId/employees/:id - Update employee
 */
employeeRouter.patch(
  '/organizations/:orgId/employees/:id',
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = req.params.orgId!;
      const employeeId = req.params.id!;
      const userId = req.user!.id;

      const input = UpdateEmployeeInputSchema.parse(req.body);
      const employee = await updateEmployee(employeeId, orgId, userId, input);

      res.json({
        success: true,
        data: employee,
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
 * POST /organizations/:orgId/employees/:id/status - Change employee status
 */
employeeRouter.post(
  '/organizations/:orgId/employees/:id/status',
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = req.params.orgId!;
      const employeeId = req.params.id!;
      const userId = req.user!.id;

      const { status } = req.body;
      const parsed = EmployeeStatusSchema.safeParse(status);
      if (!parsed.success) {
        throw new AppError(ERROR_CODES.VALIDATION_ERROR, 'Invalid status value');
      }

      const employee = await changeEmployeeStatus(employeeId, orgId, userId, parsed.data);

      res.json({
        success: true,
        data: employee,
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
 * DELETE /organizations/:orgId/employees/:id - Delete employee
 */
employeeRouter.delete(
  '/organizations/:orgId/employees/:id',
  requireOrgRole('owner', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orgId = req.params.orgId!;
      const employeeId = req.params.id!;
      const userId = req.user!.id;

      await deleteEmployee(employeeId, orgId, userId);

      res.json({
        success: true,
        data: { message: 'Employee deleted successfully' },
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
