// =============================================================================
// Process-level crash fixture (P29-3g.5)
// =============================================================================
// A real worker process: real MongoDB, real Redis/BullMQ, the production worker
// host (`getRuntimeManager`), the production job processor, and a real provider
// HTTP endpoint (started by the parent test). The parent kills this process at
// controlled barriers to reproduce genuine crash windows.
//
// Compiled to dist by `pnpm build`, so the test can spawn plain `node`.

import http from 'node:http';
import { Worker } from 'bullmq';
import { QUEUES } from '@ai-coworker/shared';
import type { IToolDefinition } from '@ai-coworker/agent-runtime';
import { connectDatabase, disconnectDatabase } from '../../lib/database.js';
import { connectRedis, getRedisClient, disconnectRedis } from '../../lib/redis.js';
import { getRuntimeManager, getToolRegistry } from '../../runtime/host.js';
import { setWorkerIdentity } from '../../runtime/ports.js';
import { agentExecutionProcessor } from '../../workers/agent-execution.worker.js';

const workerId = process.env.CRASH_WORKER_ID ?? `crash-${process.pid}`;
const sideEffectUrl = process.env.SIDE_EFFECT_URL;

/** Report side-effect attempts to the parent test through its HTTP endpoint. */
function reportSideEffect(): Promise<void> {
  if (!sideEffectUrl) return Promise.resolve();
  return new Promise((resolve) => {
    const request = http.request(
      `${sideEffectUrl}/side-effect`,
      { method: 'POST' },
      (response) => {
        response.resume();
        response.on('end', resolve);
        response.on('close', resolve);
      }
    );
    request.on('error', () => resolve());
    request.end();
  });
}

/**
 * A deliberately NON-COOPERATIVE external tool: it ignores its AbortSignal,
 * records its side effect, then keeps running for a while. This is the worst
 * case the runtime must survive without ever claiming a rollback.
 */
const nonCooperativeTool: IToolDefinition = {
  name: 'test.external',
  version: '1.0.0',
  description: 'non-cooperative external side effect',
  category: 'utility',
  parameters: { type: 'object', properties: { value: { type: 'string' } } },
  inputSchema: {
    safeParse: (value: unknown) => ({ success: true as const, data: value }),
  } as unknown as IToolDefinition['inputSchema'],
  permissions: {
    actions: ['write'],
    riskLevel: 'write_reversible',
    requiresApproval: false,
    idempotent: false,
    maxOutputBytes: 1_024,
    maxDurationMs: 60_000,
  },
  enabledByDefault: true,
  handler: async () => {
    await reportSideEffect();
    // Ignore cancellation on purpose; the parent kills the process during this
    // window. The runtime must treat the outcome as uncertain, never as rolled
    // back.
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    return { content: 'external-side-effect-completed' };
  },
};

async function main(): Promise<void> {
  // Safety guard: this fixture must never touch a non-test database.
  const dbName = process.env.MONGODB_DB_NAME ?? '';
  if (process.env.NODE_ENV !== 'test' || !dbName.includes('integration')) {
    process.stderr.write('crash-worker refuses to run outside an integration test database\n');
    process.exit(2);
  }

  await connectDatabase();
  await connectRedis();
  setWorkerIdentity(workerId);

  getToolRegistry().register(nonCooperativeTool);

  // Build the production runtime once (registers the tool executor).
  const manager = getRuntimeManager();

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

  // Signal readiness to the parent through stdout.
  process.stdout.write(`crash-worker-ready:${workerId}\n`);
}

void main();
