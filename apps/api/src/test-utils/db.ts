// =============================================================================
// Real MongoDB Test Harness
// =============================================================================
// Fails loudly (never skips) when the database is unreachable.

import mongoose from 'mongoose';
import {
  UserModel,
  OrganizationModel,
  OrgMembershipModel,
  EmployeeModel,
  TaskModel,
  TaskEventModel,
  AgentSessionModel,
  AgentMessageModel,
  AgentExecutionStepModel,
  ApprovalModel,
  ToolExecutionReceiptModel,
  OrgToolConfigModel,
  RefreshSessionModel,
  AuditLogModel,
  LLMProviderConfigModel,
} from '@ai-coworker/database';

const MONGO_URI = process.env.MONGODB_URI ?? 'mongodb://127.0.0.1:27017';
const DB_NAME = process.env.MONGODB_DB_NAME ?? 'ai_coworker_integration';

export class IntegrationInfraError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntegrationInfraError';
  }
}

/**
 * Connect to the real database. Throws a descriptive error if unavailable so
 * the suite fails instead of silently skipping.
 */
export async function connectTestDb(): Promise<void> {
  if (mongoose.connection.readyState === 1) return;

  try {
    await mongoose.connect(MONGO_URI, {
      dbName: DB_NAME,
      serverSelectionTimeoutMS: 5_000,
      maxPoolSize: 5,
    });

    // Deterministic environment: start from an empty database so stale indexes
    // from earlier runs cannot mask or create conflicts.
    if (!DB_NAME.includes('integration') && !DB_NAME.includes('test')) {
      throw new IntegrationInfraError(
        `Refusing to drop non-test database '${DB_NAME}'. Set MONGODB_DB_NAME to a *_integration or *_test database.`
      );
    }
    await mongoose.connection.dropDatabase();

    // Ensure indexes (unique constraints) exist before assertions run.
    await Promise.all([
      ApprovalModel.init(),
      ToolExecutionReceiptModel.init(),
      AgentSessionModel.init(),
      OrgMembershipModel.init(),
      TaskModel.init(),
    ]);
  } catch (error) {
    throw new IntegrationInfraError(
      `MongoDB integration tests require a reachable server at ${MONGO_URI} (db: ${DB_NAME}). ` +
        `Connection failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

export async function disconnectTestDb(): Promise<void> {
  if (mongoose.connection.readyState === 0) return;
  await mongoose.disconnect();
}

/** Remove all documents from every collection used by the platform. */
export async function clearTestDb(): Promise<void> {
  await Promise.all([
    UserModel.deleteMany({}),
    OrganizationModel.deleteMany({}),
    OrgMembershipModel.deleteMany({}),
    EmployeeModel.deleteMany({}),
    TaskModel.deleteMany({}),
    TaskEventModel.deleteMany({}),
    AgentSessionModel.deleteMany({}),
    AgentMessageModel.deleteMany({}),
    AgentExecutionStepModel.deleteMany({}),
    ApprovalModel.deleteMany({}),
    ToolExecutionReceiptModel.deleteMany({}),
    OrgToolConfigModel.deleteMany({}),
    LLMProviderConfigModel.deleteMany({}),
    RefreshSessionModel.deleteMany({}),
    AuditLogModel.deleteMany({}),
  ]);
}

export interface TestActor {
  userId: string;
  organizationId: string;
  email: string;
  role: 'owner' | 'admin' | 'member';
}

/** Create a user + organization + membership in one call. */
export async function createActor(
  options: {
    email?: string;
    orgName?: string;
    role?: 'owner' | 'admin' | 'member';
    user?: string;
  } = {}
): Promise<TestActor> {
  const email = options.email ?? `user-${new mongoose.Types.ObjectId().toString()}@example.test`;
  const orgName = options.orgName ?? `Org ${new mongoose.Types.ObjectId().toString()}`;
  const role = options.role ?? 'owner';

  const user = await UserModel.create({
    email,
    name: options.user ?? 'Test User',
    passwordHash: 'not-used-in-integration-tests',
    tokenGeneration: 0,
  });

  const org = await OrganizationModel.create({
    name: orgName,
    slug: `org-${new mongoose.Types.ObjectId().toString()}`,
    ownerId: user._id,
  });

  await OrgMembershipModel.create({
    organizationId: org._id,
    userId: user._id,
    role,
  });

  return {
    userId: user._id.toString(),
    organizationId: org._id.toString(),
    email,
    role,
  };
}

/** Create an active employee owned by an organization. */
export async function createEmployee(
  organizationId: string,
  createdBy: string,
  overrides: Record<string, unknown> = {}
): Promise<string> {
  const employee = await EmployeeModel.create({
    organizationId,
    name: 'Test Employee',
    systemPrompt: 'You are a test employee.',
    providerType: 'deepseek',
    modelName: 'deepseek-chat',
    temperature: 0.5,
    maxTokens: 512,
    allowedTools: [],
    memoryScopes: ['employee', 'task'],
    maxSteps: 5,
    timeoutSeconds: 60,
    maxCostUsd: 1,
    status: 'active',
    createdBy,
    version: 1,
    ...overrides,
  });
  return employee._id.toString();
}

export { mongoose };
