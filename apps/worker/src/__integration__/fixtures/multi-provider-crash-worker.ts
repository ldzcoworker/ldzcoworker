// =============================================================================
// Multi-provider process-level crash fixture (P29-5.2B.3c Gate A)
// =============================================================================
// Extends the single-provider crash-worker pattern with v2 fallback protocol.
// Real MongoDB, real Redis/BullMQ, compiled worker host with injected ledger
// and fallback capability. The parent kills this process at controlled barriers.
//
// Environment variables (set by parent):
//   CRASH_WORKER_ID       — unique worker identity
//   MONGODB_URI           — standalone MongoDB endpoint
//   MONGODB_DB_NAME       — disposable test database (must contain 'integration')
//   REDIS_URL             — dedicated Redis endpoint
//   PRIMARY_URL           — primary provider HTTP endpoint
//   CANDIDATE_1_URL       — first fallback candidate HTTP endpoint
//   CANDIDATE_2_URL       — second fallback candidate HTTP endpoint
//   TASK_ID               — pre-created task ObjectId
//   ORGANIZATION_ID       — organization ObjectId
//   SESSION_ID            — pinned session ObjectId
//   EMPLOYEE_ID           — employee ObjectId
//   SNAPSHOT_VERSION      — employee version number
//   FINGERPRINT           — snapshot fingerprint
//   BARRIER_PORT          — parent IPC HTTP port for barrier signaling
//
// Compiled to dist by `pnpm build`.

import http from 'node:http';
import { Worker } from 'bullmq';
import { QUEUES } from '@ai-coworker/shared';
import { connectDatabase, disconnectDatabase } from '../../lib/database.js';
import { connectRedis, getRedisClient, disconnectRedis } from '../../lib/redis.js';
import { createWorkerRuntime } from '../../runtime/host.js';
import { createFallbackProviderProtocol } from '../../runtime/attempt-ledger.js';
import { setWorkerIdentity } from '../../runtime/ports.js';
import { agentExecutionProcessor } from '../../workers/agent-execution.worker.js';

const workerId = process.env.CRASH_WORKER_ID ?? `mp-crash-${process.pid}`;
const barrierPort = process.env.BARRIER_PORT;

/**
 * Signal a named barrier to the parent through its HTTP endpoint.
 * Used by Gate B crash seams; exported for test-only consumption.
 * @internal
 */
export function signalBarrier(name: string): Promise<void> {
  if (!barrierPort) return Promise.resolve();
  return new Promise((resolve) => {
    const request = http.request(
      `http://127.0.0.1:${barrierPort}/barrier`,
      { method: 'POST', headers: { 'content-type': 'application/json' } },
      (response) => {
        response.resume();
        response.on('end', resolve);
        response.on('close', resolve);
      }
    );
    request.on('error', () => resolve());
    request.end(JSON.stringify({ name, pid: process.pid }));
  });
}

async function main(): Promise<void> {
  // Safety guard: refuse non-test databases.
  const dbName = process.env.MONGODB_DB_NAME ?? '';
  if (process.env.NODE_ENV !== 'test' || !dbName.includes('integration')) {
    process.stderr.write('multi-provider-crash-worker refuses non-integration database\n');
    process.exit(2);
  }

  await connectDatabase();
  await connectRedis();
  setWorkerIdentity(workerId);

  // Build runtime with fallback protocol injected.
  const protocol = createFallbackProviderProtocol();
  const manager = createWorkerRuntime(protocol);

  const worker = new Worker(QUEUES.AGENT_EXECUTION, agentExecutionProcessor, {
    connection: getRedisClient(),
    concurrency: 1,
  });

  const shutdown = async (): Promise<void> => {
    try {
      await manager.shutdown();
      await worker.close();
    } catch {
      /* best effort */
    }
    await disconnectRedis().catch(() => undefined);
    await disconnectDatabase().catch(() => undefined);
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());

  // Signal readiness.
  process.stdout.write(`mp-crash-ready:${workerId}\n`);
}

void main();
