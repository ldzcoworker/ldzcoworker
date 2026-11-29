// =============================================================================
// GA2 direct execution worker (P29-5.2B.3c Gate A)
// =============================================================================
// Directly executes a task with v2 fallback protocol, bypassing BullMQ.
// This proves the compiled multi-provider path works through a native child
// process without depending on the singleton runtime manager.
//
// Environment variables:
//   MONGODB_URI, MONGODB_DB_NAME, REDIS_URL — database connections
//   TASK_ID, ORGANIZATION_ID — task to execute
//
// Compiled to dist by `pnpm build`.

// NOTE: Do NOT import test-utils/env.js here. This fixture receives its
// environment from the parent process and must preserve the parent's
// encryption key for credential decryption.
import { connectDatabase, disconnectDatabase } from '../../lib/database.js';
import { connectRedis, disconnectRedis } from '../../lib/redis.js';
import { createWorkerRuntime, getWorkerRegistry } from '../../runtime/host.js';
import { createFallbackProviderProtocol } from '../../runtime/attempt-ledger.js';
import { setWorkerIdentity } from '../../runtime/ports.js';
import { prepareAttemptIndexes, TaskModel } from '@ai-coworker/database';

async function main(): Promise<void> {
  const dbName = process.env.MONGODB_DB_NAME ?? '';
  if (process.env.NODE_ENV !== 'test' || !dbName.includes('integration')) {
    process.stderr.write('ga2-direct-exec-worker refuses non-integration database\n');
    process.exit(2);
  }

  const taskId = process.env.TASK_ID;
  const organizationId = process.env.ORGANIZATION_ID;
  if (!taskId || !organizationId) {
    process.stderr.write('ga2-direct-exec-worker requires TASK_ID and ORGANIZATION_ID\n');
    process.exit(2);
  }

  await connectDatabase();
  await connectRedis();
  await prepareAttemptIndexes();
  // Initialize worker registry so createWorkerRuntime includes workerId in deps
  getWorkerRegistry();
  setWorkerIdentity(`ga2-direct-${process.pid}`);

  const protocol = createFallbackProviderProtocol();
  const manager = createWorkerRuntime(protocol);

  process.stdout.write(`ga2-exec-start:${process.pid}\n`);

  try {
    const result = await manager.executeTask({ taskId, organizationId });
    // Read task error from DB for diagnostics
    const taskDoc = await TaskModel.findById(taskId).lean();
    const taskError = taskDoc?.error ?? '';
    process.stdout.write(`ga2-exec-done:${result.status}:${result.taskId}:${result.reason ?? ''}:dberr=${taskError}\n`);
  } catch (err) {
    // Extract full cause chain
    const msg = err instanceof Error ? err.message : String(err);
    const causes: string[] = [];
    let current: unknown = err;
    while (current instanceof Error && current.cause) {
      current = current.cause;
      causes.push(current instanceof Error ? `${current.name}:${current.message}` : String(current));
    }
    process.stdout.write(`ga2-exec-error:${msg}|causes:${causes.join('>>')}\n`);
  }

  await manager.shutdown().catch(() => undefined);
  await disconnectRedis().catch(() => undefined);
  await disconnectDatabase().catch(() => undefined);
  process.exit(0);
}

void main();
