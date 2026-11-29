// =============================================================================
// INTEGRATION — Observability & Operations (P29-2)
// =============================================================================

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import {
  TaskModel,
  TaskEventModel,
  ApprovalModel,
  ToolExecutionReceiptModel,
  WorkerHeartbeatModel,
} from '@ai-coworker/database';
import { connectTestDb, disconnectTestDb, clearTestDb } from '../test-utils/db.js';
import { httpRequest, extractRefreshCookie } from '../test-utils/http.js';
import { createServer } from '../server.js';
import { runWithLogContext } from '../observability/context.js';
import { enqueueTaskExecution, closeQueue } from '../lib/queue.js';
import { connectRedis, disconnectRedis, getRedisClient } from '../lib/redis.js';
import { __resetRealtimeForTests } from '../realtime/ws-server.js';

const PASSWORD = 'Password123!';
let httpServer: HttpServer;
let baseUrl: string;

async function register(prefix: string) {
  const body = {
    email: `${prefix}-${Date.now()}-${Math.floor(Math.random() * 10000)}@obs.test`,
    password: PASSWORD,
    name: 'Obs',
    organizationName: `Obs Org ${Date.now()}`,
  };
  const result = await httpRequest({ baseUrl, close: async () => undefined }, '/api/v1/auth/register', {
    body,
  });
  expect(result.status).toBe(201);
  return {
    body,
    accessToken: result.body.data.accessToken as string,
    refreshCookie: extractRefreshCookie(result.setCookie)!,
    userId: result.body.data.user.id as string,
    organizationId: result.body.data.organizations[0].id as string,
  };
}

function objectId(): string {
  return randomUUID().replace(/-/g, '').slice(0, 24);
}

describe('INTEGRATION: observability and operations', () => {
  beforeAll(async () => {
    await connectTestDb();
    await connectRedis();
    const app = createServer();
    httpServer = createHttpServer(app);
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', () => resolve()));
    const address = httpServer.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    __resetRealtimeForTests();
    await closeQueue();
    await disconnectRedis();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await disconnectTestDb();
  });

  beforeEach(async () => {
    await clearTestDb();
  });

  it('separates liveness from readiness', async () => {
    const live = await httpRequest({ baseUrl, close: async () => undefined }, '/health/live', {
      method: 'GET',
      origin: null,
    });
    expect(live.status).toBe(200);
    expect(live.body.status).toBe('ok');

    const ready = await httpRequest({ baseUrl, close: async () => undefined }, '/health/ready', {
      method: 'GET',
    });
    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('ready');
    expect(ready.body.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'mongodb', status: 'connected' }),
        expect.objectContaining({ name: 'redis', status: 'connected' }),
      ])
    );
  });

  it('exposes Prometheus metrics with bounded route labels and no credentials', async () => {
    const user = await register('metrics');
    const response = await fetch(`${baseUrl}/metrics`);
    expect(response.status).toBe(200);
    const body = await response.text();

    expect(body).toContain('ai_coworker_http_requests_total');
    expect(body).toContain('ai_coworker_http_request_duration_seconds');
    expect(body).toContain('ai_coworker_ws_connections_active');
    expect(body).toContain('ai_coworker_pending_approvals');
    expect(body).toContain('/api/v1/auth/register');
    expect(body).not.toContain(user.body.email);
    expect(body).not.toContain(user.accessToken);
  });

  it('propagates correlation from request context into the queue job', async () => {
    const user = await register('queue-correlation');

    const { jobId } = await runWithLogContext(
      { correlationId: 'corr-123', requestId: 'req-123' },
      () =>
        enqueueTaskExecution({
          taskId: objectId(),
          organizationId: user.organizationId,
          requestedAt: new Date().toISOString(),
        })
    );

    const { Queue } = await import('bullmq');
    const queue = new Queue('agent-execution', { connection: getRedisClient() });
    const job = await queue.getJob(jobId);
    expect(job?.data.correlationId).toBe('corr-123');
    expect(job?.data.requestId).toBe('req-123');
    await job?.remove();
    await queue.close();
  });

  it('operations overview and workers reflect authoritative state', async () => {
    const owner = await register('ops-owner');
    const now = Date.now();

    await WorkerHeartbeatModel.create({
      workerId: `live-${now}`,
      hostname: 'host-a',
      pid: 1,
      status: 'ready',
      lastHeartbeatAt: new Date(),
      startedAt: new Date(),
    });
    await WorkerHeartbeatModel.create({
      workerId: `dead-${now}`,
      hostname: 'host-b',
      pid: 2,
      status: 'ready',
      lastHeartbeatAt: new Date(now - 10 * 60_000),
      startedAt: new Date(now - 20 * 60_000),
    });

    const overview = await httpRequest(
      { baseUrl, close: async () => undefined },
      `/api/v1/organizations/${owner.organizationId}/operations/overview`,
      { method: 'GET', token: owner.accessToken }
    );
    expect(overview.status).toBe(200);
    expect(overview.body.data.workers).toMatchObject({ live: 1, stale: 1 });

    const workers = await httpRequest(
      { baseUrl, close: async () => undefined },
      `/api/v1/organizations/${owner.organizationId}/operations/workers`,
      { method: 'GET', token: owner.accessToken }
    );
    expect(workers.status).toBe(200);
    const dead = (workers.body.data as Array<{ workerId: string; alive: boolean }>).find((w) =>
      w.workerId.startsWith('dead-')
    );
    expect(dead?.alive).toBe(false);
  });

  it('enforces RBAC and tenant isolation on operations endpoints', async () => {
    const owner = await register('ops-rbac-owner');
    const other = await register('ops-rbac-other');

    const memberBody = register('ops-rbac-member');

    const member = await memberBody;
    const { OrgMembershipModel, UserModel } = await import('@ai-coworker/database');
    const memberUser = await UserModel.findOne({ email: member.body.email });
    await OrgMembershipModel.create({
      organizationId: owner.organizationId,
      userId: memberUser!._id,
      role: 'member',
    });

    const ownerResult = await httpRequest(
      { baseUrl, close: async () => undefined },
      `/api/v1/organizations/${owner.organizationId}/operations/overview`,
      { method: 'GET', token: owner.accessToken }
    );
    expect(ownerResult.status).toBe(200);

    const memberResult = await httpRequest(
      { baseUrl, close: async () => undefined },
      `/api/v1/organizations/${owner.organizationId}/operations/overview`,
      { method: 'GET', token: member.accessToken }
    );
    expect(memberResult.status).toBe(403);

    const crossTenant = await httpRequest(
      { baseUrl, close: async () => undefined },
      `/api/v1/organizations/${owner.organizationId}/operations/overview`,
      { method: 'GET', token: other.accessToken }
    );
    expect([403, 404]).toContain(crossTenant.status);
  });

  it('builds a task timeline from authoritative records and flags uncertainty', async () => {
    const owner = await register('ops-timeline');
    const task = await TaskModel.create({
      organizationId: owner.organizationId,
      createdBy: owner.userId,
      title: 'Timeline task',
      description: 'test',
      status: 'failed',
      priority: 'normal',
      executionMode: 'manual',
      assignedEmployeeId: objectId(),
      executionGeneration: 3,
      startedAt: new Date(Date.now() - 60_000),
    });
    const taskId = task._id.toString();

    await TaskEventModel.create({
      taskId: task._id,
      organizationId: owner.organizationId,
      eventType: 'task.started',
      timestamp: new Date(Date.now() - 55_000),
      actorType: 'system',
      payload: { status: 'running', prompt: 'SECRET PROMPT' },
    });
    await ApprovalModel.create({
      organizationId: owner.organizationId,
      taskId: task._id,
      sessionId: objectId(),
      employeeId: objectId(),
      toolName: 'filesystem.write',
      toolVersion: '1.0.0',
      toolCallId: 'call-1',
      arguments: { path: 'secret.txt' },
      riskLevel: 'write_reversible',
      reason: 'test',
      status: 'approved',
      requestedAt: new Date(Date.now() - 50_000),
      decidedAt: new Date(Date.now() - 40_000),
      expiresAt: new Date(Date.now() + 60_000),
    });
    await ToolExecutionReceiptModel.create({
      organizationId: owner.organizationId,
      taskId: task._id,
      sessionId: objectId(),
      employeeId: objectId(),
      toolName: 'filesystem.write',
      toolVersion: '1.0.0',
      argumentsHash: 'a'.repeat(64),
      idempotencyKey: `timeline-${randomUUID()}`,
      status: 'interrupted',
      uncertain: true,
      startedAt: new Date(Date.now() - 45_000),
      errorCode: 'INTERRUPTED',
      outputPreview: 'SENSITIVE OUTPUT',
    });

    const timeline = await httpRequest(
      { baseUrl, close: async () => undefined },
      `/api/v1/organizations/${owner.organizationId}/operations/tasks/${taskId}/timeline`,
      { method: 'GET', token: owner.accessToken }
    );
    expect(timeline.status).toBe(200);
    expect(timeline.body.data.task.status).toBe('failed');
    expect(timeline.body.data.uncertain).toBe(true);
    const kinds = (timeline.body.data.timeline as Array<{ kind: string }>).map((e) => e.kind);
    expect(kinds).toEqual(expect.arrayContaining(['task_event', 'approval', 'tool_receipt']));
    const body = JSON.stringify(timeline.body);
    expect(body).not.toContain('SECRET PROMPT');
    expect(body).not.toContain('SENSITIVE OUTPUT');

    const receipts = await httpRequest(
      { baseUrl, close: async () => undefined },
      `/api/v1/organizations/${owner.organizationId}/operations/tasks/${taskId}/receipts`,
      { method: 'GET', token: owner.accessToken }
    );
    expect(receipts.status).toBe(200);
    expect(receipts.body.data[0]).toMatchObject({
      toolName: 'filesystem.write',
      uncertain: true,
      errorCode: 'INTERRUPTED',
    });
    expect(JSON.stringify(receipts.body)).not.toContain('SENSITIVE OUTPUT');
    expect(JSON.stringify(receipts.body)).not.toContain('secret.txt');
  });

  it('does not expose another organization\'s task timeline', async () => {
    const owner = await register('ops-isolation-a');
    const other = await register('ops-isolation-b');
    const task = await TaskModel.create({
      organizationId: owner.organizationId,
      createdBy: owner.userId,
      title: 'Private',
      description: 'test',
      status: 'queued',
      priority: 'normal',
      executionMode: 'manual',
      assignedEmployeeId: objectId(),
    });

    const result = await httpRequest(
      { baseUrl, close: async () => undefined },
      `/api/v1/organizations/${other.organizationId}/operations/tasks/${task._id.toString()}/timeline`,
      { method: 'GET', token: other.accessToken }
    );
    expect([403, 404]).toContain(result.status);
  });
});
